import { initialState, step, type Decision, type DirectorCommand, type DirectorState, type Mode, type Why } from './director.js';
import { WorldModel, type HeroFrame } from './frames.js';
import { computeMetrics, type KillCheck, type ReplayMetrics, type Segment } from './metrics.js';
import type { DirectorConfig } from './profiles.js';

/**
 * One director run over a stream of live-events payloads, fed one event at a time. Replay (recording) and the
 * live shadow service both use it, so the live director makes the same decisions a replay of the same events
 * would, apart from operator commands and the wall-clock staleness check, which replay can't reproduce.
 */

export interface RosterEntry { controller: number; slot: number | null; name: string | null; team: number; heroId: number | null; framesWithPosition: number }

export interface RunResult {
  profile: DirectorConfig;
  events: number;
  frames: number;
  start: number | null;
  end: number | null;
  roster: RosterEntry[];
  /** Switches, reframes, and the start and end of each suspension (the newest `maxLog` when bounded). */
  log: Decision[];
  /** Log entries dropped by the `maxLog` bound. */
  logDropped: number;
  segments: Segment[];
  kills: KillCheck[];
  /** Kills whose victim isn't a known hero (not counted in coverage). */
  unresolvedKills: number;
  metrics: ReplayMetrics | null;
}

export class ShadowRun {
  readonly world: WorldModel;
  state: DirectorState = initialState();
  /** The newest decision, and the heroes of the frame it was made on. */
  last: Decision | null = null;
  lastHeroes: HeroFrame[] = [];
  events = 0;
  frames = 0;
  private nextStep = -Infinity;
  private start: number | null = null;
  private end: number | null = null;
  private unresolvedKills = 0;
  private log: Decision[] = [];
  private logDropped = 0;
  private segments: Segment[] = [];
  private kills: KillCheck[] = [];
  private modeSec: Partial<Record<Mode, number>> = {};
  private switchWhy: Partial<Record<Why, number>> = {};
  private roster = new Map<number, RosterEntry>();
  private seg: { s: Segment; key: string } | null = null;
  private pending: DirectorCommand[] = [];

  constructor(readonly profile: DirectorConfig, private opts: { maxLog?: number } = {}) {
    this.world = new WorldModel(profile.world);
  }

  /**
   * Feeds one payload. The director steps once all events of a tick are in (before the first event of a newer
   * tick), at most `stepHz` times per game second. Returns the decision when this event caused a step.
   */
  event(name: string, data: Record<string, unknown>, receiptMs?: number): Decision | null {
    if (name.startsWith('_')) return null;
    this.events++;
    const tick = typeof data.tick === 'number' ? data.tick : null;
    let d: Decision | null = null;
    if (tick !== null && tick > this.world.tick && this.world.time !== null && this.world.time >= this.nextStep) d = this.step(receiptMs);
    this.world.apply(name, data, receiptMs);
    return d;
  }

  /** Queues an operator command for the next step. */
  command(c: DirectorCommand) { this.pending.push(c); }

  /** True when the newest event is older than `staleSec` at `nowMs`. */
  isStale(nowMs: number) { return this.world.lastReceiptMs === null || nowMs - this.world.lastReceiptMs > this.profile.world.staleSec * 1000; }

  /** Steps now (end of a recording, a wall-clock staleness check, an operator command). Null before the first timed event. */
  step(nowMs?: number): Decision | null {
    const frame = this.world.frame(nowMs);
    if (!frame) return null;
    this.frames++; this.start ??= frame.time; this.end = frame.time;
    for (const h of frame.heroes) {
      const r = this.roster.get(h.controller) ?? { controller: h.controller, slot: null, name: null, team: h.team, heroId: null, framesWithPosition: 0 };
      r.slot = h.slot ?? r.slot; r.name = h.name ?? r.name; r.team = h.team; r.heroId = h.heroId ?? r.heroId;
      if (h.position) r.framesWithPosition++;
      this.roster.set(h.controller, r);
    }

    // Coverage is judged against what was on camera when the kill happened: the shot before this step.
    const last = this.last;
    const prevShot = last && last.action !== 'suspend' ? this.state.shot : null;
    for (const k of frame.kills) {
      if (k.victim === null) { this.unresolvedKills++; continue; }
      const onTarget = !!prevShot && (prevShot.target === k.victim || prevShot.target === k.attacker);
      const fight = prevShot?.engagementId != null ? last!.engagements.find((e) => e.id === prevShot.engagementId) : undefined;
      const inShot = onTarget || !!fight?.members.includes(k.victim);
      this.kills.push({ kill: k, onTarget, inShot, leadSec: inShot ? k.time - prevShot!.since : null });
    }

    const commands = this.pending; this.pending = [];
    const r = step(this.state, frame, this.profile, commands);
    if (last) this.modeSec[last.mode] = (this.modeSec[last.mode] ?? 0) + (frame.time - last.time);
    this.state = r.state; const d = r.decision;
    if (d.action === 'switch') this.switchWhy[d.why] = (this.switchWhy[d.why] ?? 0) + 1;

    const suspended = d.action === 'suspend';
    const key = suspended ? 'suspend' : d.shot ? `t:${d.shot.target}` : 'none';
    if (this.seg && this.seg.key === key) this.seg.s.to = frame.time;
    else {
      if (this.seg) this.seg.s.to = frame.time;
      this.seg = { key, s: { from: frame.time, to: frame.time, target: suspended ? null : d.shot?.target ?? null, why: d.why, suspended } };
      this.segments.push(this.seg.s);
    }
    const resumed = last?.action === 'suspend' && !suspended;
    if ((d.action !== 'hold' && !(suspended && last?.action === 'suspend')) || resumed) {
      this.log.push(d);
      if (this.opts.maxLog !== undefined && this.log.length > this.opts.maxLog) { this.log.shift(); this.logDropped++; }
    }
    this.last = d; this.lastHeroes = frame.heroes;
    this.nextStep = frame.time + 1 / this.profile.stepHz;
    return d;
  }

  /** A last step when events arrived after the newest decision (end of a recording or stream). */
  finish(): Decision | null {
    return this.world.time !== null && (!this.last || this.world.time > this.last.time) ? this.step() : null;
  }

  /** True when the newest decision is in the log (it changed something). */
  get lastLogged() { return this.last !== null && this.log[this.log.length - 1] === this.last; }

  /** A hero's `player_slot` (what `spec_player` would take, gate G4), null until telemetry has sent it. */
  slotOf = (controller: number): number | null => this.roster.get(controller)?.slot ?? null;

  rosterEntries(): RosterEntry[] {
    return [...this.roster.values()].sort((a, b) => a.team - b.team || (a.slot ?? 99) - (b.slot ?? 99) || a.controller - b.controller);
  }

  result(): RunResult {
    const metrics = this.start !== null && this.end !== null
      ? computeMetrics({ start: this.start, end: this.end, segments: this.segments, kills: this.kills, modeSec: this.modeSec, switchWhy: this.switchWhy })
      : null;
    return {
      profile: this.profile, events: this.events, frames: this.frames, start: this.start, end: this.end, roster: this.rosterEntries(),
      log: [...this.log], logDropped: this.logDropped, segments: [...this.segments], kills: [...this.kills], unresolvedKills: this.unresolvedKills, metrics,
    };
  }
}

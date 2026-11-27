import { PLAYCAST_TICK_RE } from './analyze.js';
import { targetCommand, type Targeting } from './camera.js';
import type { Decision, DirectorCommand } from './director.js';
import { StreamStartFix } from './frames.js';
import type { DirectorConfig } from './profiles.js';
import { ShadowRun, type RosterEntry } from './run.js';
import { PlaybackClock } from './sync.js';

/**
 * The spectator agent: drives one observer client's camera from live telemetry. It runs on the observer PC next to
 * the Deadlock client (a human's or a bot account's, joined as a spectator) and needs no server.
 *
 * The director decides on telemetry as it arrives, which is ahead of the client's picture. Each switch waits in a
 * queue until the picture is `anticipationSec` short of the decision's game time, so the camera gets there just
 * before the action does (sync.ts says where the picture is). Then one `spec_player` goes to the console.
 *
 * It sends nothing, and the camera stays with whoever holds the keyboard, while any of these is true:
 * the operator has paused it, the console hasn't answered its check (netcon.ts), the picture delay is unknown,
 * telemetry arrives after the picture, the client's playback has stalled, or the director has suspended itself.
 * An operator take (`:take`) only needs the first two: it names a hero, so the picture delay doesn't matter.
 */
export interface AgentLink { readonly verified: boolean; send(command: string): boolean }

export type HoldReason = 'roster' | 'operator' | 'link' | 'telemetry' | 'sync' | 'late' | 'stalled' | 'director' | 'target';
export interface Hold { reason: HoldReason; note: string }

export type AgentNote =
  | { kind: 'sent'; at: number; command: string; controller: number; decision: Decision; lateSec: number | null }
  | { kind: 'hold'; at: number; hold: Hold }
  | { kind: 'driving'; at: number }
  | { kind: 'console'; at: number; line: string; problem: string };

export interface AgentOptions {
  profile: DirectorConfig;
  link: AgentLink;
  clock?: PlaybackClock;
  targeting: Targeting;
  /** Switch this long before the action reaches the picture. */
  anticipationSec?: number;
  /** Hold when telemetry arrives more than this long after the picture. */
  maxLateSec?: number;
  /** Never two camera commands closer together than this. */
  minGapMs?: number;
  now?: () => number;
  onNote?: (n: AgentNote) => void;
}

/** Console lines that mean the client's broadcast playback broke (feasibility §5: forum reports). */
const PLAYBACK_BROKE_RE = /Playcast cannot retrieve fragment|NETWORK_DISCONNECT_HLTVSTOP/i;
const REFUSED_RE = /unknown command\W+spec_player/i;

export class SpectatorAgent {
  readonly run: ShadowRun;
  readonly clock: PlaybackClock;
  /** The director's target for the moment the picture has reached. */
  wanted: { controller: number; decision: Decision } | null = null;
  /** What the client was last told to show. */
  onAir: { controller: number; command: string; at: number } | null = null;
  hold: Hold | null = { reason: 'link', note: 'starting' };
  paused = false;
  /** A hold set from outside that stops everything, operator takes included (spectate's check that this PC isn't playing). */
  gate: Hold | null = null;
  sent = 0;
  private queue: Decision[] = [];
  private broke: string | null = null;
  private refused: string | null = null;
  private lastSentAt = -Infinity;
  private streamFix = new StreamStartFix();

  constructor(private o: AgentOptions) {
    this.run = new ShadowRun(o.profile, { maxLog: 500 });
    this.clock = o.clock ?? new PlaybackClock();
  }

  private now() { return (this.o.now ?? Date.now)(); }
  private note(n: AgentNote) { this.o.onNote?.(n); }

  /** One live-events payload, received at `at`. */
  event(name: string, data: Record<string, unknown>, at = this.now()) {
    for (const [n, d, r] of this.streamFix.push(name, data, at)) this.apply(n, d, r ?? at);
  }

  private apply(name: string, data: Record<string, unknown>, at: number) {
    if (!name.startsWith('_')) {
      const tick = typeof data.tick === 'number' ? data.tick : null;
      const gt = typeof data.game_time === 'number' ? data.game_time : null;
      this.clock.telemetry(tick, gt, at);
      const killAt = gt ?? (tick === null ? null : this.clock.timeOfTick(tick));
      if (name === 'hero_killed' && killAt !== null) this.clock.kill(killAt, at);
    }
    const d = this.run.event(name, data, at);
    if (d) this.decided(d);
  }

  /** One line from the client's console. */
  consoleLine(line: string, at = this.now()) {
    const tick = PLAYCAST_TICK_RE.exec(line);
    if (tick) { this.clock.consoleTick(Number(tick[1]), at); this.broke = null; return; }
    if (PLAYBACK_BROKE_RE.test(line)) { this.broke = line; this.note({ kind: 'console', at, line, problem: "the client's broadcast playback broke" }); }
    else if (REFUSED_RE.test(line)) { this.refused = `the client refused spec_player: "${line}"`; this.note({ kind: 'console', at, line, problem: 'spec_player is not available in this client' }); }
  }

  private decided(d: Decision) {
    if (d.action !== 'switch' || !d.shot) return;
    this.queue.push(d);
    if (this.queue.length > 500) this.queue.shift();
  }

  /** Call often (every 100–250 ms): releases due decisions and sends at most one camera command. */
  tick(now = this.now()) {
    // Telemetry stopped: the director suspends on the wall clock, as the live service does.
    if (this.run.world.time !== null && this.run.isStale(now) && this.run.last?.why !== 'telemetry-stale') {
      const d = this.run.step(now);
      if (d) this.decided(d);
    }
    const ct = this.clock.clientTime(now);
    if (ct !== null) {
      const due = ct + (this.o.anticipationSec ?? 1.5);
      let i = 0;
      while (i < this.queue.length && this.queue[i]!.time <= due) i++;
      if (i) { const d = this.queue[i - 1]!; this.wanted = { controller: d.shot!.target, decision: d }; this.queue.splice(0, i); }
    }

    const take = this.run.state.manual;
    const forced = take !== null && this.wanted?.controller === take.target;
    let hold = this.linkHold() ?? (forced ? null : this.timingHold(now));
    let command: string | null = null;
    if (!hold && this.wanted) {
      const hero = this.hero(this.wanted.controller);
      command = targetCommand(this.o.targeting, hero);
      if (!command) hold = { reason: 'target', note: `telemetry hasn't sent the ${this.o.targeting.by === 'slot' ? 'player slot' : 'name'} of ${hero?.name ?? `controller ${this.wanted.controller}`}` };
    }
    this.setHold(hold, now);
    const w = this.wanted;
    if (hold || !command || !w || this.onAir?.controller === w.controller || now - this.lastSentAt < (this.o.minGapMs ?? 1000)) return;
    if (!this.o.link.send(command)) return;
    this.onAir = { controller: w.controller, command, at: now }; this.lastSentAt = now; this.sent++;
    this.note({ kind: 'sent', at: now, command, controller: w.controller, decision: w.decision, lateSec: ct === null ? null : ct - w.decision.time });
  }

  /** Holds that stop every command, an operator take included. */
  private linkHold(): Hold | null {
    if (this.gate) return this.gate;
    if (this.paused) return { reason: 'operator', note: 'you have the camera (:resume hands it back)' };
    if (!this.o.link.verified) return { reason: 'link', note: "the client's console hasn't answered its check" };
    if (this.refused) return { reason: 'link', note: this.refused };
    return null;
  }

  /** Holds that stop the director's own cuts, which must be timed to the picture. */
  private timingHold(now: number): Hold | null {
    if (this.clock.edge(now) === null) return { reason: 'telemetry', note: 'waiting for telemetry' };
    if (this.broke) return { reason: 'stalled', note: `${this.broke} (:resume once the picture moves again)` };
    if (this.clock.consoleStalled(now)) return { reason: 'stalled', note: 'the client stopped printing playback ticks (:resume once the picture moves again)' };
    const lead = this.clock.lead(now);
    if (!lead) return { reason: 'sync', note: 'the picture delay is unknown: press Enter when a kill appears on the observer screen, or type :lead <seconds>' };
    if (lead.sec < -(this.o.maxLateSec ?? 3)) return { reason: 'late', note: `telemetry arrives ${(-lead.sec).toFixed(1)} s after the picture, so it can't direct this client (a real-time lobby spectator?)` };
    const last = this.run.last;
    if (last?.action === 'suspend') return { reason: 'director', note: last.why === 'telemetry-stale' ? 'telemetry stopped arriving' : 'no heroes to show' };
    return null;
  }

  private setHold(hold: Hold | null, now: number) {
    if (hold?.reason === this.hold?.reason && hold?.note === this.hold?.note) return;
    // Whoever had the camera during the hold may have moved it, so the current target is sent again.
    if (!hold) this.onAir = null;
    this.hold = hold;
    this.note(hold ? { kind: 'hold', at: now, hold } : { kind: 'driving', at: now });
  }

  hero(controller: number): RosterEntry | undefined { return this.run.rosterEntries().find((r) => r.controller === controller); }

  /** Changes how heroes are named to `spec_player` (gate G4 corrections). The current target is sent again. */
  setTargeting(t: Targeting, now = this.now()) { this.o.targeting = t; this.onAir = null; this.tick(now); }

  get targeting(): Targeting { return this.o.targeting; }

  /** Hands the camera to the operator: nothing is sent until `resume`. */
  pause() { this.paused = true; this.tick(); }
  /** Hands the camera back. Also clears a stall: the operator says the picture moves again. */
  resume() { this.paused = false; this.broke = null; this.clock.forgetConsole(); this.onAir = null; this.tick(); }

  /** An operator command. A take goes out at once, not after the picture delay. */
  command(c: DirectorCommand, now = this.now()): Decision | null {
    if (c.kind === 'take' && !this.hero(c.target)) throw new Error('That hero is not in this match.');
    this.run.command(c);
    const d = this.run.step(now);
    if (!d) return null;
    // A take replaces whatever was waiting, even when the director already had that hero (it then holds, not switches).
    if (c.kind === 'take') { this.queue = []; this.wanted = { controller: c.target, decision: d }; }
    else this.decided(d);
    this.tick(now);
    return d;
  }

  /** The operator saw a kill appear on the observer screen. */
  mark(now = this.now()) { const r = this.clock.mark(now); this.tick(now); return r; }
  setLead(sec: number | null, now = this.now()) { this.clock.setFixed(sec); this.tick(now); }

  status(now = this.now()) {
    return {
      hold: this.hold, paused: this.paused, onAir: this.onAir, wanted: this.wanted, queued: this.queue.length, sent: this.sent,
      lead: this.clock.lead(now), clientTime: this.clock.clientTime(now), edge: this.clock.edge(now), director: this.run.last,
    };
  }
}

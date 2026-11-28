import { PLAYCAST_TICK_RE } from './analyze.js';
import { targetCommand, type Targeting } from './camera.js';
import type { Decision, DirectorCommand } from './director.js';
import { StreamStartFix } from './frames.js';
import type { DirectorConfig } from './profiles.js';
import { ShadowRun, type RosterEntry } from './run.js';
import { PlaybackClock, type SyncSource } from './sync.js';

/**
 * The spectator agent: drives one observer client's camera from live telemetry. It runs on the observer PC next to
 * the Deadlock client (a human's or a bot account's, joined as a spectator) and needs no server.
 *
 * The director decides on telemetry as it arrives, which is ahead of the client's picture. Each switch waits in a
 * queue until the picture is `anticipationSec` short of the decision's game time, so the camera gets there just
 * before the action does (sync.ts says where the picture is). Then one camera command (camera.ts: the top bar place or
 * `spec_player`) goes to the console.
 *
 * It sends nothing, and the camera stays with whoever holds the keyboard, while any of these is true:
 * the operator has paused it, the console hasn't answered its check (netcon.ts), the picture delay is unknown,
 * telemetry arrives after the picture (measured, or shown by the broadcast's `/sync`: see `trailingHold`), the client's
 * playback has stalled, or the director has suspended itself.
 * An operator take (`:take`) only needs the first two: it names a hero, so the picture delay doesn't matter.
 */
export interface AgentLink { readonly verified: boolean; send(command: string): boolean }

/**
 * Where the client's picture comes from. `broadcast`: playcast or the Watch tab, the broadcast telemetry is read from.
 * `lobby`: a spectator slot in the lobby, which plays the match's own server, ahead of the broadcast.
 */
export type Picture = 'broadcast' | 'lobby';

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
  /** Where the client's picture comes from; null (the default) when nobody said. */
  picture?: Picture | null;
  /** Never two camera commands closer together than this. */
  minGapMs?: number;
  now?: () => number;
  onNote?: (n: AgentNote) => void;
}

/** Console lines that mean the client's broadcast playback broke (feasibility §5: forum reports). */
const PLAYBACK_BROKE_RE = /Playcast cannot retrieve fragment|NETWORK_DISCONNECT_HLTVSTOP/i;
/** The client doesn't know a camera command (targeting in camera.ts). */
const REFUSED_RE = /unknown command\W+(spec_player|citadel_spectate_topbar_player)\b/i;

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
  picture: Picture | null;
  private queue: Decision[] = [];
  private broke: string | null = null;
  private refused: string | null = null;
  private lastSentAt = -Infinity;
  private streamFix = new StreamStartFix();
  /** While the broadcast check holds: how far telemetry trails the broadcast's start point, in seconds. */
  private trailing: number | null = null;
  private shownGap: number | null = null;

  constructor(private o: AgentOptions) {
    this.run = new ShadowRun(o.profile, { maxLog: 500 });
    this.clock = o.clock ?? new PlaybackClock();
    this.picture = o.picture ?? null;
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
    else {
      const refused = REFUSED_RE.exec(line);
      if (refused) { this.refused = `the client refused ${refused[1]}: "${line}"`; this.note({ kind: 'console', at, line, problem: `${refused[1]} is not available in this client` }); }
    }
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
      const who = hero?.name ?? `controller ${this.wanted.controller}`;
      if (!command) {
        hold = this.o.targeting.by === 'topbar' && hero?.slot !== null && hero?.slot !== undefined
          ? { reason: 'target', note: `${who}'s player slot ${hero.slot}${this.o.targeting.offset ? ` with the offset` : ''} has no place on the top bar (1-12)` }
          : { reason: 'target', note: `telemetry hasn't sent the ${this.o.targeting.by === 'name' ? 'name' : 'player slot'} of ${who}` };
      }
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
    const trailing = this.trailingHold(now, lead?.source ?? null);
    if (trailing) return trailing;
    if (!lead) return { reason: 'sync', note: 'the picture delay is unknown: press Enter when a kill appears on the observer screen, or type :lead <seconds>' };
    if (lead.sec < -(this.o.maxLateSec ?? 3)) return { reason: 'late', note: `telemetry arrives ${(-lead.sec).toFixed(1)} s after the picture, so it can't direct this client (a real-time lobby spectator?)` };
    const last = this.run.last;
    if (last?.action === 'suspend') return { reason: 'director', note: last.why === 'telemetry-stale' ? 'telemetry stopped arriving' : 'no heroes to show' };
    return null;
  }

  /**
   * Holds the director's cuts when the telemetry trails the picture, so that each one would come after the action.
   * The broadcast's `/sync` says how far the telemetry trails the broadcast (sync.ts): behind the tick where it starts a
   * new viewer, it's probably behind a broadcast viewer's picture too (held past `maxLateSec`, released under half of
   * it). A lobby spectator slot plays the match's own server, which on the one match measured ran 33 s ahead of the
   * broadcast's newest tick (OBSERVER.md), so it's always held. Console ticks and a lead the operator set measure the
   * picture itself and override this; an Enter mark doesn't, since it can only match a kill telemetry already sent.
   */
  private trailingHold(now: number, source: SyncSource | null): Hold | null {
    const gap = this.updateTrailing(now);
    if (source === 'console' || source === 'fixed') return null;
    if (this.picture === 'lobby') {
      const behind = gap?.newestSec ?? null;
      return {
        reason: 'late',
        note: `this client watches from a lobby spectator slot, which plays the match's own server ahead of Valve's broadcast, and telemetry comes from the broadcast${behind !== null && behind >= 1 ? ` (it's also ${this.shown(behind)} s behind the broadcast's newest tick)` : ''}. Each cut would come after the action. Watch through the broadcast instead (:playcast, or the Watch tab), then type :watch broadcast; :take still works`,
      };
    }
    if (this.trailing === null) return null;
    return {
      reason: 'late',
      note: `telemetry is ${this.shown(this.trailing)} s behind where Valve's broadcast starts a viewer, so it's probably behind the picture too and each cut would come late (live-events downloads the broadcast one 3 s fragment at a time, and falls behind while each takes longer than that to arrive). Cuts wait until it does; :take still works`,
    };
  }

  private updateTrailing(now: number) {
    const gap = this.clock.behindBroadcast(now);
    const max = this.o.maxLateSec ?? 3;
    // With no recent /sync answer, whatever was last seen stands.
    if (gap) this.trailing = gap.joinSec > max || (this.trailing !== null && gap.joinSec >= max / 2) ? gap.joinSec : null;
    return gap;
  }

  /** The gap as a note shows it: rounded, and changed only by a real move, so the hold isn't logged again every few seconds. */
  private shown(sec: number): number {
    if (this.shownGap === null || Math.abs(sec - this.shownGap) >= Math.max(10, this.shownGap * 0.25)) this.shownGap = Math.round(sec);
    return this.shownGap;
  }

  /** Why an Enter mark would be wrong now, or null: telemetry trails the picture, so the kill on screen hasn't arrived. */
  private markProblem(now: number): string | null {
    this.updateTrailing(now);
    if (this.picture === 'lobby') return "a lobby spectator slot is ahead of the telemetry, so the kill on screen hasn't arrived yet and a mark would match an earlier one";
    if (this.trailing !== null) return `telemetry is ${Math.round(this.trailing)} s behind the broadcast, so the kill on screen probably hasn't arrived yet and a mark would match an earlier one`;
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

  /** Changes how the camera command names a hero (gate G4 corrections). The current target is sent again. */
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

  /**
   * The operator saw a kill appear on the observer screen. Not taken while telemetry trails the picture (`refused`
   * says why): the kill on screen hasn't arrived yet, so it would be matched to an earlier one and give a wrong delay.
   */
  mark(now = this.now()): { leadSec: number; killTime: number } | { refused: string } | null {
    const problem = this.markProblem(now);
    if (problem) return { refused: problem };
    const r = this.clock.mark(now); this.tick(now); return r;
  }
  setLead(sec: number | null, now = this.now()) { this.clock.setFixed(sec); this.tick(now); }

  /** Where the client's picture comes from, as the operator says (`:watch`) or the spectator made it (playcast). */
  setPicture(p: Picture | null, now = this.now()) { this.picture = p; this.shownGap = null; this.tick(now); }

  status(now = this.now()) {
    return {
      hold: this.hold, paused: this.paused, onAir: this.onAir, wanted: this.wanted, queued: this.queue.length, sent: this.sent,
      lead: this.clock.lead(now), clientTime: this.clock.clientTime(now), edge: this.clock.edge(now), director: this.run.last,
      picture: this.picture, broadcast: this.clock.behindBroadcast(now),
    };
  }
}

import { TICKS_PER_SECOND } from './frames.js';

/**
 * Where the observer client's picture is, in telemetry game time (feasibility §5, gate G5).
 *
 * The client plays the broadcast, and live-events parses the same broadcast, so telemetry runs ahead of the picture
 * by a "lead" L that stays steady until the client stalls. The client shows game time `edge(now) − L`, where `edge` is
 * the newest telemetry game time, carried forward in real time for a few seconds between bursts.
 *
 * L comes from, best first:
 *  - console: "Tick: N. playcast:" lines the client prints (may need `tv_debug 1`; unverified). Measured all the time.
 *  - the operator: Enter when a kill appears on the observer screen (matched to the newest kill telemetry received),
 *    or a fixed `--lead` / `:lead`. Whichever was given last counts.
 * With none of them the clock is unknown, and the agent holds its commands rather than guess.
 */
export type SyncSource = 'console' | 'marks' | 'fixed';

export interface SyncOptions {
  fixedLeadSec?: number | null;
  /** A mark is matched to a kill received at most this long before it. */
  markWindowSec?: number;
  /** How far `edge` is carried forward between telemetry bursts. */
  maxExtrapolateSec?: number;
  /** Console tick lines older than this no longer count, and the client counts as stalled. */
  consoleStaleSec?: number;
  /** Lead samples kept for the median. */
  samples?: number;
}

const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2; };

export class PlaybackClock {
  /** Tick → game-time offsets as telemetry sent them (they change when the game pauses). */
  private offsets: Array<{ tick: number; offset: number }> = [];
  private newest: { time: number; at: number } | null = null;
  private kills: Array<{ time: number; at: number }> = [];
  private consoleLeads: number[] = [];
  private markLeads: number[] = [];
  private fixed: number | null;
  private manual: 'marks' | 'fixed' | null;
  lastConsoleAt: number | null = null;
  lastConsoleTick: number | null = null;

  constructor(private o: SyncOptions = {}) {
    this.fixed = o.fixedLeadSec ?? null;
    this.manual = this.fixed === null ? null : 'fixed';
  }

  /** One telemetry payload's tick and game time, received at `at`. */
  telemetry(tick: number | null, time: number | null, at: number) {
    if (tick !== null && time !== null) {
      const offset = time - tick / TICKS_PER_SECOND;
      const last = this.offsets[this.offsets.length - 1];
      if (!last || (tick > last.tick && Math.abs(offset - last.offset) > 0.05)) this.offsets.push({ tick, offset });
      if (this.offsets.length > 5000) this.offsets.splice(0, 1000);
    }
    if (time !== null && (!this.newest || time >= this.newest.time)) this.newest = { time, at };
  }

  /** A kill telemetry reported, for matching marks. */
  kill(time: number, at: number) {
    this.kills.push({ time, at });
    if (this.kills.length > 200) this.kills.shift();
  }

  /** The newest telemetry game time, carried forward in real time for up to `maxExtrapolateSec`. */
  edge(now: number): number | null {
    if (!this.newest) return null;
    return this.newest.time + Math.min(this.o.maxExtrapolateSec ?? 5, Math.max(0, (now - this.newest.at) / 1000));
  }

  /** Game time of a tick, with the offset in force at that tick (the newest one for ticks past the telemetry). */
  timeOfTick(tick: number): number | null {
    if (!this.offsets.length) return null;
    let lo = 0; let hi = this.offsets.length - 1;
    if (tick < this.offsets[0]!.tick) return tick / TICKS_PER_SECOND + this.offsets[0]!.offset;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (this.offsets[mid]!.tick <= tick) lo = mid; else hi = mid - 1; }
    return tick / TICKS_PER_SECOND + this.offsets[lo]!.offset;
  }

  /** A "Tick: N. playcast:" line the client printed at `at`. Returns the lead it implies, in seconds. */
  consoleTick(tick: number, at: number): number | null {
    const time = this.timeOfTick(tick); const edge = this.edge(at);
    if (time === null || edge === null) return null;
    const lead = edge - time;
    this.consoleLeads.push(lead);
    if (this.consoleLeads.length > (this.o.samples ?? 5)) this.consoleLeads.shift();
    this.lastConsoleAt = at; this.lastConsoleTick = tick;
    return lead;
  }

  /**
   * The operator saw a kill appear on the observer screen at `at`. It is matched to the kill telemetry received in the
   * window before, closest to the current lead when there is one, otherwise the newest. Returns the lead, or null when
   * no kill was received in the window.
   */
  mark(at: number): { leadSec: number; killTime: number } | null {
    const edge = this.edge(at);
    if (edge === null) return null;
    const windowMs = (this.o.markWindowSec ?? 30) * 1000;
    const near = this.kills.filter((k) => k.at <= at && at - k.at <= windowMs);
    if (!near.length) return null;
    const known = this.lead(at)?.sec;
    const k = known === undefined ? near[near.length - 1]! : near.reduce((a, b) => (Math.abs(edge - b.time - known) < Math.abs(edge - a.time - known) ? b : a));
    const leadSec = edge - k.time;
    this.markLeads.push(leadSec);
    if (this.markLeads.length > (this.o.samples ?? 5)) this.markLeads.shift();
    this.manual = 'marks';
    return { leadSec, killTime: k.time };
  }

  /** A fixed lead from the operator (null clears it). Replaces earlier marks. */
  setFixed(sec: number | null) {
    this.fixed = sec;
    this.markLeads = [];
    this.manual = sec === null ? null : 'fixed';
  }

  /** Drops the console's playback ticks (the operator resumed after a stall); fresh ones count again as they come. */
  forgetConsole() { this.consoleLeads = []; this.lastConsoleAt = null; this.lastConsoleTick = null; }

  consoleFresh(now: number) { return this.lastConsoleAt !== null && now - this.lastConsoleAt <= (this.o.consoleStaleSec ?? 10) * 1000; }

  /** Console tick lines were coming and have stopped: the client's playback has probably stalled. */
  consoleStalled(now: number) { return this.lastConsoleAt !== null && !this.consoleFresh(now); }

  /** The current lead and where it came from, or null when unknown. */
  lead(now: number): { sec: number; source: SyncSource; samples: number } | null {
    if (this.consoleFresh(now) && this.consoleLeads.length) return { sec: median(this.consoleLeads), source: 'console', samples: this.consoleLeads.length };
    if (this.manual === 'fixed' && this.fixed !== null) return { sec: this.fixed, source: 'fixed', samples: 1 };
    if (this.manual === 'marks' && this.markLeads.length) return { sec: median(this.markLeads), source: 'marks', samples: this.markLeads.length };
    return null;
  }

  /** The game time the client is showing now, or null when the lead or the telemetry is unknown. */
  clientTime(now: number): number | null {
    const lead = this.lead(now); const edge = this.edge(now);
    return lead === null || edge === null ? null : edge - lead.sec;
  }
}

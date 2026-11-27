import type { LiveListener } from '../live/ingestor.js';
import type { Hub } from '../realtime/hub.js';
import { NullController, plannedCommands, type CameraController } from './camera.js';
import type { Decision, DirectorCommand, Mode, Why } from './director.js';
import { StreamStartFix } from './frames.js';
import type { ReplayMetrics } from './metrics.js';
import type { DirectorConfig } from './profiles.js';
import { clock, explainEngagement, heroName } from './replay.js';
import { ShadowRun } from './run.js';
import type { ShotKind, Terms } from './scoring.js';

/**
 * Live Smart Observer in shadow mode: one director run per tracked match, fed by `LiveManager` (no second
 * upstream connection). Decisions are published to the `observer:<matchId>` topic for observer staff and never
 * sent to a game client: the only controller is the `NullController`.
 *
 * The data is ghosting material (every hero's health and the fight about to happen, undelayed), so the topic and
 * the HTTP routes are gated in app.ts: staff only, never anyone on either roster (`observerDenial` in auth/rbac.ts).
 * Hero positions are left out of the view on purpose.
 *
 * State is in memory. After a server restart the director starts again from the next events, with no history.
 */

export const observerTopic = (matchId: string) => `observer:${matchId}`;

export interface HeroRef { controller: number; slot: number | null; name: string | null; team: number; heroId: number | null; hero: string }
export interface ObserverLogEntry {
  time: number; clock: string; action: Decision['action']; why: Why; mode: Mode;
  target: HeroRef | null; kind: ShotKind | null;
  /** The fight on camera (sides, age, score, biggest terms, focus) or the ambient score. */
  explanation: string | null;
  /** What shadow mode would have sent. Nothing is sent. */
  wouldSend: string[];
}
export interface ObserverEngagement {
  id: number; members: number[]; sides: Record<number, number>; imminent: boolean; ttc: number | null; startedAt: number;
  total: number; terms: Terms; weighted: Terms;
  focus: { controller: number; why: string; threat: number; hpRatio: number | null; enemiesNear: number };
  shot: ShotKind; objective: string | null; gank: boolean;
  explanation: string;
}
export interface ObserverView {
  matchId: string;
  simulated: boolean;
  /** Always true for now: decisions are shown, never sent to a game client. */
  shadow: true;
  sendsCommands: boolean;
  /** Camera controller name (`shadow`). */
  camera: string;
  profile: { name: string; untuned: boolean };
  status: 'waiting' | 'running' | 'ended';
  /** Wall-clock ms. */
  startedAt: number; endedAt: number | null;
  /** The match reached its end event (false when tracking stopped early). */
  completed: boolean;
  telemetry: { events: number; gameTime: number | null; clock: string | null; tick: number; lastEventAt: number | null; stale: boolean; heroes: number; heroesWithPosition: number };
  director: {
    time: number; clock: string; mode: Mode; action: Decision['action']; why: Why;
    shot: { target: HeroRef; engagementId: number | null; kind: ShotKind; since: number; why: Why } | null;
    /** Current shot's score including the continuity bonus. */
    currentScore: number | null;
    challenger: { target: HeroRef; engagementId: number | null; kind: ShotKind; score: number; adjusted: number; killThreat: number } | null;
    /** Operator take (controller), lock. */
    manual: number | null; locked: boolean;
  } | null;
  /** Operator commands waiting for the first timed event. */
  pendingCommands: number;
  engagements: ObserverEngagement[];
  roster: Array<HeroRef & { alive: boolean | null; hpRatio: number | null; onCamera: boolean; fight: number | null }>;
  /** Newest first. */
  log: ObserverLogEntry[];
  logTotal: number;
  metrics: ReplayMetrics | null;
}

export interface ObserverServiceOptions {
  profile: DirectorConfig;
  /** A finished match's run stays viewable this long. */
  keepFinishedMs?: number;
  /** Most frequent state broadcast while only holds happen; switches, reframes and suspensions go out at once. */
  publishIntervalMs?: number;
  /** Decisions kept per match for the log. */
  maxLog?: number;
  /** Log entries in a view. */
  viewLog?: number;
  now?: () => number;
  /** Runs the staleness and clean-up timer. Tests turn it off and call `tick()`. */
  timers?: boolean;
  log?: (msg: string) => void;
}

interface Session {
  matchId: string; simulated: boolean; run: ShadowRun; streamFix: StreamStartFix; camera: CameraController;
  startedAt: number; endedAt: number | null; completed: boolean; lastPublish: number; pending: number;
}

export class ObserverError extends Error {
  constructor(message: string, readonly statusCode: number) { super(message); }
}

export class ObserverService implements LiveListener {
  private sessions = new Map<string, Session>();
  private readonly now: () => number;

  constructor(private hub: Hub, private opts: ObserverServiceOptions) {
    this.now = opts.now ?? Date.now;
    if (opts.timers !== false) setInterval(() => this.tick(), 1000).unref();
  }

  get profile() { return this.opts.profile; }
  isRunning(matchId: string) { const s = this.sessions.get(matchId); return !!s && s.endedAt === null; }

  start(matchId: string, info: { simulated: boolean }) {
    if (this.isRunning(matchId)) return;
    // A match tracked again (e.g. resumed after a restart) starts a fresh run: there is no director history to restore.
    const run = new ShadowRun(this.opts.profile, { maxLog: this.opts.maxLog ?? 500 });
    this.sessions.set(matchId, {
      matchId, simulated: info.simulated, run, streamFix: new StreamStartFix(), camera: new NullController(run.slotOf),
      startedAt: this.now(), endedAt: null, completed: false, lastPublish: 0, pending: 0,
    });
    this.opts.log?.(`[observer] ${matchId} shadow director started (profile ${this.opts.profile.name}${this.opts.profile.untuned ? ', untuned' : ''})`);
    this.publish(matchId, true);
  }

  event(matchId: string, name: string, data: Record<string, unknown>, receiptMs: number) {
    const s = this.sessions.get(matchId);
    if (!s || s.endedAt !== null) return;
    for (const [n, dt, r] of s.streamFix.push(name, data, receiptMs)) {
      const d = s.run.event(n, dt, r ?? receiptMs);
      if (d) this.decided(s, d);
    }
  }

  stop(matchId: string, info: { completed: boolean }) {
    const s = this.sessions.get(matchId);
    if (!s || s.endedAt !== null) return;
    for (const [n, dt, r] of s.streamFix.flush()) s.run.event(n, dt, r);
    const d = s.run.finish();
    if (d) this.decided(s, d, false);
    s.endedAt = this.now(); s.completed = info.completed;
    const m = s.run.result().metrics;
    this.opts.log?.(`[observer] ${matchId} shadow director ended: ${s.run.frames} steps${m ? `, ${m.switches} switches, kill coverage ${m.onTarget}/${m.kills}` : ''}`);
    this.publish(matchId, true);
  }

  /** Operator command. Applied at once when the match has timed events, else at the first step. */
  command(matchId: string, c: DirectorCommand): ObserverView {
    const s = this.sessions.get(matchId);
    if (!s) throw new ObserverError('The director is not running for this match.', 404);
    if (s.endedAt !== null) throw new ObserverError('This match has ended.', 409);
    if (c.kind === 'take' && !s.run.rosterEntries().some((r) => r.controller === c.target)) throw new ObserverError('That hero is not in this match.', 400);
    s.run.command(c); s.pending++;
    const d = s.run.step(this.now());
    if (d) this.decided(s, d, false);
    this.publish(matchId, true);
    return this.view(matchId)!;
  }

  /**
   * Once a second: a match whose telemetry stopped gets a step on the wall clock, so the director suspends instead
   * of holding a stale shot; finished runs are dropped after `keepFinishedMs`.
   */
  tick() {
    const now = this.now();
    for (const s of [...this.sessions.values()]) {
      if (s.endedAt !== null) {
        if (now - s.endedAt > (this.opts.keepFinishedMs ?? 6 * 3600_000)) this.sessions.delete(s.matchId);
        continue;
      }
      if (s.run.world.time !== null && s.run.isStale(now) && s.run.last?.why !== 'telemetry-stale') {
        const d = s.run.step(now);
        if (d) this.decided(s, d);
      }
    }
  }

  private decided(s: Session, d: Decision, publish = true) {
    s.pending = 0;
    s.camera.apply(d).catch((e: Error) => this.opts.log?.(`[observer] ${s.matchId} camera: ${e.message}`));
    if (publish) this.publish(s.matchId, s.run.lastLogged);
  }

  private publish(matchId: string, force: boolean) {
    const s = this.sessions.get(matchId);
    const topic = observerTopic(matchId);
    if (!s || this.hub.count(topic) === 0) return;
    const now = this.now();
    if (!force && now - s.lastPublish < (this.opts.publishIntervalMs ?? 1000)) return;
    s.lastPublish = now;
    this.hub.publish(topic, 'observer.state', this.view(matchId));
  }

  view(matchId: string): ObserverView | null {
    const s = this.sessions.get(matchId);
    if (!s) return null;
    const run = s.run; const d = run.last; const w = run.world;
    const rosterEntries = run.rosterEntries();
    const byController = new Map(rosterEntries.map((r) => [r.controller, r]));
    const ref = (c: number): HeroRef => {
      const r = byController.get(c);
      return { controller: c, slot: r?.slot ?? null, name: r?.name ?? null, team: r?.team ?? 0, heroId: r?.heroId ?? null, hero: heroName(r?.heroId ?? null) };
    };
    const engagements = d?.action === 'suspend' ? [] : d?.engagements ?? [];
    const fightOf = new Map(engagements.flatMap((e) => e.members.map((m) => [m, e.id] as const)));
    const heroes = new Map(run.lastHeroes.map((h) => [h.controller, h]));
    const result = run.result();
    const viewLog = this.opts.viewLog ?? 50;
    const log = result.log.slice(-viewLog).reverse().map((x): ObserverLogEntry => {
      const e = x.shot?.engagementId != null ? x.engagements.find((y) => y.id === x.shot!.engagementId) : undefined;
      return {
        time: x.time, clock: clock(x.time), action: x.action, why: x.why, mode: x.mode,
        target: x.action !== 'suspend' && x.shot ? ref(x.shot.target) : null, kind: x.action !== 'suspend' ? x.shot?.kind ?? null : null,
        explanation: x.action === 'suspend' ? null : e ? explainEngagement(e, x.time) : x.currentScore !== null ? `ambient · score ${(x.currentScore - this.opts.profile.switching.continuityBonus).toFixed(2)}` : 'not in a fight',
        wouldSend: plannedCommands(x, run.slotOf),
      };
    });
    const st = run.state;
    return {
      matchId, simulated: s.simulated, shadow: true, sendsCommands: s.camera.sendsCommands, camera: s.camera.name,
      profile: { name: this.opts.profile.name, untuned: this.opts.profile.untuned },
      status: s.endedAt !== null ? 'ended' : d ? 'running' : 'waiting',
      startedAt: s.startedAt, endedAt: s.endedAt, completed: s.completed,
      telemetry: {
        events: run.events, gameTime: w.time, clock: w.time === null ? null : clock(w.time), tick: w.tick, lastEventAt: w.lastReceiptMs,
        stale: s.endedAt === null && w.time !== null && run.isStale(this.now()),
        heroes: rosterEntries.length, heroesWithPosition: run.lastHeroes.filter((h) => h.position !== null).length,
      },
      director: d && {
        time: d.time, clock: clock(d.time), mode: d.mode, action: d.action, why: d.why,
        shot: d.action !== 'suspend' && st.shot ? { target: ref(st.shot.target), engagementId: st.shot.engagementId, kind: st.shot.kind, since: st.shot.since, why: st.shot.why } : null,
        currentScore: d.currentScore,
        challenger: d.challenger && { target: ref(d.challenger.target), engagementId: d.challenger.engagementId, kind: d.challenger.kind, score: d.challenger.score, adjusted: d.challenger.adjusted, killThreat: d.challenger.killThreat },
        manual: st.manual?.target ?? null, locked: st.locked,
      },
      pendingCommands: s.pending,
      engagements: engagements.map((e) => ({
        id: e.id, members: e.members, sides: e.sides, imminent: e.imminent, ttc: e.ttc, startedAt: e.startedAt,
        total: e.total, terms: e.terms, weighted: e.weighted,
        focus: { controller: e.focus.controller, why: e.focus.why, threat: e.focus.threat, hpRatio: e.focus.hpRatio, enemiesNear: e.focus.enemiesNear },
        shot: e.shot, objective: e.objective, gank: e.gank, explanation: explainEngagement(e, d!.time),
      })),
      roster: rosterEntries.map((r) => {
        const h = heroes.get(r.controller);
        return { ...ref(r.controller), alive: h ? h.alive : null, hpRatio: h?.hpRatio ?? null, onCamera: d?.action !== 'suspend' && st.shot?.target === r.controller, fight: fightOf.get(r.controller) ?? null };
      }),
      log, logTotal: result.log.length + result.logDropped,
      metrics: result.metrics,
    };
  }
}

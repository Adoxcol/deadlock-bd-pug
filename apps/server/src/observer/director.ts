import { active, detectEngagements, emptyTracker, recordScore, trackEngagements, type TrackerState } from './engagements.js';
import type { HeroFrame, KillEvent, WorldFrame } from './frames.js';
import type { DirectorConfig } from './profiles.js';
import { ambientCandidates, scoreEngagement, TERMS, type ScoredEngagement, type ShotKind } from './scoring.js';

/**
 * The Smart Observer director: a pure, deterministic step function, built like `draft/engine.ts`.
 *   step(state, frame, config, commands) → { state, decision }
 * It never reads the clock or random numbers, so a recording always replays to the same decisions.
 * It decides *what* to show; a camera controller (camera.ts) decides how, or (shadow mode) only logs it.
 */

export type Mode = 'ambient' | 'imminent' | 'engaged' | 'aftermath' | 'objective' | 'manual' | 'degraded';
export type Why =
  | 'initial' | 'better-shot' | 'emergency' | 'kill-followup' | 'target-dead' | 'target-lost' | 'refocus' | 'ambient-rotate' | 'manual'
  | 'hold' | 'min-hold' | 'cooldown' | 'pre-kill-lock' | 'confirming' | 'death-hold' | 'locked' | 'paused' | 'reframe'
  | 'telemetry-stale' | 'no-heroes';

export interface Shot {
  /** Controller index of the hero on camera. */
  target: number;
  /** Engagement being shown, null in ambient mode. */
  engagementId: number | null;
  kind: ShotKind;
  since: number;
  kindSince: number;
  why: Why;
}

export interface DirectorState {
  time: number | null;
  mode: Mode;
  shot: Shot | null;
  lastSwitchAt: number | null;
  /** Challenger waiting out the hysteresis confirmation. */
  challenger: { key: string; since: number } | null;
  /** Targets left recently (ping-pong penalty). */
  recent: Array<{ target: number; at: number }>;
  deathHold: { victim: number; killer: number | null; until: number } | null;
  /** Operator override: show this hero until released. */
  manual: { target: number } | null;
  /** Operator lock: keep the current target, no automatic switches. */
  locked: boolean;
  tracker: TrackerState;
  lastFightEndedAt: number | null;
}

export type DirectorCommand = { kind: 'take'; target: number } | { kind: 'release' } | { kind: 'lock' } | { kind: 'unlock' };

export interface Candidate {
  /** `e:<engagement id>` or `a:<controller>` (ambient). */
  key: string;
  target: number; engagementId: number | null; kind: ShotKind;
  score: number;
  /** Score after the ping-pong penalty. */
  adjusted: number;
  killThreat: number;
}

export interface Decision {
  time: number; tick: number; mode: Mode;
  /** `switch`: new target. `reframe`: same target, new shot kind. `suspend`: automation off (no commands). */
  action: 'hold' | 'switch' | 'reframe' | 'suspend';
  why: Why;
  shot: Shot | null;
  /** Score of the current shot including the continuity bonus, when there is one. */
  currentScore: number | null;
  /** Best alternative to the current shot. */
  challenger: Candidate | null;
  /** All engagements this frame, best first, with every score term. */
  engagements: ScoredEngagement[];
  kills: KillEvent[];
}

export const initialState = (): DirectorState => ({
  time: null, mode: 'degraded', shot: null, lastSwitchAt: null, challenger: null, recent: [], deathHold: null,
  manual: null, locked: false, tracker: emptyTracker(), lastFightEndedAt: null,
});

export function applyCommand(s: DirectorState, c: DirectorCommand): DirectorState {
  switch (c.kind) {
    case 'take': return { ...s, manual: { target: c.target }, challenger: null };
    case 'release': return { ...s, manual: null };
    case 'lock': return { ...s, locked: true, challenger: null };
    case 'unlock': return { ...s, locked: false };
  }
}

export function step(prev: DirectorState, frame: WorldFrame, cfg: DirectorConfig, commands: DirectorCommand[] = []): { state: DirectorState; decision: Decision } {
  const t = frame.time; const sw = cfg.switching;
  let s: DirectorState = { ...prev, time: t, recent: prev.recent.filter((r) => t - r.at <= sw.pingPongWindowSec) };
  for (const c of commands) s = applyCommand(s, c);

  let engagements: ScoredEngagement[] = [];
  let currentScore: number | null = null;
  let challenger: Candidate | null = null;
  const out = (action: Decision['action'], why: Why, mode: Mode): { state: DirectorState; decision: Decision } => {
    s.mode = mode;
    return { state: s, decision: { time: t, tick: frame.tick, mode, action, why, shot: s.shot, currentScore, challenger, engagements, kills: frame.kills } };
  };

  // Fail-safe: no fresh telemetry or nobody to show → suspend automation, never guess.
  if (frame.stale) return out('suspend', 'telemetry-stale', 'degraded');
  if (!active(frame.heroes).length) return out('suspend', 'no-heroes', 'degraded');

  const heroes = new Map<number, HeroFrame>(frame.heroes.map((h) => [h.controller, h]));
  const usable = (c: number) => { const h = heroes.get(c); return !!h && h.alive && h.position !== null; };

  // Engagements: detect, keep identities, score.
  const tr = trackEngagements(s.tracker, detectEngagements(frame.heroes, cfg.engage), t, sw.engagementGraceSec);
  let tracker = tr.tracker;
  engagements = tr.tracked.map((e) => scoreEngagement(e, frame, tracker.active.find((a) => a.id === e.id)?.history ?? [], cfg.engage, cfg.score));
  for (const e of engagements) tracker = recordScore(tracker, e.id, t, e.base, cfg.score.momentumWindowSec);
  engagements.sort((a, b) => b.total - a.total || a.id - b.id);
  s.tracker = tracker;
  if (s.shot && s.shot.engagementId !== null && tr.ended.some((x) => x.id === s.shot!.engagementId)) s.lastFightEndedAt = t;
  const engagementOf = (c: number) => engagements.find((e) => e.members.includes(c));

  // The hero on camera just died (kill event or health reaching 0): stay on the death, then follow the killer.
  const shown = s.shot ? heroes.get(s.shot.target) : undefined;
  if (shown && !shown.alive && shown.diedAt !== null && !s.deathHold && t - shown.diedAt < sw.deathHoldSec) {
    s.deathHold = { victim: shown.controller, killer: shown.killedBy, until: shown.diedAt + sw.deathHoldSec };
  }

  // Candidates: engagements (shot on their focus hero), plus heroes outside any fight.
  const inFight = new Set(engagements.flatMap((e) => e.members));
  const ambient = ambientCandidates(frame, cfg.engage, cfg.score);
  const penalty = (target: number) => (s.recent.some((r) => r.target === target) ? 1 - sw.pingPongPenalty : 1);
  const candidates: Candidate[] = [
    ...engagements.map((e) => ({ key: `e:${e.id}`, target: e.focus.controller, engagementId: e.id, kind: e.shot, score: e.total, adjusted: e.total * penalty(e.focus.controller), killThreat: e.terms.killThreat })),
    ...ambient.filter((a) => !inFight.has(a.controller)).map((a) => ({ key: `a:${a.controller}`, target: a.controller, engagementId: null, kind: 'pov' as const, score: a.score, adjusted: a.score * penalty(a.controller), killThreat: 0 })),
  ].sort((a, b) => b.adjusted - a.adjusted || a.key.localeCompare(b.key));

  const switchTo = (target: number, why: Why) => {
    const e = engagementOf(target);
    if (s.shot && s.shot.target === target) return out('hold', why, modeFor());
    if (s.shot) s.recent = [...s.recent.filter((r) => r.target !== s.shot!.target), { target: s.shot.target, at: t }];
    s.shot = { target, engagementId: e?.id ?? null, kind: e?.shot ?? 'pov', since: t, kindSince: t, why };
    s.lastSwitchAt = t; s.challenger = null;
    return out('switch', why, modeFor());
  };
  const modeFor = (): Mode => {
    if (s.manual) return 'manual';
    if (s.deathHold) return 'aftermath';
    const e = s.shot?.engagementId != null ? engagements.find((x) => x.id === s.shot!.engagementId) : undefined;
    if (e) {
      if (e.imminent) return 'imminent';
      const top = TERMS.reduce((a, k) => (e.weighted[k] > e.weighted[a] ? k : a), TERMS[0]);
      return top === 'objective' ? 'objective' : 'engaged';
    }
    if (s.lastFightEndedAt !== null && t - s.lastFightEndedAt <= sw.aftermathSec) return 'aftermath';
    const amb = s.shot ? ambient.find((a) => a.controller === s.shot!.target) : undefined;
    return amb && amb.terms.objective > 0 ? 'objective' : 'ambient';
  };

  // Operator override always wins.
  if (s.manual) return switchTo(s.manual.target, 'manual');

  if (s.deathHold) {
    if (t < s.deathHold.until) return out('hold', 'death-hold', 'aftermath');
    // The kill event can arrive after health reached 0, so read the killer now rather than when the hold began.
    const killer = heroes.get(s.deathHold.victim)?.killedBy ?? s.deathHold.killer;
    s.deathHold = null; s.lastFightEndedAt = t;
    if (!s.locked && killer !== null && usable(killer)) return switchTo(killer, 'kill-followup');
  }
  if (s.locked && s.shot) return out('hold', 'locked', modeFor());
  if (frame.paused && s.shot) return out('hold', 'paused', modeFor());

  const cur = s.shot;
  if (!cur) return candidates[0] ? switchTo(candidates[0].target, 'initial') : out('hold', 'hold', modeFor());

  // The camera never stays on a dead or vanished hero.
  if (!usable(cur.target)) {
    const next = candidates[0];
    const why: Why = heroes.get(cur.target)?.alive === false ? 'target-dead' : 'target-lost';
    return next ? switchTo(next.target, why) : out('hold', why, modeFor());
  }

  const sinceSwitch = s.lastSwitchAt === null ? Infinity : t - s.lastSwitchAt;
  const shownFight = cur.engagementId !== null ? engagements.find((e) => e.id === cur.engagementId) : undefined;
  const curEng = engagementOf(cur.target);
  // The target walked out of the fight being shown: stay with the fight.
  if (!curEng && shownFight && sinceSwitch >= sw.cooldownSec) return switchTo(shownFight.focus.controller, 'refocus');
  // A fight that reaches the target is adopted without a cut.
  if ((curEng?.id ?? null) !== cur.engagementId) s.shot = { ...cur, engagementId: curEng?.id ?? null };
  const shot = s.shot!;

  const curKey = curEng ? `e:${curEng.id}` : `a:${cur.target}`;
  const base = curEng ? curEng.total : (ambient.find((a) => a.controller === cur.target)?.score ?? 0);
  currentScore = base + sw.continuityBonus;
  challenger = candidates.find((c) => c.key !== curKey) ?? null;
  const reframeOrHold = (why: Why) => {
    if (curEng && curEng.shot !== shot.kind && t - shot.kindSince >= sw.reframeHoldSec) {
      s.shot = { ...shot, kind: curEng.shot, kindSince: t };
      return out('reframe', 'reframe', modeFor());
    }
    return out('hold', why, modeFor());
  };

  if (curEng && curEng.terms.killThreat >= sw.lockThreat) { s.challenger = null; return reframeOrHold('pre-kill-lock'); }
  if (sinceSwitch < sw.cooldownSec) return reframeOrHold('cooldown');
  if (challenger && challenger.killThreat >= sw.emergencyThreat && base < sw.calmScore) return switchTo(challenger.target, 'emergency');
  if (t - shot.since < (curEng ? sw.minHoldSec : sw.ambientMinHoldSec)) return reframeOrHold('min-hold');
  if (!curEng && challenger && t - shot.since >= sw.ambientMaxHoldSec) return switchTo(challenger.target, 'ambient-rotate');

  if (challenger && challenger.adjusted > currentScore * (1 + sw.hysteresis)) {
    if (s.challenger?.key !== challenger.key) s.challenger = { key: challenger.key, since: t };
    if (t - s.challenger.since >= sw.confirmSec) return switchTo(challenger.target, 'better-shot');
    return reframeOrHold('confirming');
  }
  s.challenger = null;
  return reframeOrHold('hold');
}

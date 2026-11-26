import { active, dist, timeToContact, underFire, type EngageConfig, type TrackedEngagement } from './engagements.js';
import type { HeroFrame, ObjectiveFrame, WorldFrame } from './frames.js';

/**
 * Explainable engagement scoring. Every term is in [0, 1] before weighting and is kept for the explanation:
 *   E = intensity + kill_threat + size + objective + anticipation + momentum   (each × weight × phase factor)
 * The continuity bonus for the current shot is added by the director, not here.
 */

export type Phase = 'early' | 'mid' | 'late';
export type ShotKind = 'pov' | 'chase' | 'overhead';
export const TERMS = ['intensity', 'killThreat', 'size', 'objective', 'anticipation', 'momentum'] as const;
export type Term = typeof TERMS[number];
export type Terms = Record<Term, number>;

export interface ScoreConfig {
  weights: Terms;
  /** Multipliers on top of `weights` per match phase; a missing term means 1. */
  phaseWeights: Record<Phase, Partial<Terms>>;
  /** Game minute the mid and late phases start. */
  phaseStartsMin: { mid: number; late: number };
  /** Health bars lost over the damage window that give an intensity of about 0.63 (1 − 1/e). */
  intensityScale: number;
  /** Enemies within the engage radius that count as full pressure on a hero. */
  pressureEnemies: number;
  /** A damaged objective this close to the fight (game units) counts toward its score. */
  objectiveRadius: number;
  /** Share of an objective's max health lost over the damage window that counts as full objective pressure. */
  objectiveDamageScale: number;
  /** Weight per objective entity type. Which in-game objective each type is (Walker, Patron, …) is not verified. */
  objectiveWeights: Record<string, number>;
  /** Momentum compares the base score with the one this many seconds ago. */
  momentumWindowSec: number;
  /** A base-score rise of this much over the window is full momentum. */
  momentumScale: number;
  /** Engagements with at least this many heroes, or wider than `overheadSpread`, get an overhead shot. */
  overheadMinHeroes: number;
  overheadSpread: number;
  /** Ambient (no fight) candidate weights. */
  ambientWeights: { proximity: number; lowHealth: number; carry: number; objective: number };
}

export interface Focus {
  controller: number;
  /** (1 − health ratio) × pressure for this hero. */
  threat: number;
  hpRatio: number | null;
  /** Enemy heroes within the engage radius, or (while under fire with none that close) within the fire radius. */
  enemiesNear: number;
  why: 'kill-threat' | 'gank-target' | 'most-involved';
}

export interface ScoredEngagement extends TrackedEngagement {
  terms: Terms;
  weighted: Terms;
  /** Sum of the weighted terms except momentum (what momentum is measured on). */
  base: number;
  total: number;
  phase: Phase;
  focus: Focus;
  shot: ShotKind;
  /** Key of the objective that contributed, if any. */
  objective: string | null;
  gank: boolean;
}

export interface AmbientCandidate {
  controller: number;
  score: number;
  terms: { proximity: number; lowHealth: number; carry: number; objective: number };
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

export function phaseAt(t: number, cfg: ScoreConfig): Phase {
  const min = t / 60;
  return min >= cfg.phaseStartsMin.late ? 'late' : min >= cfg.phaseStartsMin.mid ? 'mid' : 'early';
}

const enemiesWithin = (h: HeroFrame, heroes: HeroFrame[], r: number) =>
  heroes.filter((e) => e.team !== h.team && dist(e.position!, h.position!) <= r).length;

/**
 * Health-weighted pressure on one hero: low health with enemies close, or damage coming in while an enemy hero is
 * within the fire radius (damage alone could be troopers, so an enemy hero has to be in range).
 */
export function heroThreat(h: HeroFrame, heroes: HeroFrame[], engage: EngageConfig, cfg: ScoreConfig): { threat: number; enemiesNear: number } {
  const enemiesNear = enemiesWithin(h, heroes, engage.engageRadius);
  if (h.hpRatio === null) return { threat: 0, enemiesNear };
  const incoming = h.maxHealth ? clamp01(h.damageTaken / h.maxHealth / 0.5) : 0;
  const atRange = enemiesNear > 0 || !underFire(h, engage) ? 0 : enemiesWithin(h, heroes, engage.fireRadius);
  const pressure = Math.max(clamp01(enemiesNear / cfg.pressureEnemies), enemiesNear + atRange > 0 ? incoming : 0);
  return { threat: (1 - h.hpRatio) * pressure, enemiesNear: enemiesNear || atRange };
}

function objectivePressure(o: ObjectiveFrame, cfg: ScoreConfig): number {
  if (o.damage <= 0) return 0;
  const w = cfg.objectiveWeights[o.type] ?? 0;
  // Without a max health the size of the hit is unknown: count it as half pressure rather than guess a scale.
  return w * (o.maxHealth ? clamp01(o.damage / o.maxHealth / cfg.objectiveDamageScale) : 0.5);
}

function nearestObjective(points: Array<readonly number[]>, objectives: ObjectiveFrame[], cfg: ScoreConfig): { key: string; value: number } | null {
  let best: { key: string; value: number } | null = null;
  for (const o of objectives) {
    if (!o.position) continue;
    const pos = o.position;
    if (!points.some((p) => dist(p, pos) <= cfg.objectiveRadius)) continue;
    const v = objectivePressure(o, cfg);
    if (v > 0 && (!best || v > best.value)) best = { key: o.key, value: v };
  }
  return best;
}

/** A hero with two or more enemies converging and no ally in support range. */
function isGankTarget(h: HeroFrame, heroes: HeroFrame[], engage: EngageConfig): boolean {
  const allies = heroes.filter((a) => a.team === h.team && a.controller !== h.controller && dist(a.position!, h.position!) <= engage.supportRadius);
  if (allies.length) return false;
  const converging = heroes.filter((e) => {
    if (e.team === h.team || dist(e.position!, h.position!) > engage.threatRadius) return false;
    const ttc = timeToContact(h, e, engage);
    return ttc !== null && ttc <= engage.ttcMaxSec;
  });
  return converging.length >= 2;
}

export function shotFor(e: { members: number[]; sides: Record<number, number>; spread: number }, cfg: ScoreConfig): ShotKind {
  if (e.members.length >= cfg.overheadMinHeroes || e.spread > cfg.overheadSpread) return 'overhead';
  return Math.max(...Object.values(e.sides)) <= 2 ? 'pov' : 'chase';
}

export function scoreEngagement(
  e: TrackedEngagement, frame: WorldFrame, history: Array<[number, number]>, engage: EngageConfig, cfg: ScoreConfig,
): ScoredEngagement {
  const heroes = active(frame.heroes);
  const members = heroes.filter((h) => e.members.includes(h.controller));

  const bars = members.reduce((s, h) => s + (h.maxHealth ? h.damageTaken / h.maxHealth : 0), 0);
  const intensity = 1 - Math.exp(-bars / cfg.intensityScale);

  const threats = members.map((h) => ({ h, ...heroThreat(h, heroes, engage, cfg), gank: isGankTarget(h, heroes, engage) }));
  const killThreat = Math.max(0, ...threats.map((x) => x.threat));
  const gank = threats.some((x) => x.gank);

  const size = Math.log2(1 + members.length) / Math.log2(13);
  const obj = nearestObjective([e.centroid, ...members.map((h) => h.position!)], frame.objectives, cfg);
  const anticipation = Math.max(e.imminent && e.ttc !== null ? clamp01(1 - e.ttc / engage.ttcMaxSec) : 0, gank ? 0.8 : 0);

  const phase = phaseAt(frame.time, cfg);
  const mul = (k: Term) => cfg.weights[k] * (cfg.phaseWeights[phase][k] ?? 1);
  const terms: Terms = { intensity, killThreat, size, objective: obj ? clamp01(obj.value) : 0, anticipation, momentum: 0 };
  const weighted = {} as Terms;
  for (const k of TERMS) weighted[k] = terms[k] * mul(k);
  const base = TERMS.filter((k) => k !== 'momentum').reduce((s, k) => s + weighted[k], 0);
  const oldest = history.find(([ht]) => frame.time - ht <= cfg.momentumWindowSec);
  terms.momentum = oldest ? clamp01((base - oldest[1]) / cfg.momentumScale) : 0;
  weighted.momentum = terms.momentum * mul('momentum');

  // Focus: the hero most likely to be in the next kill.
  const involvement = (h: HeroFrame) => h.damageDealt + h.damageTaken;
  const byThreat = [...threats].sort((a, b) => b.threat - a.threat || involvement(b.h) - involvement(a.h) || a.h.controller - b.h.controller);
  const gankTarget = threats.filter((x) => x.gank).sort((a, b) => a.h.controller - b.h.controller)[0];
  const top = byThreat[0]!;
  const pick = killThreat > 0 ? { x: top, why: 'kill-threat' as const }
    : gankTarget ? { x: gankTarget, why: 'gank-target' as const }
    : { x: [...threats].sort((a, b) => involvement(b.h) - involvement(a.h) || dist(a.h.position!, e.centroid) - dist(b.h.position!, e.centroid) || a.h.controller - b.h.controller)[0]!, why: 'most-involved' as const };

  return {
    ...e, terms, weighted, base, total: base + weighted.momentum, phase,
    focus: { controller: pick.x.h.controller, threat: pick.x.threat, hpRatio: pick.x.h.hpRatio, enemiesNear: pick.x.enemiesNear, why: pick.why },
    shot: shotFor(e, cfg), objective: obj?.key ?? null, gank,
  };
}

/** Ranks heroes for ambient mode (no fight): enemy proximity, low health, souls lead and nearby objective damage. */
export function ambientCandidates(frame: WorldFrame, engage: EngageConfig, cfg: ScoreConfig): AmbientCandidate[] {
  const heroes = active(frame.heroes);
  const worths = heroes.map((h) => h.netWorth).filter((w): w is number => w !== null).sort((a, b) => b - a);
  return heroes.map((h) => {
    const proximity = clamp01(enemiesWithin(h, heroes, engage.threatRadius) / cfg.pressureEnemies);
    const lowHealth = h.hpRatio === null ? 0 : 1 - h.hpRatio;
    const carry = h.netWorth === null || worths.length < 2 ? 0 : 1 - worths.indexOf(h.netWorth) / (worths.length - 1);
    const objective = clamp01(nearestObjective([h.position!], frame.objectives, cfg)?.value ?? 0);
    const terms = { proximity, lowHealth, carry, objective };
    const w = cfg.ambientWeights;
    return { controller: h.controller, terms, score: proximity * w.proximity + lowHealth * w.lowHealth + carry * w.carry + objective * w.objective };
  }).sort((a, b) => b.score - a.score || a.controller - b.controller);
}

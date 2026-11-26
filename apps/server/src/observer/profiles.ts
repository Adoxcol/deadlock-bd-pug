import { readFileSync } from 'node:fs';
import type { EngageConfig } from './engagements.js';
import type { WorldConfig } from './frames.js';
import type { ScoreConfig } from './scoring.js';

/** Switching policy. Times are game seconds. */
export interface SwitchConfig {
  /** Shortest time on a fight before a normal switch. */
  minHoldSec: number;
  /** A challenger must beat the current shot (plus continuity bonus) by this fraction… */
  hysteresis: number;
  /** …for this long. */
  confirmSec: number;
  /** A challenger with kill threat at or above this may cut in early when the current shot is calm. */
  emergencyThreat: number;
  /** The current shot counts as calm below this score. */
  calmScore: number;
  /** Never leave a fight whose kill threat is at or above this (pre-kill lock). */
  lockThreat: number;
  /** Stay on a killed target this long, then follow the killer. */
  deathHoldSec: number;
  /** Returning to a target shown this recently is penalised… */
  pingPongWindowSec: number;
  /** …by this fraction of its score. */
  pingPongPenalty: number;
  /** Shortest time between two switches of any kind. */
  cooldownSec: number;
  /** Added to the current shot's score. */
  continuityBonus: number;
  /** Ambient (no fight) holds: no switch before the minimum, rotate after the maximum. */
  ambientMinHoldSec: number;
  ambientMaxHoldSec: number;
  /** Mode stays "aftermath" this long after the shown fight ends. */
  aftermathSec: number;
  /** Shortest time between shot-kind changes (POV/chase/overhead) on the same target. */
  reframeHoldSec: number;
  /** An engagement that vanishes for up to this long keeps its identity. */
  engagementGraceSec: number;
}

export interface DirectorConfig {
  name: string;
  /** True while the numbers are placeholders that haven't been tuned on real recordings. */
  untuned: boolean;
  /** Director steps per game second. */
  stepHz: number;
  world: WorldConfig;
  engage: EngageConfig;
  score: ScoreConfig;
  switching: SwitchConfig;
}

/**
 * Default profile. Every radius, weight and threshold below is a PLACEHOLDER chosen so the engine runs;
 * none has been measured. Distances are game units (Source 2), times are game seconds. They are to be tuned
 * on recordings from real matches once the Phase 0 gates pass (docs/OBSERVER.md, "Tuning").
 */
export const DEFAULT_PROFILE: DirectorConfig = {
  name: 'default',
  untuned: true,
  stepHz: 10,
  world: { velocityTauSec: 0.5, damageHalfLifeSec: 3, teleportSpeed: 3000, respawnGuardSec: 2, staleSec: 15 },
  engage: { engageRadius: 1200, fireRadius: 2200, underFireRatio: 0.05, threatRadius: 3000, supportRadius: 800, ttcMaxSec: 6, minClosingSpeed: 50 },
  score: {
    weights: { intensity: 1, killThreat: 1.5, size: 0.5, objective: 1, anticipation: 0.8, momentum: 0.4 },
    phaseWeights: { early: { objective: 0.8 }, mid: {}, late: { objective: 1.3, size: 1.2 } },
    phaseStartsMin: { mid: 10, late: 25 },
    intensityScale: 0.5,
    pressureEnemies: 2,
    objectiveRadius: 2000,
    objectiveDamageScale: 0.05,
    objectiveWeights: { mid_boss: 1, boss_tier3: 1, boss_tier2: 0.8, trooper_barrack_boss: 0.6, destroyable_building: 0.5, base_defense_sentry: 0.4, shielded_sentry: 0.4 },
    momentumWindowSec: 2,
    momentumScale: 0.5,
    overheadMinHeroes: 6,
    overheadSpread: 2500,
    ambientWeights: { proximity: 0.3, lowHealth: 0.1, carry: 0.2, objective: 0.4 },
  },
  switching: {
    minHoldSec: 5, hysteresis: 0.3, confirmSec: 1, emergencyThreat: 0.75, calmScore: 0.4, lockThreat: 0.6,
    deathHoldSec: 1.75, pingPongWindowSec: 20, pingPongPenalty: 0.25, cooldownSec: 1.5, continuityBonus: 0.2,
    ambientMinHoldSec: 8, ambientMaxHoldSec: 15, aftermathSec: 3, reframeHoldSec: 2.5, engagementGraceSec: 1.5,
  },
};

/** Objects whose keys are open (new entries allowed), by path. */
const OPEN = new Set(['score.objectiveWeights', 'score.phaseWeights.early', 'score.phaseWeights.mid', 'score.phaseWeights.late']);
/** Values that must be strictly positive. */
const POSITIVE = [
  'stepHz', 'world.velocityTauSec', 'world.damageHalfLifeSec', 'world.teleportSpeed', 'world.staleSec',
  'engage.engageRadius', 'engage.fireRadius', 'engage.underFireRatio', 'engage.threatRadius', 'engage.supportRadius', 'engage.ttcMaxSec',
  'score.intensityScale', 'score.pressureEnemies', 'score.objectiveRadius', 'score.objectiveDamageScale', 'score.momentumWindowSec', 'score.momentumScale', 'score.overheadMinHeroes',
];

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

function merge(base: unknown, over: unknown, path: string): unknown {
  if (!isObj(base)) {
    if (typeof over !== typeof base || (typeof over === 'number' && !Number.isFinite(over))) throw new Error(`Profile: ${path} must be a ${typeof base}`);
    return over;
  }
  if (!isObj(over)) throw new Error(`Profile: ${path || 'profile'} must be an object`);
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) {
    const p = path ? `${path}.${k}` : k;
    if (!(k in base)) {
      if (!OPEN.has(path)) throw new Error(`Profile: unknown setting ${p}`);
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`Profile: ${p} must be a number`);
      out[k] = v; continue;
    }
    out[k] = merge(base[k], v, p);
  }
  return out;
}

/** Applies a partial profile (e.g. a JSON file) over the defaults. Throws on unknown keys or wrong types. */
export function resolveProfile(overrides: unknown, base: DirectorConfig = DEFAULT_PROFILE): DirectorConfig {
  if (overrides === undefined || overrides === null) return base;
  const cfg = merge(base, overrides, '') as DirectorConfig;
  for (const p of POSITIVE) {
    const v = p.split('.').reduce<unknown>((o, k) => (isObj(o) ? o[k] : undefined), cfg);
    if (typeof v !== 'number' || !(v > 0)) throw new Error(`Profile: ${p} must be greater than 0`);
  }
  if (cfg.engage.threatRadius < cfg.engage.engageRadius) throw new Error('Profile: engage.threatRadius must be at least engage.engageRadius');
  if (cfg.engage.fireRadius < cfg.engage.engageRadius) throw new Error('Profile: engage.fireRadius must be at least engage.engageRadius');
  if (cfg.switching.ambientMaxHoldSec < cfg.switching.ambientMinHoldSec) throw new Error('Profile: switching.ambientMaxHoldSec must be at least ambientMinHoldSec');
  return cfg;
}

/** Reads a profile JSON file and applies it over the defaults. Throws with the file name on any problem. */
export function loadProfile(path: string): DirectorConfig {
  let overrides: unknown;
  try { overrides = JSON.parse(readFileSync(path, 'utf8')); } catch (e) { throw new Error(`Can't read profile ${path}: ${(e as Error).message}`); }
  return resolveProfile(overrides);
}

import { quantile } from './analyze.js';
import type { Mode, Why } from './director.js';
import type { KillEvent } from './frames.js';

/**
 * Offline director metrics, computed from a replay. They measure the camera against what happened in the
 * telemetry; they are not a judgement of broadcast quality, which needs people watching.
 */

/** A stretch of time on one target (or with automation suspended). */
export interface Segment { from: number; to: number; target: number | null; why: Why; suspended: boolean }

export interface KillCheck {
  kill: KillEvent;
  /** The hero on camera was the victim or the killer. */
  onTarget: boolean;
  /** …or the victim was in the fight on camera. */
  inShot: boolean;
  /** How long the camera had been on that target when the kill happened (only when `inShot`). */
  leadSec: number | null;
}

export interface Spread { median: number; p10: number; p90: number }

export interface ReplayMetrics {
  durationSec: number;
  kills: number;
  onTarget: number; inShot: number;
  /** Shares of all kills; null without kills. */
  coverageOnTarget: number | null; coverageInShot: number | null;
  switches: number;
  switchesPerMin: number | null;
  /** Time on one target between switches (suspended stretches excluded). */
  holdSec: Spread | null;
  /** For covered kills: time the camera had been there before the kill. */
  anticipationSec: Spread | null;
  suspendedSec: number;
  modeSec: Partial<Record<Mode, number>>;
  /** Switch counts per reason. */
  switchWhy: Partial<Record<Why, number>>;
}

const spread = (xs: number[]): Spread | null => (xs.length ? { median: quantile(xs, 0.5)!, p10: quantile(xs, 0.1)!, p90: quantile(xs, 0.9)! } : null);

export function computeMetrics(input: { start: number; end: number; segments: Segment[]; kills: KillCheck[]; modeSec: Partial<Record<Mode, number>>; switchWhy: Partial<Record<Why, number>> }): ReplayMetrics {
  const durationSec = Math.max(0, input.end - input.start);
  const k = input.kills;
  const onTarget = k.filter((x) => x.onTarget).length; const inShot = k.filter((x) => x.inShot).length;
  const shown = input.segments.filter((s) => !s.suspended && s.target !== null);
  const switches = Object.values(input.switchWhy).reduce((a, b) => a + (b ?? 0), 0);
  return {
    durationSec, kills: k.length, onTarget, inShot,
    coverageOnTarget: k.length ? onTarget / k.length : null, coverageInShot: k.length ? inShot / k.length : null,
    switches, switchesPerMin: durationSec > 0 ? switches / (durationSec / 60) : null,
    holdSec: spread(shown.map((s) => s.to - s.from).filter((d) => d > 0)),
    anticipationSec: spread(k.filter((x) => x.leadSec !== null).map((x) => x.leadSec!)),
    suspendedSec: input.segments.filter((s) => s.suspended).reduce((a, s) => a + (s.to - s.from), 0),
    modeSec: input.modeSec, switchWhy: input.switchWhy,
  };
}

import { BUILTIN_HEROES } from '../heroes.js';
import type { RecordedLine } from '../live/recording.js';
import { gameClock } from './analyze.js';
import { plannedCommands } from './camera.js';
import { StreamStartFix } from './frames.js';
import { DEFAULT_PROFILE, type DirectorConfig } from './profiles.js';
import { ShadowRun, type RosterEntry, type RunResult } from './run.js';
import { TERMS, type ScoredEngagement } from './scoring.js';

/**
 * Shadow replay: runs the director over a live-events recording exactly as it runs live (the same `ShadowRun`
 * the live service uses, stepped at `stepHz` in game time) and reports its decisions and metrics.
 * No camera commands are sent; "would send" is what shadow mode plans.
 */

export type { RosterEntry };
export type ReplayResult = RunResult;

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

export async function replayRecording(lines: AsyncIterable<RecordedLine>, profile: DirectorConfig = DEFAULT_PROFILE): Promise<ReplayResult> {
  const run = new ShadowRun(profile);
  const fix = new StreamStartFix();
  for await (const l of lines) for (const [n, d, t] of fix.push(l.e, obj(l.d), l.t)) run.event(n, d, t);
  for (const [n, d, t] of fix.flush()) run.event(n, d, t);
  run.finish();
  return run.result();
}

// ---------- Text report ----------

const TEAM: Record<number, string> = { 2: 'Amber', 3: 'Sapphire' };
const pct = (v: number | null) => (v === null ? '–' : `${Math.round(v * 100)}%`);
const s1 = (v: number) => `${v.toFixed(1)} s`;
export const clock = (t: number) => `${gameClock(t)}.${Math.floor(Math.abs(t) * 10) % 10}`;

export function heroName(heroId: number | null): string {
  if (heroId === null) return 'hero ?';
  return BUILTIN_HEROES.find((h) => h.id === heroId)?.name ?? `hero ${heroId}`;
}

export function heroLabel(roster: Map<number, RosterEntry>, controller: number | null): string {
  if (controller === null) return 'unknown hero';
  const r = roster.get(controller);
  if (!r) return `controller ${controller}`;
  return `${r.name ?? `controller ${controller}`} (${heroName(r.heroId)}, ${TEAM[r.team] ?? `team ${r.team}`}, slot ${r.slot ?? '?'})`;
}

const TERM_LABEL: Record<string, string> = { intensity: 'intensity', killThreat: 'kill threat', size: 'size', objective: 'objective', anticipation: 'anticipation', momentum: 'momentum' };

/** One line of explanation for an engagement: sides, age, score and its biggest terms. */
export function explainEngagement(e: ScoredEngagement, t: number): string {
  const sides = Object.keys(e.sides).sort().map((k) => e.sides[Number(k)]).join('v');
  const top = [...TERMS].filter((k) => e.weighted[k] > 0).sort((a, b) => e.weighted[b] - e.weighted[a]).slice(0, 3)
    .map((k) => `${TERM_LABEL[k]} ${e.terms[k].toFixed(2)}`).join(', ');
  const focus = e.focus.why === 'kill-threat' ? `focus at ${e.focus.hpRatio === null ? '?' : Math.round(e.focus.hpRatio * 100)}% HP, ${e.focus.enemiesNear} ${e.focus.enemiesNear === 1 ? 'enemy' : 'enemies'} in range`
    : e.focus.why === 'gank-target' ? 'focus: gank target' : 'focus: most involved';
  return `${sides}${e.imminent ? ' forming' : ''} fight #${e.id} (${Math.round(t - e.startedAt)} s) · score ${e.total.toFixed(2)}${top ? ` (${top})` : ''} · ${focus}${e.gank ? ' · gank' : ''}`;
}

export function formatReplay(r: ReplayResult, file: string, opts: { log?: 'switches' | 'none'; maxLog?: number; heading?: [title: string, note: string] } = {}): string {
  const out: string[] = [];
  const roster = new Map(r.roster.map((x) => [x.controller, x]));
  const slotOf = (c: number) => roster.get(c)?.slot ?? null;
  const [title, note] = opts.heading ?? ['SHADOW REPLAY', 'The director ran on recorded telemetry. No camera commands were sent; "would send" is what shadow mode planned.'];
  out.push(`${title} — ${file}`);
  out.push(note);
  out.push(r.profile.untuned
    ? `Profile: ${r.profile.name}. Its radii, weights and thresholds are UNTUNED PLACEHOLDERS: read the numbers below as a test of the engine, not of the camera.`
    : `Profile: ${r.profile.name}.`);
  out.push('');
  out.push('Telemetry');
  out.push(`  Events: ${r.events} · director steps: ${r.frames} at ${r.profile.stepHz}/s · game time ${r.start === null ? '?' : clock(r.start)}–${r.end === null ? '?' : clock(r.end)}`);
  const positioned = r.roster.filter((x) => x.framesWithPosition > 0).length;
  out.push(`  Heroes: ${r.roster.length}, ${positioned} with positions`);
  for (const x of r.roster) out.push(`    slot ${String(x.slot ?? '?').padStart(2)}  ${(TEAM[x.team] ?? `team ${x.team}`).padEnd(8)}  ${heroName(x.heroId).padEnd(14)}  ${x.name ?? `controller ${x.controller}`}  (position in ${r.frames ? Math.round((x.framesWithPosition / r.frames) * 100) : 0}% of steps)`);
  if (!positioned) out.push('  No hero positions in this recording, so the director had nothing to direct and stayed suspended.');

  const m = r.metrics;
  out.push('');
  out.push('Metrics');
  if (!m) out.push('  No timed events: nothing to measure.');
  else {
    out.push(`  Kills: ${m.kills}${r.unresolvedKills ? ` (+${r.unresolvedKills} with an unknown victim, not counted)` : ''}`);
    out.push(`  Kill coverage: victim or killer on camera ${m.onTarget}/${m.kills} (${pct(m.coverageOnTarget)}) · victim in the fight on camera ${m.inShot}/${m.kills} (${pct(m.coverageInShot)})`);
    out.push(`  Anticipation: ${m.anticipationSec ? `on covered kills the camera had been there a median ${s1(m.anticipationSec.median)} (p10 ${s1(m.anticipationSec.p10)}, p90 ${s1(m.anticipationSec.p90)})` : '–'}`);
    const why = Object.entries(m.switchWhy).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0)).map(([k, v]) => `${k} ${v}`).join(', ');
    out.push(`  Switches: ${m.switches}${m.switchesPerMin === null ? '' : ` (${m.switchesPerMin.toFixed(1)}/min)`}${why ? ` — ${why}` : ''}`);
    out.push(`  Hold per target: ${m.holdSec ? `median ${s1(m.holdSec.median)} (p10 ${s1(m.holdSec.p10)}, p90 ${s1(m.holdSec.p90)})` : '–'}`);
    const total = Object.values(m.modeSec).reduce((a, b) => a + (b ?? 0), 0);
    const modes = Object.entries(m.modeSec).sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0)).map(([k, v]) => `${k} ${pct(total ? (v ?? 0) / total : null)}`).join(' · ');
    out.push(`  Time by mode: ${modes || '–'}`);
    out.push(`  Suspended (stale telemetry or no heroes): ${s1(m.suspendedSec)}`);
  }

  if (opts.log !== 'none') {
    out.push('');
    out.push('Decision log (switches, reframes, suspensions)');
    const limit = opts.maxLog ?? Infinity;
    for (const d of r.log.slice(0, limit)) {
      const head = `  ${clock(d.time).padStart(8)}  `;
      if (d.action === 'suspend') { out.push(`${head}SUSPEND  ${d.why}`); continue; }
      if (!d.shot) continue;
      const e = d.shot.engagementId !== null ? d.engagements.find((x) => x.id === d.shot!.engagementId) : undefined;
      const what = e ? explainEngagement(e, d.time) : d.currentScore !== null ? `ambient · score ${(d.currentScore - r.profile.switching.continuityBonus).toFixed(2)}` : 'ambient';
      const cmds = plannedCommands(d, slotOf);
      const verb = d.action === 'switch' ? 'SWITCH ' : d.action === 'reframe' ? 'REFRAME' : 'RESUME ';
      out.push(`${head}${verb}  ${heroLabel(roster, d.shot.target)} · ${d.shot.kind} · ${d.why} · ${d.mode}`);
      out.push(`  ${' '.repeat(8)}  ${' '.repeat(9)}${what}${cmds.length ? ` · would send: ${cmds.join('; ')}` : ''}`);
    }
    if (r.log.length > limit) out.push(`  … ${r.log.length - limit} more (use --json for all)`);
    if (!r.log.length) out.push('  none');
  }
  return out.join('\n');
}

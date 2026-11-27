import { describe, expect, it } from 'vitest';
import { NullController, plannedCommands } from '../src/observer/camera.js';
import { initialState, step, type Decision, type DirectorCommand, type DirectorState } from '../src/observer/director.js';
import { detectEngagements, emptyTracker, timeToContact, trackEngagements } from '../src/observer/engagements.js';
import { StreamStartFix, WorldModel, type HeroFrame, type ObjectiveFrame, type WorldFrame } from '../src/observer/frames.js';
import { computeMetrics } from '../src/observer/metrics.js';
import { DEFAULT_PROFILE, resolveProfile, type DirectorConfig } from '../src/observer/profiles.js';
import { formatReplay, replayRecording } from '../src/observer/replay.js';
import { iterLines, syntheticRecording } from './fixtures/observerSynthetic.js';
import { ambientCandidates, scoreEngagement, shotFor } from '../src/observer/scoring.js';

// SYNTHETIC TEST DATA. Every frame and recording below is hand-made to exercise one rule; none of it comes from a
// real match, and the profile is the untuned default (placeholder radii and thresholds).
const P = DEFAULT_PROFILE;

function hero(controller: number, team: number, x: number, y = 0, o: Partial<HeroFrame> = {}): HeroFrame {
  const h: HeroFrame = {
    controller, slot: controller, name: `p${controller}`, team, heroId: null, alive: true, diedAt: null, killedBy: null,
    position: [x, y, 0], velocity: [0, 0, 0], health: 1000, maxHealth: 1000, hpRatio: 1, damageTaken: 0, damageDealt: 0, netWorth: null, ...o,
  };
  if (o.health !== undefined && o.hpRatio === undefined) h.hpRatio = h.health! / h.maxHealth!;
  return h;
}
const frame = (time: number, heroes: HeroFrame[], extra: Partial<WorldFrame> = {}): WorldFrame =>
  ({ time, tick: Math.round(time * 64), paused: false, heroes, objectives: [], kills: [], stale: false, ...extra });

/** Steps the director through frames built by `at(t)` every 0.1 s from `from` to `to`. Returns every decision. */
function run(at: (t: number) => WorldFrame, from: number, to: number, opts: { state?: DirectorState; cfg?: DirectorConfig; commands?: Record<number, DirectorCommand[]> } = {}) {
  let state = opts.state ?? initialState();
  const decisions: Decision[] = [];
  for (let i = Math.round(from * 10); i <= Math.round(to * 10); i++) {
    const t = i / 10;
    const r = step(state, at(t), opts.cfg ?? P, opts.commands?.[i] ?? []);
    state = r.state; decisions.push(r.decision);
  }
  return { state, decisions, switches: decisions.filter((d) => d.action === 'switch') };
}

// A quiet 1v1 at full health (low score) and a second fight placed far away.
const quiet = (t: number) => [hero(1, 2, 0), hero(2, 3, 600)];
const FAR = 20000;
const hotFight = (hp: number, extra: Partial<HeroFrame> = {}) => [
  hero(3, 2, FAR, 0, { health: hp, damageTaken: 1000 - hp, ...extra }), hero(4, 3, FAR + 500), hero(5, 3, FAR + 700), hero(6, 2, FAR + 300, 400),
];

describe('observer world model (synthetic events)', () => {
  const cfg = P.world;
  const ev = (w: WorldModel, name: string, t: number, d: Record<string, unknown>, receipt = 1000 + t * 1000) => w.apply(name, { tick: Math.round(t * 64), game_time: t, ...d }, receipt);

  it('maps pawns to controllers, tracks velocity, damage windows, kills and respawns', () => {
    const w = new WorldModel(cfg);
    ev(w, 'player_controller_entity_create', 0, { entity_index: 1, team: 2, player_slot: 3, steam_name: 'A', pawn: 101, hero_damage: 0 });
    ev(w, 'player_controller_entity_create', 0, { entity_index: 2, team: 3, player_slot: 7, steam_name: 'B', pawn: 102 });
    ev(w, 'player_controller_entity_create', 0, { entity_index: 9, team: 1, steam_name: 'spectator' });
    ev(w, 'player_pawn_entity_create', 0, { entity_index: 101, controller: 1, position: [0, 0, 0], health: 1000, max_health: 1000 });
    ev(w, 'player_pawn_entity_create', 0, { entity_index: 102, controller: 2, position: [5000, 0, 0], health: 900, max_health: 900 });
    ev(w, 'player_pawn_entity_update', 1, { entity_index: 101, position: [300, 0, 0], health: 600 });
    let f = w.frame()!;
    expect(f.heroes.map((h) => h.controller)).toEqual([1, 2]); // team 1 is not a playing team
    const a = f.heroes[0]!;
    expect(a.slot).toBe(3);
    expect(a.velocity[0]).toBeCloseTo(300 * (1 - Math.exp(-1 / cfg.velocityTauSec)), 5);
    expect(a.damageTaken).toBeCloseTo(400, 5);
    expect(a.hpRatio).toBeCloseTo(0.6, 5);

    ev(w, 'player_controller_entity_update', 4, { entity_index: 1, hero_damage: 500 });
    f = w.frame()!;
    expect(f.heroes[0]!.damageTaken).toBeCloseTo(400 * 0.5 ** (3 / cfg.damageHalfLifeSec), 5);
    expect(f.heroes[0]!.damageDealt).toBe(500);

    ev(w, 'hero_killed', 5, { entindex_victim: 102, entindex_attacker: 101, entindex_assisters: [101] });
    ev(w, 'hero_killed', 5, { entindex_victim: 102, entindex_attacker: 101 }); // duplicate
    f = w.frame()!;
    expect(f.kills).toEqual([{ time: 5, tick: 320, victim: 2, attacker: 1, assisters: [], firstBlood: false }]);
    expect(f.heroes[1]!).toMatchObject({ alive: false, diedAt: 5, killedBy: 1 });
    expect(w.frame()!.kills).toEqual([]);

    ev(w, 'player_pawn_entity_update', 6, { entity_index: 102, health: 900 }); // inside the respawn guard
    expect(w.frame()!.heroes[1]!.alive).toBe(false);
    ev(w, 'player_pawn_entity_update', 7.5, { entity_index: 102, health: 900, position: [9000, 0, 0] });
    expect(w.frame()!.heroes[1]!).toMatchObject({ alive: true, killedBy: null, velocity: [0, 0, 0] });
  });

  it('tracks objective damage and staleness, and ignores teleports for velocity', () => {
    const w = new WorldModel(cfg);
    ev(w, 'player_controller_entity_create', 0, { entity_index: 1, team: 2, pawn: 101 });
    ev(w, 'player_pawn_entity_create', 0, { entity_index: 101, position: [0, 0, 0] }); // no controller field: uses the controller's pawn
    ev(w, 'player_pawn_entity_update', 0.1, { entity_index: 101, position: [5000, 0, 0] }); // 50 000 u/s: teleport
    ev(w, 'mid_boss_entity_create', 0.1, { entity_index: 600, health: 10000, max_health: 10000, position: [1, 2, 3] });
    ev(w, 'mid_boss_entity_update', 0.2, { entity_index: 600, health: 9000 });
    const f = w.frame(1000 + 0.2 * 1000 + 1)!;
    expect(f.heroes[0]!.velocity).toEqual([0, 0, 0]);
    expect(f.heroes[0]!.position).toEqual([5000, 0, 0]);
    expect(f.objectives).toEqual([{ key: 'mid_boss:600', type: 'mid_boss', team: null, lane: null, position: [1, 2, 3], health: 9000, maxHealth: 10000, alive: true, damage: 1000 }]);
    expect(f.stale).toBe(false);
    expect(w.frame(1000 + 0.2 * 1000 + cfg.staleSec * 1000 + 1)!.stale).toBe(true);
    ev(w, 'mid_boss_entity_delete', 0.3, { entity_index: 600 });
    expect(w.frame()!.objectives[0]!.alive).toBe(false);
  });

  it('falls back to tick time when game_time is missing', () => {
    const w = new WorldModel(cfg);
    w.apply('tick_end', { tick: 640, game_time: 30 });
    w.apply('tick_end', { tick: 704 });
    expect(w.time).toBeCloseTo(31, 5);
  });
});

describe('observer engagements (synthetic frames)', () => {
  const E = P.engage;
  it('links opposing heroes in range and their supporting allies, not lone groups', () => {
    const es = detectEngagements([hero(1, 2, 0), hero(2, 3, 1000), hero(3, 2, -700), hero(4, 2, -5000), hero(5, 3, 9000), hero(6, 3, 9400)], E);
    expect(es).toHaveLength(1);
    expect(es[0]).toMatchObject({ members: [1, 2, 3], sides: { 2: 2, 3: 1 }, imminent: false, ttc: null });
  });

  it('links heroes at range when either is losing health (a shooter fight), not otherwise', () => {
    const apart = (taken: number) => [hero(1, 2, 0, 0, { health: 1000 - taken, damageTaken: taken }), hero(2, 3, 1800)];
    expect(detectEngagements(apart(0), E)).toEqual([]);
    expect(detectEngagements(apart(200), E)[0]).toMatchObject({ members: [1, 2], imminent: false });
    expect(detectEngagements([hero(1, 2, 0, 0, { damageTaken: 200 }), hero(2, 3, E.fireRadius + 100)], E)).toEqual([]);
  });

  it('flags closing heroes inside the threat radius as an imminent fight', () => {
    const closing = [hero(1, 2, 0, 0, { velocity: [400, 0, 0] }), hero(2, 3, 2500, 0, { velocity: [-400, 0, 0] })];
    expect(timeToContact(closing[0]!, closing[1]!, E)).toBeCloseTo((2500 - E.engageRadius) / 800, 5);
    const es = detectEngagements(closing, E);
    expect(es[0]).toMatchObject({ members: [1, 2], imminent: true });
    expect(es[0]!.ttc).toBeCloseTo(1.625, 5);
    expect(detectEngagements([hero(1, 2, 0, 0, { velocity: [-400, 0, 0] }), hero(2, 3, 2500, 0, { velocity: [400, 0, 0] })], E)).toEqual([]);
    expect(detectEngagements([hero(1, 2, 0), hero(2, 3, 1000, 0, { alive: false })], E)).toEqual([]);
  });

  it('keeps engagement identities across frames by membership overlap', () => {
    const a = { members: [1, 2], sides: { 2: 1, 3: 1 }, imminent: false, ttc: null, centroid: [0, 0, 0] as [number, number, number], spread: 0 };
    let r = trackEngagements(emptyTracker(), [a], 0, 1.5);
    expect(r.tracked[0]).toMatchObject({ id: 1, startedAt: 0 });
    r = trackEngagements(r.tracker, [{ ...a, members: [1, 2, 3] }], 1, 1.5);
    expect(r.tracked[0]).toMatchObject({ id: 1, startedAt: 0 });
    // Split: the larger overlap keeps the id.
    r = trackEngagements(r.tracker, [{ ...a, members: [1, 2] }, { ...a, members: [3, 7] }], 2, 1.5);
    expect(r.tracked.map((x) => x.id)).toEqual([1, 2]);
    // Flicker within the grace period keeps the id; past it the engagement ends.
    r = trackEngagements(r.tracker, [{ ...a, members: [3, 7] }], 3, 1.5);
    r = trackEngagements(r.tracker, [{ ...a, members: [1, 2] }, { ...a, members: [3, 7] }], 4, 1.5);
    expect(r.tracked.map((x) => x.id)).toEqual([1, 2]);
    r = trackEngagements(r.tracker, [], 10, 1.5);
    expect(r.ended.map((x) => x.id)).toEqual([1, 2]);
    expect(r.tracker.active).toEqual([]);
  });
});

describe('observer scoring (synthetic frames)', () => {
  const score = (f: WorldFrame) => detectEngagements(f.heroes, P.engage).map((e, i) => scoreEngagement({ ...e, id: i + 1, startedAt: 0 }, f, [], P.engage, P.score));

  it('puts the focus on the hero closest to dying and explains every term', () => {
    const [e] = score(frame(60, [hero(1, 2, 0, 0, { health: 200, damageTaken: 300 }), hero(2, 3, 500), hero(3, 3, -500)]));
    expect(e!.focus).toMatchObject({ controller: 1, why: 'kill-threat', enemiesNear: 2 });
    expect(e!.terms.killThreat).toBeCloseTo(0.8, 5);
    expect(e!.terms.intensity).toBeCloseTo(1 - Math.exp(-0.3 / P.score.intensityScale), 5);
    expect(e!.total).toBeCloseTo(Object.values(e!.weighted).reduce((a, b) => a + b, 0), 9);
    expect(e!.shot).toBe('pov');
  });

  it('scales size logarithmically and picks the shot kind from the fight size', () => {
    const [small] = score(frame(60, [hero(1, 2, 0), hero(2, 3, 500)]));
    const big = score(frame(60, [0, 1, 2, 3, 4, 5].flatMap((i) => [hero(i + 1, 2, i * 150), hero(i + 11, 3, i * 150 + 400)])))[0]!;
    expect(big.terms.size).toBe(1);
    expect(big.terms.size / small!.terms.size).toBeLessThan(3);
    expect(big.shot).toBe('overhead');
    expect(shotFor({ members: [1, 2, 3, 4, 5], sides: { 2: 3, 3: 2 }, spread: 100 }, P.score)).toBe('chase');
  });

  it('adds objective pressure only for a damaged objective near the fight', () => {
    const boss = (x: number): ObjectiveFrame => ({ key: 'mid_boss:600', type: 'mid_boss', team: null, lane: null, position: [x, 0, 0], health: 9000, maxHealth: 10000, alive: true, damage: 1000 });
    const near = score(frame(60, [hero(1, 2, 0), hero(2, 3, 500)], { objectives: [boss(300)] }))[0]!;
    expect(near.objective).toBe('mid_boss:600');
    expect(near.terms.objective).toBe(1);
    expect(score(frame(60, [hero(1, 2, 0), hero(2, 3, 500)], { objectives: [boss(9000)] }))[0]!.terms.objective).toBe(0);
  });

  it('detects a gank: two enemies converging on a hero with no ally near', () => {
    const f = frame(60, [hero(1, 2, 0), hero(2, 3, 2000, 0, { velocity: [-500, 0, 0] }), hero(3, 3, -2000, 0, { velocity: [500, 0, 0] })]);
    const [e] = score(f);
    expect(e).toMatchObject({ gank: true, imminent: true, focus: { controller: 1, why: 'gank-target' } });
    expect(e!.terms.anticipation).toBeGreaterThanOrEqual(0.8);
  });

  it('ranks ambient candidates by enemy proximity, low health and souls', () => {
    const ranked = ambientCandidates(frame(60, [hero(1, 2, 0, 0, { netWorth: 9000 }), hero(2, 2, 9000, 0, { netWorth: 1000 }), hero(3, 3, 11500, 0, { netWorth: 2000 })]), P.engage, P.score);
    // 3: an enemy in threat range and mid souls; 1: richest but alone; 2: enemy near but poorest.
    expect(ranked.map((a) => a.controller)).toEqual([3, 1, 2]);
    expect(ranked.find((a) => a.controller === 1)!.terms).toMatchObject({ proximity: 0, carry: 1 });
    expect(ranked.find((a) => a.controller === 2)!.terms).toMatchObject({ proximity: 0.5, carry: 0 });
  });
});

describe('observer director (synthetic scenarios)', () => {
  it('opens on the best fight and holds it for the minimum hold even when a better one starts', () => {
    const { decisions, switches } = run((t) => frame(t, t < 2 ? quiet(t) : [...quiet(t), ...hotFight(500)]), 0, 8);
    expect(switches[0]).toMatchObject({ time: 0, why: 'initial', mode: 'engaged' });
    expect(decisions.find((d) => d.time === 2)).toMatchObject({ action: 'hold', why: 'min-hold' });
    // Better fight, but not dying (kill threat below emergency): it waits out the hold, then the confirmation.
    const better = switches.find((d) => d.why === 'better-shot')!;
    expect(better.time).toBeCloseTo(P.switching.minHoldSec + P.switching.confirmSec, 5);
    expect(better.shot).toMatchObject({ target: 3, kind: 'pov' });
    expect(decisions.find((d) => d.time === P.switching.minHoldSec)).toMatchObject({ why: 'confirming' });
  });

  it('does not switch for a challenger inside the hysteresis band', () => {
    // Two identical quiet 1v1s: the second never beats the first by 30 %.
    const { switches } = run((t) => frame(t, [...quiet(t), hero(7, 2, FAR), hero(8, 3, FAR + 600)]), 0, 30);
    expect(switches.map((d) => d.why)).toEqual(['initial']);
  });

  it('cuts in early (emergency) when a kill is imminent elsewhere and the current shot is calm', () => {
    const { switches } = run((t) => frame(t, t < 2 ? quiet(t) : [...quiet(t), ...hotFight(100)]), 0, 3);
    expect(switches[1]).toMatchObject({ why: 'emergency', time: 2 });
  });

  it('never leaves a fight with a high kill threat (pre-kill lock)', () => {
    const lockedFight = [hero(1, 2, 0, 0, { health: 300, damageTaken: 700 }), hero(2, 3, 600)];
    const { decisions, switches } = run((t) => frame(t, t < 1 ? lockedFight : [...lockedFight, ...hotFight(50), hero(9, 3, FAR - 400), hero(10, 3, FAR + 900)]), 0, 15);
    expect(switches.map((d) => d.why)).toEqual(['initial']);
    expect(decisions.at(-1)).toMatchObject({ why: 'pre-kill-lock' });
  });

  it('holds on a death, then follows the killer; never stays on a dead hero', () => {
    const before = [hero(1, 2, 0, 0, { health: 200, damageTaken: 800 }), hero(2, 3, 500)];
    const after = (t: number) => [hero(1, 2, 0, 0, { alive: false, diedAt: 5, killedBy: 2, health: 0 }), hero(2, 3, 500), hero(3, 2, 8000)];
    const kill = { time: 5, tick: 320, victim: 1, attacker: 2, assisters: [], firstBlood: false };
    const { decisions, switches } = run((t) => frame(t, t < 5 ? before : after(t), t === 5 ? { kills: [kill] } : {}), 0, 9);
    expect(switches[0]!.shot!.target).toBe(1);
    expect(decisions.find((d) => d.time === 5.5)).toMatchObject({ action: 'hold', why: 'death-hold', mode: 'aftermath' });
    expect(switches[1]).toMatchObject({ why: 'kill-followup', shot: { target: 2 } });
    expect(switches[1]!.time).toBeCloseTo(5 + P.switching.deathHoldSec, 1);

    // No killer known (health reached 0 without a kill event): hold, then switch to a living hero.
    const noKiller = (t: number) => [hero(1, 2, 0, 0, { alive: false, diedAt: 5, health: 0 }), hero(2, 3, 500), hero(3, 2, 8000)];
    const r2 = run((t) => frame(t, t < 5 ? before : noKiller(t)), 0, 9);
    expect(r2.switches[1]).toMatchObject({ why: 'target-dead' });
    expect(r2.switches[1]!.shot!.target).not.toBe(1);
  });

  it('rotates in ambient mode between the minimum and maximum hold, with a ping-pong penalty', () => {
    const lanes = (t: number) => [hero(1, 2, 0), hero(2, 2, 10000), hero(3, 3, 20000), hero(4, 3, 30000)];
    const { switches, decisions } = run((t) => frame(t, lanes(t)), 0, 40);
    expect(switches[0]).toMatchObject({ why: 'initial', mode: 'ambient' });
    const gaps = switches.slice(1).map((d, i) => d.time - switches[i]!.time);
    expect(gaps.length).toBeGreaterThan(0);
    for (const g of gaps) { expect(g).toBeGreaterThanOrEqual(P.switching.ambientMinHoldSec); expect(g).toBeLessThanOrEqual(P.switching.ambientMaxHoldSec + 0.11); }
    expect(new Set(switches.map((d) => d.shot!.target)).size).toBeGreaterThan(1);
    const leftAt = switches[1]!.time; const left = switches[0]!.shot!.target;
    const later = decisions.find((d) => d.time > leftAt && d.challenger?.target === left);
    if (later) expect(later.challenger!.adjusted).toBeCloseTo(later.challenger!.score * (1 - P.switching.pingPongPenalty), 9);
  });

  it('suspends automation on stale telemetry or when no hero can be shown', () => {
    expect(step(initialState(), frame(1, quiet(1), { stale: true }), P).decision).toMatchObject({ action: 'suspend', why: 'telemetry-stale', mode: 'degraded' });
    expect(step(initialState(), frame(1, [hero(1, 2, 0, 0, { position: null })]), P).decision).toMatchObject({ action: 'suspend', why: 'no-heroes' });
  });

  it('obeys manual take, release and lock', () => {
    const scene = (t: number) => frame(t, t < 2 ? quiet(t) : [...quiet(t), ...hotFight(100)]);
    const manual = run(scene, 0, 6, { commands: { 1: [{ kind: 'take', target: 2 }] } });
    expect(manual.switches.map((d) => [d.why, d.shot!.target])).toEqual([['initial', 1], ['manual', 2]]);
    expect(manual.decisions.at(-1)).toMatchObject({ mode: 'manual', why: 'manual' });
    const released = run(scene, 6.1, 9, { state: manual.state, commands: { 61: [{ kind: 'release' }] } });
    expect(released.switches[0]).toMatchObject({ why: 'emergency' });

    const locked = run(scene, 0, 10, { commands: { 1: [{ kind: 'lock' }] } });
    expect(locked.switches.map((d) => d.why)).toEqual(['initial']);
    expect(locked.decisions.at(-1)).toMatchObject({ why: 'locked' });
  });

  it('is deterministic and never mutates the previous state', () => {
    const scene = (t: number) => frame(t, t < 2 ? quiet(t) : [...quiet(t), ...hotFight(400)]);
    const a = run(scene, 0, 20); const b = run(scene, 0, 20);
    expect(a.decisions).toEqual(b.decisions);
    const prev = a.state; const snapshot = structuredClone(prev);
    step(prev, scene(20.1), P);
    expect(prev).toEqual(snapshot);
  });
});

describe('observer profiles and camera', () => {
  it('validates profile overrides', () => {
    const p = resolveProfile({ name: 'lan', untuned: false, engage: { engageRadius: 900 }, score: { objectiveWeights: { new_type: 0.3 } } });
    expect(p).toMatchObject({ name: 'lan', untuned: false, engage: { engageRadius: 900, threatRadius: 3000 } });
    expect(p.score.objectiveWeights.new_type).toBe(0.3);
    expect(DEFAULT_PROFILE.engage.engageRadius).toBe(1200);
    expect(() => resolveProfile({ engage: { engageRaduis: 900 } })).toThrow(/unknown setting engage.engageRaduis/);
    expect(() => resolveProfile({ switching: { minHoldSec: 'five' } })).toThrow(/must be a number/);
    expect(() => resolveProfile({ engage: { engageRadius: 0 } })).toThrow(/greater than 0/);
    expect(() => resolveProfile({ engage: { threatRadius: 500 } })).toThrow(/threatRadius/);
    expect(() => resolveProfile({ engage: { fireRadius: 500 } })).toThrow(/fireRadius/);
  });

  it('plans spec_player <slot> for switches only, and shadow mode sends nothing', async () => {
    const r = run((t) => frame(t, t < 2 ? quiet(t) : [...quiet(t), ...hotFight(100)]), 0, 3);
    const slotOf = (c: number) => (c === 3 ? 11 : c === 1 ? 4 : null);
    const cam = new NullController(slotOf);
    for (const d of r.decisions) await cam.apply(d);
    expect(cam.sendsCommands).toBe(false);
    expect(cam.log).toEqual([{ time: 0, commands: ['spec_player 4'] }, { time: 2, commands: ['spec_player 11'] }]);
    expect(plannedCommands(r.decisions[1]!, slotOf)).toEqual([]);
  });
});

describe('observer shadow replay (synthetic recording)', () => {
  // SYNTHETIC RECORDING (test/fixtures/observerSynthetic.ts): heroes 1 and 3 fight, 1 dies at 9.4 s, the kill event arrives at 9.7 s.
  const iter = iterLines;

  it('replays a recording into decisions, kill coverage and a readable report', async () => {
    const r = await replayRecording(iter(syntheticRecording()));
    expect(r.frames).toBeGreaterThan(100);
    expect(r.roster.map((x) => [x.slot, x.name])).toEqual([[1, 'Ana'], [2, 'Bo'], [7, 'Cy'], [8, 'Di']]);
    expect(r.kills).toHaveLength(1);
    expect(r.kills[0]).toMatchObject({ kill: { victim: 1, attacker: 3 }, onTarget: true, inShot: true });
    expect(r.kills[0]!.leadSec).toBeGreaterThan(0);
    const switches = r.log.filter((d) => d.action === 'switch');
    // On the victim when it died: hold on the death, then follow the killer.
    const follow = switches.at(-1)!;
    expect(follow).toMatchObject({ why: 'kill-followup', shot: { target: 3 } });
    expect(follow.time).toBeCloseTo(9.4 + P.switching.deathHoldSec, 0);
    expect(r.log.some((d) => d.why === 'target-dead')).toBe(false);
    expect(r.metrics).toMatchObject({ kills: 1, onTarget: 1, coverageOnTarget: 1, suspendedSec: 0 });
    expect(r.metrics!.switches).toBe(switches.length);

    const text = formatReplay(r, 'synthetic.ndjson.gz');
    expect(text).toContain('SHADOW REPLAY');
    expect(text).toContain('UNTUNED PLACEHOLDERS');
    expect(text).toContain('No camera commands were sent');
    expect(text).toMatch(/Kill coverage: victim or killer on camera 1\/1 \(100%\)/);
    expect(text).toMatch(/would send: spec_player \d/);

    const again = await replayRecording(iter(syntheticRecording()));
    expect(again.log).toEqual(r.log);
  });

  it('stays suspended and says so when the recording has no hero positions', async () => {
    const r = await replayRecording(iter(syntheticRecording({ positions: false })));
    expect(r.log[0]).toMatchObject({ action: 'suspend', why: 'no-heroes' });
    expect(r.metrics!.switches).toBe(0);
    // The kill still resolves (the controllers name their pawns) but nothing was on camera, so it isn't covered.
    expect(r.kills).toEqual([expect.objectContaining({ onTarget: false, inShot: false, leadSec: null })]);
    expect(r.metrics!.coverageInShot).toBe(0);
    expect(formatReplay(r, 'x')).toContain('No hero positions in this recording');
  });

  it('computes metrics from segments and kill checks', () => {
    const k = { time: 10, tick: 640, victim: 1, attacker: 2, assisters: [], firstBlood: false };
    const m = computeMetrics({
      start: 0, end: 120,
      segments: [{ from: 0, to: 10, target: 1, why: 'initial', suspended: false }, { from: 10, to: 20, target: null, why: 'telemetry-stale', suspended: true }, { from: 20, to: 120, target: 2, why: 'better-shot', suspended: false }],
      kills: [{ kill: k, onTarget: true, inShot: true, leadSec: 4 }, { kill: k, onTarget: false, inShot: true, leadSec: 8 }, { kill: k, onTarget: false, inShot: false, leadSec: null }],
      modeSec: { engaged: 100, degraded: 10 }, switchWhy: { initial: 1, 'better-shot': 1 },
    });
    expect(m).toMatchObject({ durationSec: 120, kills: 3, onTarget: 1, inShot: 2, switches: 2, switchesPerMin: 1, suspendedSec: 10 });
    expect(m.coverageInShot).toBeCloseTo(2 / 3, 9);
    expect(m.holdSec).toEqual({ median: 55, p10: 19, p90: 91 });
    expect(m.anticipationSec!.median).toBe(6);
  });
});

describe('observer stream start fix (synthetic streams)', () => {
  // The shape live-events sent in November 2026: a stream's first ticks carry raw tick / 64, then the real clock.
  const feed = (fix: StreamStartFix, events: Array<[number, number]>) =>
    events.flatMap(([tick, gameTime]) => fix.push('e', { tick, game_time: gameTime }).map(([, d]) => [d.tick, d.game_time]));
  // The bare payload at tick 0 that opens each stream is passed on without its tick and time.
  const MARK = [undefined, undefined];

  it('times the raw first ticks back from the real clock', () => {
    const fix = new StreamStartFix();
    expect(feed(fix, [[0, 0], [64000, 1000], [64000, 1000], [64001, 1000], [64002, 900], [64003, 900 + 1 / 64]])).toEqual([
      MARK, [64000, 900 - 2 / 64], [64000, 900 - 2 / 64], [64001, 900 - 1 / 64], [64002, 900], [64003, 900 + 1 / 64],
    ]);
  });

  it('fixes each stream again after a reconnect (tick 0)', () => {
    const fix = new StreamStartFix();
    expect(feed(fix, [[0, 0], [6400, 100], [6401, 50], [6402, 50 + 1 / 64], [0, 0], [12800, 200], [12801, 150]])).toEqual([
      MARK, [6400, 50 - 1 / 64], [6401, 50], [6402, 50 + 1 / 64], MARK, [12800, 150 - 1 / 64], [12801, 150],
    ]);
  });

  it('passes a consistent stream unchanged, and a real first clock at once', () => {
    const consistent: Array<[number, number]> = [[0, 0], [640, 10], [641, 641 / 64], [642, 642 / 64], [0, 0], [700, 700 / 64], [701, 701 / 64]];
    expect(feed(new StreamStartFix(), consistent)).toEqual(consistent.map(([t, g]) => (t === 0 ? MARK : [t, g])));
    const fix = new StreamStartFix();
    expect(fix.push('e', { tick: 6400, game_time: 37 })).toHaveLength(1);
    expect(fix.flush()).toEqual([]);
  });

  it('keeps the time of a tick-0 payload that carries game data, and the marker\'s other fields', () => {
    const fix = new StreamStartFix();
    const create = { tick: 0, game_time: 0, entity_index: 1, team: 2 };
    expect(fix.push('player_controller_entity_create', create)).toEqual([['player_controller_entity_create', create, undefined]]);
    expect(fix.push('tick_end', { event_type: 'tick_end', tick: 0, game_time: 0 }, 5)).toEqual([['tick_end', { event_type: 'tick_end' }, 5]]);
  });

  it('times a replay of a stream joined mid-match from its first real game time, not 0:00', async () => {
    // The synthetic match moved to 28:54 (with 60 s before its start, so its clock isn't raw ticks), opened like a real stream.
    const at = 1734; const ticks = (at + 60) * 64;
    const moved = syntheticRecording().map((l) => (l.e.startsWith('_') ? l
      : { ...l, d: { ...(l.d as Record<string, unknown>), tick: ((l.d as { tick: number }).tick) + ticks, game_time: ((l.d as { game_time: number }).game_time) + at } }));
    const lines = [moved[0]!, { t: 900, e: 'tick_end', d: { event_type: 'tick_end', tick: 0, game_time: 0 } }, ...moved.slice(1)];
    const r = await replayRecording(iterLines(lines));
    expect(r.start).toBeCloseTo(at, 5);
    expect(r.log[0]).toMatchObject({ action: 'switch', why: 'initial' });
    expect(r.metrics).toMatchObject({ suspendedSec: 0, kills: 1 });
    expect(r.metrics!.durationSec).toBeCloseTo(15, 5);
  });
});

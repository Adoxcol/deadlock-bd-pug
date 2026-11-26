import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { observerDenial } from '../src/auth/rbac.js';
import { moderatorLiveDenied, observerDenied, type ObserverAccessLookup } from '../src/observer/access.js';
import { LiveManager, type LiveListener } from '../src/live/ingestor.js';
import type { RecordedLine } from '../src/live/recording.js';
import { DEFAULT_PROFILE, loadProfile } from '../src/observer/profiles.js';
import { replayRecording } from '../src/observer/replay.js';
import { ObserverError, ObserverService, observerTopic, type ObserverServiceOptions, type ObserverView } from '../src/observer/service.js';
import { Hub } from '../src/realtime/hub.js';
import { iterLines, syntheticRecording } from './fixtures/observerSynthetic.js';

// All match data here is SYNTHETIC (test/fixtures/observerSynthetic.ts).

function setup(opts: Partial<ObserverServiceOptions> = {}) {
  let now = 1_000;
  const hub = new Hub();
  const svc = new ObserverService(hub, { profile: DEFAULT_PROFILE, timers: false, now: () => now, ...opts });
  const live = new LiveManager(hub, undefined, 0, () => {}, { listener: svc });
  const messages: Array<{ type: string; topic: string; payload: ObserverView }> = [];
  const sub = { id: 'staff-1', send: (d: string) => { messages.push(JSON.parse(d)); } };
  return { hub, svc, live, messages, sub, setNow: (t: number) => { now = t; } };
}
const events = (lines: RecordedLine[]) => lines.filter((l) => !l.e.startsWith('_'));
const switches = (v: ObserverView) => [...v.log].reverse().filter((x) => x.action === 'switch').map((x) => [x.time, x.target?.controller, x.why]);

describe('observer service (live shadow mode)', () => {
  it('runs the director on events from LiveManager and decides exactly what a replay of the same events decides', async () => {
    const { hub, svc, live, messages, sub } = setup();
    hub.subscribe(observerTopic('m1'), sub);
    live.startSimulated('m1');
    for (const l of events(syntheticRecording())) live.ingest('m1', l.e, l.d as Record<string, unknown>);

    const v = svc.view('m1')!;
    // The end event finished the match through LiveManager's own stop.
    expect(v).toMatchObject({ status: 'ended', completed: true, simulated: true, shadow: true, sendsCommands: false, camera: 'shadow' });
    expect(v.profile).toEqual({ name: 'default', untuned: true });
    expect(v.metrics).toMatchObject({ kills: 1, onTarget: 1, coverageOnTarget: 1 });
    expect(v.roster.map((r) => [r.slot, r.name, r.team])).toEqual([[1, 'Ana', 2], [2, 'Bo', 2], [7, 'Cy', 3], [8, 'Di', 3]]);

    const replay = await replayRecording(iterLines(syntheticRecording()));
    const replayed = replay.log.filter((d) => d.action === 'switch').map((d) => [d.time, d.shot!.target, d.why]);
    expect(switches(v)).toEqual(replayed);
    expect(switches(v).at(-1)).toEqual([expect.any(Number), 3, 'kill-followup']);
    const follow = v.log.find((x) => x.why === 'kill-followup')!;
    expect(follow).toMatchObject({ wouldSend: ['spec_player 7'], explanation: 'not in a fight', target: { controller: 3, name: 'Cy', hero: expect.any(String) } });
    expect(v.log.some((x) => x.explanation?.includes('fight #'))).toBe(true);

    // Broadcast to the staff topic, without hero positions.
    expect(messages.length).toBeGreaterThan(2);
    expect(messages.every((m) => m.type === 'observer.state' && m.topic === 'observer:m1')).toBe(true);
    expect(JSON.stringify(messages)).not.toMatch(/"position"/);
    expect(messages.at(-1)!.payload.status).toBe('ended');
  });

  it('publishes nothing to a topic nobody watches, and throttles holds while publishing changes at once', () => {
    const { hub, svc, live, messages, sub } = setup({ publishIntervalMs: 60_000 });
    live.startSimulated('quiet');
    for (const l of events(syntheticRecording()).slice(0, 200)) live.ingest('quiet', l.e, l.d as Record<string, unknown>);
    expect(messages).toHaveLength(0);
    expect(svc.view('quiet')!.status).toBe('running');

    hub.subscribe(observerTopic('loud'), sub);
    live.startSimulated('loud');
    const lines = events(syntheticRecording());
    for (const l of lines) live.ingest('loud', l.e, l.d as Record<string, unknown>);
    const v = svc.view('loud')!;
    // Start, every logged decision (switch, reframe, suspend), and the end; no hold went out on the throttle.
    expect(messages.length).toBeLessThanOrEqual(v.logTotal + 3);
    expect(messages.length).toBeGreaterThanOrEqual(v.logTotal);
  });

  it('suspends on the wall clock when telemetry stops, once, and resumes when events come back', () => {
    const { svc, setNow } = setup();
    svc.start('m2', { simulated: false });
    const lines = events(syntheticRecording());
    const cut = lines.findIndex((l) => (l.d as { game_time: number }).game_time >= 5);
    for (const l of lines.slice(0, cut)) svc.event('m2', l.e, l.d as Record<string, unknown>, l.t);
    const lastT = lines[cut - 1]!.t;

    setNow(lastT + 5_000); svc.tick();
    expect(svc.view('m2')!.director!.action).not.toBe('suspend');
    setNow(lastT + DEFAULT_PROFILE.world.staleSec * 1000 + 1_000); svc.tick();
    const stale = svc.view('m2')!;
    expect(stale.director).toMatchObject({ action: 'suspend', why: 'telemetry-stale', mode: 'degraded', shot: null });
    expect(stale.telemetry.stale).toBe(true);
    svc.tick(); svc.tick();
    expect(svc.view('m2')!.logTotal).toBe(stale.logTotal);

    const back = lastT + 20_000;
    for (const l of lines.slice(cut)) svc.event('m2', l.e, l.d as Record<string, unknown>, back + (l.t - lastT));
    const v = svc.view('m2')!;
    expect(v.director!.action).not.toBe('suspend');
    expect(v.log.some((x) => x.why === 'telemetry-stale')).toBe(true);
    expect(v.metrics!.suspendedSec).toBeGreaterThan(0);
  });

  it('applies operator commands at once and checks them', () => {
    const { svc, live } = setup();
    expect(() => svc.command('nope', { kind: 'lock' })).toThrow(ObserverError);
    live.startSimulated('m3');
    // Before any timed event: nobody to take; a lock waits for the first step.
    expect(() => svc.command('m3', { kind: 'take', target: 2 })).toThrow(expect.objectContaining({ statusCode: 400 }));
    expect(svc.command('m3', { kind: 'lock' }).pendingCommands).toBe(1);
    for (const l of events(syntheticRecording()).slice(0, 120)) live.ingest('m3', l.e, l.d as Record<string, unknown>);
    expect(svc.view('m3')).toMatchObject({ pendingCommands: 0, director: { locked: true } });
    svc.command('m3', { kind: 'unlock' });

    expect(() => svc.command('m3', { kind: 'take', target: 99 })).toThrow(expect.objectContaining({ statusCode: 400 }));
    const onAir = svc.view('m3')!.director!.shot!.target.controller;
    const other = [4, 3].find((c) => c !== onAir)!;
    const taken = svc.command('m3', { kind: 'take', target: other });
    expect(taken.director).toMatchObject({ manual: other, why: 'manual', mode: 'manual', shot: { target: { controller: other, slot: other === 4 ? 8 : 7 } } });
    expect(taken.log[0]).toMatchObject({ action: 'switch', why: 'manual', wouldSend: [`spec_player ${other === 4 ? 8 : 7}`] });
    expect(svc.command('m3', { kind: 'release' }).director!.manual).toBeNull();

    live.stop('m3');
    expect(() => svc.command('m3', { kind: 'lock' })).toThrow(expect.objectContaining({ statusCode: 409 }));
  });

  it('keeps a finished match viewable for a while, and a new start begins a fresh run', () => {
    const { svc, live, setNow } = setup({ keepFinishedMs: 60_000 });
    live.startSimulated('m4');
    for (const l of events(syntheticRecording()).slice(0, 50)) live.ingest('m4', l.e, l.d as Record<string, unknown>);
    live.stop('m4');
    expect(svc.view('m4')).toMatchObject({ status: 'ended', completed: false });
    live.stop('m4'); // stopping twice is harmless
    setNow(30_000); svc.tick();
    expect(svc.view('m4')).not.toBeNull();
    svc.start('m4', { simulated: false });
    expect(svc.view('m4')).toMatchObject({ status: 'waiting', simulated: false, telemetry: { events: 0 } });
    live.stop('m4');
    setNow(200_000); svc.tick();
    expect(svc.view('m4')).toBeNull();
  });

  it('stays suspended, and says why, on a stream without hero positions', () => {
    const { svc, live } = setup();
    live.startSimulated('m5');
    for (const l of events(syntheticRecording({ positions: false }))) live.ingest('m5', l.e, l.d as Record<string, unknown>);
    const v = svc.view('m5')!;
    expect(v.director).toMatchObject({ action: 'suspend', why: 'no-heroes' });
    expect(v.telemetry.heroesWithPosition).toBe(0);
    expect(v.metrics!.switches).toBe(0);
  });
});

describe('LiveManager listener', () => {
  it('never lets a failing listener break live tracking', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const bad: LiveListener = { start() { throw new Error('start'); }, event() { throw new Error('event'); }, stop() { throw new Error('stop'); } };
    const live = new LiveManager(new Hub(), undefined, 0, () => {}, { listener: bad });
    live.startSimulated('m');
    live.ingest('m', 'player_controller_entity_create', { tick: 1, entity_index: 1, steam_name: 'A', team: 2, hero_id: 15 });
    live.stop('m');
    expect(live.get('m', true)!.state!.players[1]!.name).toBe('A');
    expect(warn).toHaveBeenCalledTimes(3);
    warn.mockRestore();
  });

  it('tells the listener about simulated matches and passes events before normalisation', () => {
    const seen: string[] = [];
    const spy: LiveListener = { start: (id, i) => seen.push(`start ${id} ${i.simulated}`), event: (id, n) => seen.push(`${id} ${n}`), stop: (id, i) => seen.push(`stop ${id} ${i.completed}`) };
    const live = new LiveManager(new Hub(), undefined, 0, () => {}, { listener: spy });
    live.ingest('unknown', 'tick_end', { tick: 1 }); // not tracked: ignored
    live.startSimulated('s');
    live.ingest('s', 'tick_end', { tick: 1 }); // no scoreboard change, still passed on
    live.ingest('s', 'not json', '{');
    live.ingest('s', 'end', { tick: 2 });
    expect(seen).toEqual(['start s true', 's tick_end', 's end', 'stop s true']);
  });
});

describe('observer access (staff only, never a player in the match)', () => {
  const roster = { userIds: ['p1', 'p2'], liveSteamIds: ['76561198000000001', '40000001'] };
  it('needs a login and at least the moderator role', () => {
    expect(observerDenial(null, roster, [])).toBe('login');
    for (const role of ['SPECTATOR', 'PLAYER', 'CAPTAIN']) expect(observerDenial({ id: 'x', role }, roster, [])).toBe('role');
    for (const role of ['MODERATOR', 'ADMIN', 'OWNER']) expect(observerDenial({ id: 'x', role }, roster, [])).toBeNull();
  });
  it('denies staff on either roster, or whose linked Steam account is in the telemetry', () => {
    expect(observerDenial({ id: 'p2', role: 'OWNER' }, roster, [])).toBe('roster');
    expect(observerDenial({ id: 'sub', role: 'ADMIN' }, roster, ['76561198000000001', '39999999'])).toBe('roster');
    expect(observerDenial({ id: 'sub', role: 'MODERATOR' }, roster, ['76561198000000099', '40000001'])).toBe('roster');
    expect(observerDenial({ id: 'caster', role: 'MODERATOR' }, roster, ['76561198000000099', '40000099'])).toBeNull();
  });
});

describe('observer access check (roster lookup)', () => {
  // A PUG match and a draft match; 'sub' plays without a roster row but with a linked Steam account seen in telemetry.
  const users: Record<string, string> = { fan: 'PLAYER', mod: 'MODERATOR', modInPug: 'MODERATOR', capt: 'ADMIN', sub: 'OWNER', member: 'MODERATOR' };
  const lookup: ObserverAccessLookup = {
    user: async (id) => (users[id] ? { id, role: users[id]! } : null),
    match: async (id) => (id === 'pug' ? { pugId: 'pug1', draftId: null, participantUserIds: [] } : id === 'draft' ? { pugId: null, draftId: 'd1', participantUserIds: ['p9'] } : null),
    pugUserIds: async () => ['modInPug', 'p2'],
    draftUserIds: async () => ['capt', 'member'],
    steamIds: async (id) => (id === 'sub' ? ['76561198000000003', '40000003'] : id === 'mod' ? ['76561198000000050', '40000050'] : []),
    liveSteamIds: (id) => (id === 'pug' ? ['76561198000000003'] : []),
  };
  it('answers 401, 403, 404 and roster denials, and lets other staff in', async () => {
    expect(await observerDenied(lookup, null, 'pug')).toMatchObject({ status: 401 });
    expect(await observerDenied(lookup, 'gone', 'pug')).toMatchObject({ status: 401 });
    expect(await observerDenied(lookup, 'fan', 'pug')).toMatchObject({ status: 403, error: expect.stringMatching(/staff only/) });
    expect(await observerDenied(lookup, 'mod', 'nope')).toMatchObject({ status: 404 });
    expect(await observerDenied(lookup, 'modInPug', 'pug')).toMatchObject({ status: 403, error: expect.stringMatching(/playing in this match/) });
    expect(await observerDenied(lookup, 'sub', 'pug')).toMatchObject({ status: 403, error: expect.stringMatching(/playing/) });
    expect(await observerDenied(lookup, 'capt', 'draft')).toMatchObject({ status: 403 });
    expect(await observerDenied(lookup, 'member', 'draft')).toMatchObject({ status: 403 });
    expect(await observerDenied(lookup, 'mod', 'pug')).toBeNull();
    expect(await observerDenied(lookup, 'modInPug', 'draft')).toBeNull();
    expect(await observerDenied(lookup, 'sub', 'draft')).toBeNull();
  });
  it('applies the same rule to the moderator live view, explaining why a playing moderator gets the public view', async () => {
    const playing = /playing in this match, so you see the public view/;
    expect(await moderatorLiveDenied(lookup, 'modInPug', 'pug')).toMatch(playing);
    expect(await moderatorLiveDenied(lookup, 'sub', 'pug')).toMatch(playing); // Steam backstop
    expect(await moderatorLiveDenied(lookup, 'capt', 'draft')).toMatch(playing);
    expect(await moderatorLiveDenied(lookup, 'fan', 'pug')).toBe('Moderators only');
    expect(await moderatorLiveDenied(lookup, null, 'pug')).toBe('Moderators only');
    expect(await moderatorLiveDenied(lookup, 'mod', 'nope')).toBe('Match not found');
    expect(await moderatorLiveDenied(lookup, 'mod', 'pug')).toBeNull();
    expect(await moderatorLiveDenied(lookup, 'modInPug', 'draft')).toBeNull();
    // The role is read afresh: a moderator demoted mid-match loses the view at the next check.
    users.mod = 'PLAYER';
    try { expect(await moderatorLiveDenied(lookup, 'mod', 'pug')).toBe('Moderators only'); } finally { users.mod = 'MODERATOR'; }
  });
});

describe('observer profile file', () => {
  it('loads overrides and names the file on errors', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dbd-profile-'));
    const ok = join(dir, 'ok.json'); writeFileSync(ok, JSON.stringify({ name: 'lan', switching: { minHoldSec: 6 } }));
    expect(loadProfile(ok)).toMatchObject({ name: 'lan', untuned: true, switching: { minHoldSec: 6, hysteresis: DEFAULT_PROFILE.switching.hysteresis } });
    const bad = join(dir, 'bad.json'); writeFileSync(bad, '{ nope');
    expect(() => loadProfile(bad)).toThrow(/bad\.json/);
    const typo = join(dir, 'typo.json'); writeFileSync(typo, JSON.stringify({ switching: { minHold: 6 } }));
    expect(() => loadProfile(typo)).toThrow(/unknown setting switching\.minHold/);
  });
});

import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SpectatorAgent, type AgentLink } from '../src/observer/agent.js';
import { ClientTracker, consoleTrouble, LogTail, parseGameLogLine, situation } from '../src/observer/gamelog.js';
import { DEFAULT_PROFILE } from '../src/observer/profiles.js';
import { PlayerGuard, runSpectate, type SpectateOptions, type SpectateResult } from '../src/observer/spectate.js';
import { ensureConsole, followClient, GameWatch, runStart, type ConsoleProbe, type StartDeps } from '../src/observer/start.js';
import { findDeadlock, pcAccounts, sameAccount, steamLibraries, type SteamReader } from '../src/observer/steam.js';
import { PlaybackClock } from '../src/observer/sync.js';
import { syntheticRecording } from './fixtures/observerSynthetic.js';

// SYNTHETIC TEST DATA only. The game-log lines below are made up, in the format of a real Deadlock console log (a played
// match); names, IDs and match numbers are invented. Steam's files and the game are faked; nothing real is read or started.

let clockSec = 0;
const stamp = () => { clockSec++; const s = clockSec % 60; const m = Math.floor(clockSec / 60) % 60; return `11/26 07:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`; };
const L = {
  launch: (args = '-steam -console -condebug -novid') => [`${stamp()} [CommandLine] command line arguments:`, `${stamp()} [CommandLine] ${args}`],
  hideout: () => [`${stamp()} Loading map "dl_hideout"`, `${stamp()} [Client] Map: "dl_hideout"`],
  ticket: (id: string) => [`${stamp()} [SteamNetSockets] Received Steam datagram ticket for server steamid:90000000000000001 vport -1. match_id=${id}`],
  formed: () => [`${stamp()} [Citadel Play Controller] CCitadel_PlayController::OnMatchFormed`],
  matchMap: () => [`${stamp()} [Client] Disconnecting from server: NETWORK_DISCONNECT_LOOPDEACTIVATE`, `${stamp()} [Client] Map: "start"`],
  leave: () => [`${stamp()} [Client] Disconnecting from server: NETWORK_DISCONNECT_DISCONNECT_BY_USER`, `${stamp()} [Client] Map: "<empty>"`, `${stamp()} [Client] Map: "dl_hideout"`],
  netconFail: (port: number) => [`${stamp()} Unable to open netconsole on port ${port}`],
  shutdown: () => [`${stamp()} Source2Shutdown`],
};
const feed = (t: ClientTracker, ...groups: string[][]) => { for (const g of groups) for (const l of g) t.line(l); return t.state; };

const dirs: string[] = [];
const tempDir = () => { const d = mkdtempSync(join(tmpdir(), 'observer-follow-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const write = (path: string, ...groups: string[][]) => writeFileSync(path, `\uFEFF${groups.flat().join('\n')}\n`);
const append = (path: string, ...groups: string[][]) => appendFileSync(path, `${groups.flat().join('\n')}\n`);

describe('game log: lines and the client state', () => {
  it('reads the lines it needs and ignores the rest', () => {
    expect(parseGameLogLine('\uFEFF11/26 07:43:25 [CommandLine] -steam -netconport 2121 -condebug')).toEqual({ kind: 'launch', args: '-steam -netconport 2121 -condebug' });
    expect(parseGameLogLine('11/26 07:43:25 [CommandLine] command line arguments:')).toBeNull();
    expect(parseGameLogLine(L.ticket('41234567')[0]!)).toEqual({ kind: 'ticket', matchId: '41234567' });
    expect(parseGameLogLine('11/26 07:54:06 [Client] Map: "start"\r')).toEqual({ kind: 'map', map: 'start' });
    expect(parseGameLogLine(L.netconFail(2121)[0]!)).toEqual({ kind: 'netcon', line: 'Unable to open netconsole on port 2121' });
    expect(parseGameLogLine('11/26 07:54:04 [NetSteamConn] CloseSteamNetConnection handle #1 (userdata 0)')).toBeNull();
    expect(parseGameLogLine('11/26 08:38:31 Source2Shutdown')).toEqual({ kind: 'shutdown' });
  });

  it('tells a match joined through a lobby or matchmaking from one loaded otherwise, and follows it out again', () => {
    // OnMatchFormed comes for a lobby's players and its spectators alike (both seen in real logs), so it can't say "playing".
    const t = new ClientTracker();
    expect(situation(feed(t, L.launch(), L.hideout()), true)).toEqual({ kind: 'menu' });
    expect(situation(feed(t, L.ticket('111'), L.formed()), true)).toEqual({ kind: 'joining', matchId: '111' });
    expect(situation(feed(t, L.matchMap()), true)).toEqual({ kind: 'formed', matchId: '111' });
    expect(situation(feed(t, L.leave()), true)).toEqual({ kind: 'menu' });
    expect(situation(feed(t, L.ticket('222')), true)).toEqual({ kind: 'joining', matchId: '222' });
    expect(situation(feed(t, L.matchMap()), true)).toEqual({ kind: 'watching', matchId: '222' });
    // OnMatchFormed before the ticket counts too.
    expect(situation(feed(t, L.leave(), L.formed(), L.ticket('333'), L.matchMap()), true)).toEqual({ kind: 'formed', matchId: '333' });
    // OnMatchFormed with no ticket line at all (seen in a real log): no match ID.
    expect(situation(feed(t, L.leave(), L.formed(), L.matchMap()), true)).toEqual({ kind: 'formed', matchId: null });
  });

  it('knows when the game is closed, or runs without writing its log', () => {
    const t = new ClientTracker();
    feed(t, L.launch(), L.hideout(), L.ticket('222'), L.matchMap());
    expect(situation(t.state, false)).toEqual({ kind: 'closed' });
    feed(t, L.shutdown());
    expect(situation(t.state, true)).toEqual({ kind: 'unlogged' });
    expect(situation(t.state, null)).toEqual({ kind: 'closed' });
    expect(situation(t.state, null, "can't read it (EBUSY)")).toEqual({ kind: 'no-log', why: "can't read it (EBUSY)" });
  });

  it("explains a console that didn't open from the session started after the request", () => {
    const t = new ClientTracker();
    feed(t, L.launch());
    expect(consoleTrouble(t.state, 1, 2121)).toBeNull(); // no new session yet
    feed(t, L.launch('-steam -console -condebug'));
    expect(consoleTrouble(t.state, 1, 2121)).toMatch(/started without "-netconport 2121"/);
    feed(t, L.launch('-steam -netconport 2121 -condebug'));
    expect(consoleTrouble(t.state, 1, 2121)).toBeNull();
    feed(t, L.netconFail(2121));
    expect(consoleTrouble(t.state, 1, 2121)).toBe('Deadlock says: "Unable to open netconsole on port 2121"');
  });
});

describe('game log: following the file', () => {
  it('reads what was added, keeps a partial line for later, and starts over when the game starts the file afresh', async () => {
    const path = join(tempDir(), 'console.log');
    const lines: string[] = [];
    const tail = new LogTail(path, (l) => lines.push(l));
    expect(await tail.poll()).toBe(0);
    expect(tail.problem).toBe('no log file yet');
    writeFileSync(path, '\uFEFF11/26 07:00:01 first\r\n11/26 07:00:02 sec');
    await tail.poll();
    appendFileSync(path, 'ond\n11/26 07:00:03 third\n');
    await tail.poll();
    expect(lines).toEqual(['\uFEFF11/26 07:00:01 first', '11/26 07:00:02 second', '11/26 07:00:03 third']);
    // A new session rewrites the file; even when it's already longer than what was read, the new beginning gives it away.
    writeFileSync(path, `\uFEFF11/26 09:00:01 new session ${'x'.repeat(200)}\n`);
    await tail.poll();
    expect(lines.at(-1)).toMatch(/^\uFEFF11\/26 09:00:01 new session/);
    expect(lines).toHaveLength(4);
  });
});

describe('steam: where Deadlock is and who uses this PC', () => {
  const fakeSteam = (files: Record<string, string>, dirsThatExist: string[]): SteamReader => ({
    exec: (cmd) => (cmd === 'reg' ? { code: 0, stdout: '\r\nHKEY_CURRENT_USER\\Software\\Valve\\Steam\r\n    SteamPath    REG_SZ    c:/steam\r\n' } : { code: 1, stdout: '' }),
    readText: (p) => files[p.replace(/\\/g, '/')] ?? null,
    exists: (p) => dirsThatExist.includes(p.replace(/\\/g, '/')),
    platform: 'win32',
  });

  it('finds Deadlock in any Steam library and reads the accounts that use this PC', () => {
    const r = fakeSteam({
      'c:/steam/steamapps/libraryfolders.vdf': '"libraryfolders"\n{\n\t"0"\n\t{\n\t\t"path"\t\t"C:\\\\Program Files (x86)\\\\Steam"\n\t}\n\t"1"\n\t{\n\t\t"path"\t\t"G:\\\\Games\\\\SteamLibrary"\n\t}\n}\n',
      'c:/steam/config/loginusers.vdf': '"users"\n{\n\t"76561198000000042"\n\t{\n\t\t"AccountName"\t\t"someone"\n\t\t"PersonaName"\t\t"Observer \\"One\\""\n\t}\n\t"76561198000000043"\n\t{\n\t\t"PersonaName"\t\t"Second"\n\t}\n}\n',
    }, ['G:/Games/SteamLibrary/steamapps/common/Deadlock/game/citadel']);
    expect(steamLibraries('c:/steam', r)).toEqual(['c:/steam', 'C:\\Program Files (x86)\\Steam', 'G:\\Games\\SteamLibrary']);
    expect(findDeadlock(r)?.replace(/\\/g, '/')).toBe('G:/Games/SteamLibrary/steamapps/common/Deadlock');
    expect(pcAccounts(r)).toEqual({ ids: ['76561198000000042', '76561198000000043'], names: ['Observer "One"', 'Second'] });
    expect(findDeadlock(fakeSteam({}, []))).toBeNull();
  });

  it('matches a telemetry steam_id in every form it may take, and nothing else', () => {
    const id = '76561198000000042';
    expect(sameAccount('76561198000000042', id)).toBe(true);
    expect(sameAccount(39734314, id)).toBe(true); // 32-bit account ID
    expect(sameAccount('39734314', id)).toBe(true);
    expect(sameAccount(76561198000000042, id)).toBe(true); // a JSON number has lost the last digits
    expect(sameAccount(39734315, id)).toBe(false);
    expect(sameAccount('76561198000000043', id)).toBe(false);
    expect(sameAccount(76561198000001042, id)).toBe(false);
    expect(sameAccount(null, id)).toBe(false);
  });
});

describe('spectate: never for a match this PC plays in', () => {
  const run = (pc: { ids: string[]; names: string[] }, extra: Array<{ e: string; d: Record<string, unknown> }> = []) => {
    const g = new PlayerGuard(pc);
    const verdicts: string[] = [];
    const lines = [...syntheticRecording().filter((l) => !l.e.startsWith('_')).map((l) => ({ e: l.e, d: l.d as Record<string, unknown> })), ...extra];
    for (const l of lines) {
      const v = g.event(l.e, l.d);
      if (v) verdicts.push(v.verdict === 'refuse' ? `refuse ${v.who}${v.why === 'unknown team' ? ' (no team)' : ''}` : v.verdict === 'spectator' ? `spectator ${v.who} on ${v.team}` : `pass at ${l.d.game_time}`);
    }
    return verdicts;
  };
  const tickAt = (tick: number) => ({ e: 'player_pawn_entity_update', d: { tick, game_time: tick / 64, entity_index: 1 } });

  it('passes once two game seconds went by without this PC in the roster', () => {
    expect(run({ ids: ['76561198000000099'], names: ['Nobody'] })).toEqual(['pass at 2']);
  });

  it('refuses at once when this PC is a player, by steam_id, and by name only when there is no steam_id', () => {
    expect(run({ ids: ['76561198000000003'], names: [] })).toEqual(['refuse Cy']);
    expect(run({ ids: [], names: ['Cy'] })).toEqual(['pass at 2']); // the roster has steam_ids, so a name alone doesn't decide
    const late = { e: 'player_controller_entity_create', d: { tick: 900, game_time: 14, entity_index: 9, steam_name: 'Late', team: 3 } };
    expect(run({ ids: [], names: ['Late'] }, [late])).toEqual(['pass at 2', 'refuse Late']);
  });

  it('allows this PC in a spectator slot, and refuses it when telemetry never says its team', () => {
    const spec = { e: 'player_controller_entity_create', d: { tick: 10, game_time: 10 / 64, entity_index: 20, steam_id: '76561198000000077', steam_name: 'Watcher', team: 1 } };
    expect(run({ ids: ['76561198000000077'], names: [] }, [spec, tickAt(2000)])).toEqual(['pass at 2', 'spectator Watcher on 1']);
    // Moved to a playing team later: refused then.
    const joins = { e: 'player_controller_entity_update', d: { tick: 2100, game_time: 2100 / 64, entity_index: 20, team: 2 } };
    expect(run({ ids: ['76561198000000077'], names: [] }, [spec, joins])).toEqual(['pass at 2', 'spectator Watcher on 1', 'refuse Watcher']);
    // No team at all: waits two game seconds for one, then refuses, since it may play.
    const noTeam = { e: 'player_controller_entity_create', d: { tick: 900, game_time: 900 / 64, entity_index: 21, steam_id: '76561198000000078', steam_name: 'Unsure' } };
    expect(run({ ids: ['76561198000000078'], names: [] }, [noTeam, tickAt(1000)])).toEqual(['pass at 2']);
    expect(run({ ids: ['76561198000000078'], names: [] }, [noTeam, tickAt(1000), tickAt(1030)])).toEqual(['pass at 2', 'refuse Unsure (no team)']);
  });

  it("doesn't touch the game's console until the roster check passes, and never when this PC plays", async () => {
    // A fake game console that counts connections, and a fake live-events that streams the synthetic match and stays open.
    let connections = 0;
    const server = net.createServer((sock) => { connections++; sock.on('error', () => {}); });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as AddressInfo).port;
    const sse = syntheticRecording().filter((l) => !l.e.startsWith('_') && l.e !== 'end').map((l) => `event: ${l.e}\ndata: ${JSON.stringify(l.d)}\n\n`).join('');
    const fetchImpl = (async (_url: string, init?: RequestInit) => new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode(sse)); init?.signal?.addEventListener('abort', () => c.close(), { once: true }); },
    }), { status: 200 })) as typeof fetch;
    const spectate = (ids: string[], signal?: AbortSignal) => runSpectate({
      stream: { broadcastUrl: 'https://a.steamcontent.com/tv/1', liveEventsUrl: 'http://le', apiUrl: 'https://api.test', outDir: tempDir(), syncPoll: false, maxReconnects: 0, fetchImpl },
      host: '127.0.0.1', port, allowRemote: false, profile: DEFAULT_PROFILE, targeting: { by: 'slot', offset: 0 }, leadSec: 0, anticipationSec: 1.5,
      playcast: false, tvDebug: true, signal, input: new PassThrough(), log: () => {}, thisPc: { ids, names: [] },
    });
    try {
      // Cy (team 3) uses this PC: stopped at the roster, and the console was never opened.
      expect(await spectate(['76561198000000003'])).toMatchObject({ stoppedBy: 'refused', sent: 0 });
      await new Promise((r) => setTimeout(r, 100));
      expect(connections).toBe(0);
      // Nobody in the match uses this PC: the console opens once the check passes.
      const ac = new AbortController();
      const run = spectate(['76561198000000099'], ac.signal);
      await vi.waitFor(() => expect(connections).toBe(1), { timeout: 5000 });
      ac.abort();
      expect(await run).toMatchObject({ stoppedBy: 'signal' });
    } finally { server.close(); }
  }, 10_000);

  it('a dry run puts each cut in observer_cut.cfg for the cut key, and leaves no cut behind', async () => {
    // The same synthetic match from a fake live-events that stays open; the cut file is in a temporary folder.
    const sse = syntheticRecording().filter((l) => !l.e.startsWith('_') && l.e !== 'end').map((l) => `event: ${l.e}\ndata: ${JSON.stringify(l.d)}\n\n`).join('');
    const fetchImpl = (async (_url: string, init?: RequestInit) => new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode(sse)); init?.signal?.addEventListener('abort', () => c.close(), { once: true }); },
    }), { status: 200 })) as typeof fetch;
    const cutCfg = join(tempDir(), 'observer_cut.cfg');
    const read = () => readFileSync(cutCfg, 'utf8');
    const dry = (ids: string[], o: { signal?: AbortSignal; input?: PassThrough; log?: (l: string) => void; onTargeting?: SpectateOptions['onTargeting']; picture?: SpectateOptions['picture']; leadSec?: number | null } = {}) => runSpectate({
      stream: { broadcastUrl: 'https://a.steamcontent.com/tv/1', liveEventsUrl: 'http://le', apiUrl: 'https://api.test', outDir: tempDir(), syncPoll: false, maxReconnects: 0, fetchImpl },
      host: '127.0.0.1', port: null, allowRemote: false, profile: DEFAULT_PROFILE, targeting: { by: 'topbar', offset: 0 }, leadSec: o.leadSec === undefined ? 0 : o.leadSec, anticipationSec: 1.5,
      playcast: false, picture: o.picture, tvDebug: true, signal: o.signal, input: o.input ?? new PassThrough(), log: o.log ?? (() => {}), onTargeting: o.onTargeting,
      thisPc: { ids, names: [] }, cutCfg,
    });

    // This PC plays (Cy, team 3): no cut is ever written.
    expect(await dry(['76561198000000003'])).toMatchObject({ stoppedBy: 'refused', sent: 0 });
    expect(read()).toMatch(/no cut yet/);

    const ac = new AbortController(); const input = new PassThrough(); const lines: string[] = []; const kept: unknown[] = [];
    const run = dry(['76561198000000099'], { signal: ac.signal, input, log: (l) => lines.push(l), onTargeting: (t) => { kept.push(t); } });
    await vi.waitFor(() => expect(read()).toMatch(/^citadel_spectate_topbar_player \d+$/m), { timeout: 5000 });
    expect(lines.some((l) => /DRY RUN, not sent: citadel_spectate_topbar_player (\d+) {3}→ press numpad \+ \(or numpad /.test(l))).toBe(true);
    // An offset keeps the top bar targeting; :target switches it.
    input.write(':offset 1\n:target slot\n:offset -1\n:target topbar\n');
    await vi.waitFor(() => expect(kept).toEqual([
      { by: 'topbar', offset: 1 }, { by: 'slot', offset: 1 }, { by: 'slot', offset: -1 }, { by: 'topbar', offset: -1 },
    ]));
    ac.abort();
    expect(await run).toMatchObject({ stoppedBy: 'signal' });
    expect(read()).toMatch(/no cut yet/);

    // Watched from a lobby spectator slot (the dry run's own assumed delay): every cut is held, so the cut key has
    // nothing to cut to, until the operator says the picture is the broadcast.
    const ac2 = new AbortController(); const input2 = new PassThrough(); const lines2: string[] = [];
    const held = dry(['76561198000000099'], { signal: ac2.signal, input: input2, log: (l) => lines2.push(l), picture: 'lobby', leadSec: null });
    await vi.waitFor(() => expect(lines2.some((l) => /HOLDING \(late\): this client watches from a lobby spectator slot/.test(l))).toBe(true), { timeout: 5000 });
    expect(lines2.join('\n')).toMatch(/Picture delay: assumed 0 s \(dry run[\s\S]*Picture: a lobby spectator slot\. Cuts are held/);
    expect(lines2.some((l) => /DRY RUN, not sent/.test(l))).toBe(false);
    expect(read()).toMatch(/no cut yet/);
    input2.write(':watch broadcast\n');
    await vi.waitFor(() => expect(read()).toMatch(/^citadel_spectate_topbar_player \d+$/m), { timeout: 5000 });
    ac2.abort();
    await held;
  }, 15_000);

  it("the agent's gate holds every command, an operator take included", () => {
    const sent: string[] = [];
    const link: AgentLink = { verified: true, send: (c) => { sent.push(c); return true; } };
    let now = 0;
    const agent = new SpectatorAgent({ profile: DEFAULT_PROFILE, link, targeting: { by: 'slot', offset: 0 }, clock: new PlaybackClock({ fixedLeadSec: 0 }), now: () => now });
    agent.gate = { reason: 'roster', note: 'checking' };
    for (const l of syntheticRecording().filter((x) => !x.e.startsWith('_') && x.t <= 3000)) agent.event(l.e, l.d as Record<string, unknown>, l.t);
    agent.command({ kind: 'take', target: 3 });
    for (now = 3000; now <= 4000; now += 100) agent.tick(now);
    expect(sent).toEqual([]);
    expect(agent.hold).toMatchObject({ reason: 'roster' });
    agent.gate = null;
    agent.tick(4100);
    expect(sent).toEqual(['spec_player 7']);
  });
});

function fakeDeps(o: { answers?: string[]; probes?: ConsoleProbe[]; onOpenUrl?: (u: string) => void; files?: Record<string, string>; dirs?: string[] } = {}) {
  const log: string[] = []; const answers = [...(o.answers ?? [])]; const probes = o.probes ?? ['verified']; let probe = 0;
  const norm = (p: string) => p.replace(/\\/g, '/');
  const deps: StartDeps = {
    ask: async (q) => { if (!answers.length) throw new Error(`unexpected question: ${q}`); return answers.shift()!; },
    endQuestions: () => {}, log: (l) => log.push(l), httpUp: async () => true,
    exec: (cmd) => (cmd === 'reg' && o.files ? { code: 0, stdout: `    SteamPath    REG_SZ    ${Object.keys(o.files)[0]!.split('/steamapps/')[0]}\n`, missing: false } : { code: 1, stdout: '', missing: false }),
    launch: () => true, openUrl: (u) => o.onOpenUrl?.(u),
    probeConsole: async () => probes[Math.min(probe++, probes.length - 1)]!,
    sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))),
    exists: (p) => (o.dirs ?? []).some((d) => norm(p) === norm(d)),
    readText: (p) => o.files?.[norm(p)] ?? null,
    gameRunning: () => true, platform: 'win32',
  };
  return { deps, log, text: () => log.join('\n') };
}

describe('launcher: why the console stayed shut', () => {
  const setup = () => { const path = join(tempDir(), 'console.log'); write(path, L.launch(), L.hideout()); return { path, game: new GameWatch(path) }; };

  it("stops waiting once Deadlock has loaded with the option but no console, and says so", async () => {
    const { path, game } = setup();
    const f = fakeDeps({ answers: ['', '3'], probes: ['closed'], onOpenUrl: () => write(path, L.launch('-steam -netconport 2121 -condebug'), L.hideout()) });
    expect(await ensureConsole(2121, f.deps, 180, game)).toBe('dry');
    expect(f.text()).toMatch(/-netconport 2121 -condebug/);
    expect(f.text()).toMatch(/didn't open the console, and its log says nothing about[\s\S]*gate G3/);
  });

  it("reports the game's own error, and a launch that lost the option", async () => {
    const a = setup();
    const err = fakeDeps({ answers: ['', '4'], probes: ['closed'], onOpenUrl: () => write(a.path, L.launch('-steam -netconport 2121 -condebug'), L.netconFail(2121)) });
    expect(await ensureConsole(2121, err.deps, 180, a.game)).toBe('quit');
    expect(err.text()).toMatch(/Deadlock says: "Unable to open netconsole on port 2121"/);
    const b = setup();
    const lost = fakeDeps({ answers: ['', '4'], probes: ['closed'], onOpenUrl: () => write(b.path, L.launch('-steam -console'), L.hideout()) });
    expect(await ensureConsole(2121, lost.deps, 180, b.game)).toBe('quit');
    expect(lost.text()).toMatch(/started without "-netconport 2121"/);
  });
});

describe('launcher: following the client', () => {
  // After 111 the client joins 222 through a lobby (OnMatchFormed); then it leaves and watches 333 (whose run ends with :quit).
  const followThree = async (rosterCheck: boolean, run222: Partial<SpectateResult>) => {
    const path = join(tempDir(), 'console.log');
    write(path, L.launch(), L.hideout());
    const f = fakeDeps();
    const runs: string[] = []; const kinds: string[] = [];
    const follow = followClient(new GameWatch(path), f.deps, undefined, async (matchId, signal, kind): Promise<Partial<SpectateResult>> => {
      runs.push(matchId); kinds.push(kind);
      if (matchId === '333') return { stoppedBy: 'operator' };
      if (matchId === '222') return run222;
      if (matchId === '111') setTimeout(() => append(path, L.leave(), L.ticket('222'), L.formed(), L.matchMap()), 20);
      await new Promise<void>((r) => signal.addEventListener('abort', () => r(), { once: true }));
      return { stoppedBy: 'signal' };
    }, rosterCheck);
    await new Promise((r) => setTimeout(r, 50));
    append(path, L.ticket('111'), L.matchMap());
    const waitFor = async (re: RegExp) => { for (let i = 0; i < 400 && !re.test(f.text()); i++) await new Promise((r) => setTimeout(r, 10)); };
    await waitFor(rosterCheck ? /Not starting again for match 222/ : /in match 222, which it joined through a lobby/);
    append(path, L.leave(), L.ticket('333'), L.matchMap());
    expect(await follow).toBe(0);
    expect(f.text()).toMatch(/The client left match 111/);
    return { runs, kinds, text: f.text() };
  };

  it('starts for each match the client watches and stops when it leaves; a lobby match only with the roster check', async () => {
    const without = await followThree(false, { stoppedBy: 'stream' });
    expect(without.runs).toEqual(['111', '333']);
    expect(without.text).toMatch(/Steam accounts weren't found, so nothing could check that it doesn't play this match: not starting/);
    // With this PC's accounts known it starts, and the roster check finds a player: not started again for that match.
    const withCheck = await followThree(true, { stoppedBy: 'refused' });
    expect(withCheck.runs).toEqual(['111', '222', '333']);
    // 222 was joined through a lobby (a spectator slot, so runStart holds its cuts); the others were loaded.
    expect(withCheck.kinds).toEqual(['watching', 'formed', 'watching']);
    expect(withCheck.text).toMatch(/Starting the spectator for match 222\. It checks the match roster first/);
  }, 10_000);

  it('runStart finds the game and the accounts through Steam and follows the client by default', async () => {
    const root = tempDir();
    const steam = join(root, 'steam').replace(/\\/g, '/');
    const lib = join(root, 'lib').replace(/\\/g, '/');
    const citadel = `${lib}/steamapps/common/Deadlock/game/citadel`;
    mkdirSync(citadel, { recursive: true });
    write(`${citadel}/console.log`, L.launch(), L.hideout(), L.ticket('41234567'), L.matchMap());
    const f = fakeDeps({
      answers: [''],
      files: {
        [`${steam}/steamapps/libraryfolders.vdf`]: `"libraryfolders" { "0" { "path" "${steam}" } "1" { "path" "${lib}" } }`,
        [`${steam}/config/loginusers.vdf`]: '"users" { "76561198000000042" { "PersonaName" "Watcher" } }',
      },
      dirs: [citadel],
    });
    let got: SpectateOptions | null = null;
    const code = await runStart({ settingsPath: join(root, 'observer-settings.json'), deps: f.deps, apiUrl: 'http://api.invalid', spectate: async (o) => { got = o; return { stoppedBy: 'operator' }; } });
    expect(code).toBe(0);
    expect(f.text()).toMatch(/The client is watching match 41234567/);
    const o = got as unknown as SpectateOptions;
    expect(o.stream.matchId).toBe('41234567');
    // Loaded without a lobby, the client is taken to watch the broadcast.
    expect(o).toMatchObject({ playcast: false, picture: 'broadcast', port: 2121, thisPc: { ids: ['76561198000000042'], names: ['Watcher'] } });
  });
});

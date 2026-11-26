import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { SpectatorAgent, type AgentLink } from '../src/observer/agent.js';
import { ClientTracker, consoleTrouble, LogTail, parseGameLogLine, situation } from '../src/observer/gamelog.js';
import { DEFAULT_PROFILE } from '../src/observer/profiles.js';
import { PlayerGuard, type SpectateOptions, type SpectateResult } from '../src/observer/spectate.js';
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

  it('tells a match this account plays from one it watches, and follows it out again', () => {
    const t = new ClientTracker();
    expect(situation(feed(t, L.launch(), L.hideout()), true)).toEqual({ kind: 'menu' });
    expect(situation(feed(t, L.ticket('111'), L.formed()), true)).toEqual({ kind: 'playing', matchId: '111' });
    expect(situation(feed(t, L.matchMap()), true)).toEqual({ kind: 'playing', matchId: '111' });
    expect(situation(feed(t, L.leave()), true)).toEqual({ kind: 'menu' });
    expect(situation(feed(t, L.ticket('222')), true)).toEqual({ kind: 'joining', matchId: '222' });
    expect(situation(feed(t, L.matchMap()), true)).toEqual({ kind: 'watching', matchId: '222' });
    // OnMatchFormed before the ticket still counts as playing.
    expect(situation(feed(t, L.leave(), L.formed(), L.ticket('333'), L.matchMap()), true)).toEqual({ kind: 'playing', matchId: '333' });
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
    for (const l of lines) { const v = g.event(l.e, l.d); if (v) verdicts.push(v.verdict === 'refuse' ? `refuse ${v.who}` : `pass at ${l.d.game_time}`); }
    return verdicts;
  };

  it('passes once two game seconds went by without this PC in the roster', () => {
    expect(run({ ids: ['76561198000000099'], names: ['Nobody'] })).toEqual(['pass at 2']);
  });

  it('refuses at once when this PC is a player, by steam_id, and by name only when there is no steam_id', () => {
    expect(run({ ids: ['76561198000000003'], names: [] })).toEqual(['refuse Cy']);
    expect(run({ ids: [], names: ['Cy'] })).toEqual(['pass at 2']); // the roster has steam_ids, so a name alone doesn't decide
    const late = { e: 'player_controller_entity_update', d: { tick: 900, game_time: 14, entity_index: 9, steam_name: 'Late' } };
    expect(run({ ids: [], names: ['Late'] }, [late])).toEqual(['pass at 2', 'refuse Late']);
  });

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
  it('starts for each match the client watches, stops when it leaves, and never for a match it plays', async () => {
    const path = join(tempDir(), 'console.log');
    write(path, L.launch(), L.hideout());
    const f = fakeDeps();
    const runs: string[] = [];
    const follow = followClient(new GameWatch(path), f.deps, undefined, async (matchId, signal): Promise<Partial<SpectateResult>> => {
      runs.push(matchId);
      if (matchId === '333') return { stoppedBy: 'operator' };
      if (matchId === '111') setTimeout(() => append(path, L.leave(), L.ticket('222'), L.formed(), L.matchMap()), 20);
      await new Promise<void>((r) => signal.addEventListener('abort', () => r(), { once: true }));
      return { stoppedBy: 'signal' };
    });
    await new Promise((r) => setTimeout(r, 50));
    append(path, L.ticket('111'), L.matchMap());
    // After 111 the client plays 222; then it leaves and watches 333 (whose run ends with :quit).
    const waitFor = async (re: RegExp) => { for (let i = 0; i < 400 && !re.test(f.text()); i++) await new Promise((r) => setTimeout(r, 10)); };
    await waitFor(/playing match 222/);
    append(path, L.leave(), L.ticket('333'), L.matchMap());
    expect(await follow).toBe(0);
    expect(runs).toEqual(['111', '333']);
    expect(f.text()).toMatch(/The client left match 111/);
    expect(f.text()).toMatch(/This PC is playing match 222\. The spectator never runs/);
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
    expect(o).toMatchObject({ playcast: false, port: 2121, thisPc: { ids: ['76561198000000042'], names: ['Watcher'] } });
  });
});

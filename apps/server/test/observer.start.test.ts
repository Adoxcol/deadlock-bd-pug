import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { SpectateOptions } from '../src/observer/spectate.js';
import {
  DEFAULT_SETTINGS, ensureConsole, ensureLiveEvents, loadSettings, probeConsole, runStart, steamRunUrl,
  type ConsoleProbe, type ExecResult, type StartDeps,
} from '../src/observer/start.js';

// The launcher's outside world (Docker, Steam, the game's console, the keyboard) is faked here; nothing real is started.

function fake(o: { answers?: string[]; http?: (call: number) => boolean; exec?: (args: string[]) => Partial<ExecResult>; probes?: ConsoleProbe[] } = {}) {
  const log: string[] = []; const asked: string[] = []; const execs: string[][] = []; const opened: string[] = [];
  const answers = [...(o.answers ?? [])]; const probes = o.probes ?? ['verified'];
  let http = 0; let probe = 0; let ended = false;
  const deps: StartDeps = {
    ask: async (q) => { asked.push(q); if (!answers.length) throw new Error(`unexpected question: ${q}`); return answers.shift()!; },
    endQuestions: () => { ended = true; },
    log: (l) => log.push(l),
    httpUp: async () => (o.http ? o.http(http++) : true),
    exec: (cmd, args) => { execs.push([cmd, ...args]); return { code: 0, stdout: '', missing: false, ...o.exec?.(args) }; },
    launch: () => true,
    openUrl: (u) => opened.push(u),
    probeConsole: async () => probes[Math.min(probe++, probes.length - 1)]!,
    sleep: async () => {},
    exists: () => false,
    readText: () => null,
    gameRunning: () => true,
    platform: 'win32',
  };
  return { deps, log, asked, execs, opened, text: () => log.join('\n'), ended: () => ended };
}

const dirs: string[] = [];
const tempSettings = () => { const d = mkdtempSync(join(tmpdir(), 'observer-start-')); dirs.push(d); return join(d, 'observer-settings.json'); };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('observer start: settings', () => {
  it('uses the defaults when there is no file, and keeps valid fields while reporting bad ones', () => {
    const path = tempSettings();
    expect(loadSettings(path)).toEqual({ settings: DEFAULT_SETTINGS, existed: false, problems: [] });
    writeFileSync(path, JSON.stringify({ port: 2200, slotOffset: 1, target: 'nickname', lastMatch: '123' }));
    const r = loadSettings(path);
    expect(r.settings).toMatchObject({ port: 2200, slotOffset: 1, target: 'slot', lastMatch: '123' });
    expect(r.problems).toEqual(['"target" should be "slot" or "name", so "slot" is used']);
    writeFileSync(path, '{ not json');
    expect(loadSettings(path).problems[0]).toMatch(/isn't valid JSON/);
  });

  it('builds the Steam link that starts Deadlock with the console option', () => {
    expect(steamRunUrl(2121)).toBe('steam://run/1422450//-netconport 2121 -condebug/');
  });
});

describe('observer start: live-events', () => {
  it('does nothing when it already answers', async () => {
    const f = fake();
    expect(await ensureLiveEvents('http://localhost:3000', f.deps)).toBe(true);
    expect(f.execs).toEqual([]);
  });

  it('starts an existing container that publishes the same port', async () => {
    const f = fake({
      http: (n) => n >= 2,
      exec: (a) => (a[0] === 'ps' ? { stdout: 'old-one\nlive-1\n' } : a[0] === 'inspect' ? { stdout: a[3] === 'live-1' ? '{"3000/tcp":[{"HostIp":"","HostPort":"3000"}]}' : 'null' } : {}),
    });
    expect(await ensureLiveEvents('http://localhost:3000', f.deps)).toBe(true);
    expect(f.execs.map((e) => e[1])).toEqual(['version', 'info', 'ps', 'inspect', 'inspect', 'start']);
    expect(f.execs.at(-1)).toEqual(['docker', 'start', 'live-1']);
  });

  it('creates a container on this PC only when none fits, passing the API key by name, not value', async () => {
    const f = fake({ http: (n) => n >= 3 });
    expect(await ensureLiveEvents('http://127.0.0.1:3005', f.deps)).toBe(true);
    const run = f.execs.find((e) => e[1] === 'run')!;
    expect(run).toEqual(['docker', 'run', '-d', '--name', 'dbd-observer-live-events-3005', '--restart', 'unless-stopped', '-p', '127.0.0.1:3005:3000', '-e', 'DEADLOCK_API_KEY', 'ghcr.io/deadlock-api/deadlock-api/live-events:latest']);
  });

  it('says what to do when Docker is missing, and never touches a live-events on another machine', async () => {
    const missing = fake({ http: () => false, exec: () => ({ missing: true, code: null }) });
    expect(await ensureLiveEvents('http://localhost:3000', missing.deps)).toBe(false);
    expect(missing.text()).toMatch(/Install Docker Desktop/);
    const remote = fake({ http: () => false });
    expect(await ensureLiveEvents('http://10.0.0.9:3000', remote.deps)).toBe(false);
    expect(remote.execs).toEqual([]);
  });
});

describe('observer start: Deadlock console', () => {
  it('goes straight on when the console answers', async () => {
    const f = fake();
    expect(await ensureConsole(2121, f.deps)).toBe('ready');
    expect(f.asked).toEqual([]);
  });

  it('starts Deadlock through Steam on Enter and waits for the console', async () => {
    const f = fake({ answers: [''], probes: ['closed', 'closed', 'closed', 'verified'] });
    expect(await ensureConsole(2121, f.deps)).toBe('ready');
    expect(f.opened).toEqual(['steam://run/1422450//-netconport 2121 -condebug/']);
  });

  it('shows the manual steps, offers a dry run, and goes on when only a silent listener is there', async () => {
    const manual = fake({ answers: ['2', ''], probes: ['closed', 'verified'] });
    expect(await ensureConsole(2121, manual.deps)).toBe('ready');
    expect(manual.text()).toMatch(/Launch Options[\s\S]*-netconport 2121/);
    expect(manual.opened).toEqual([]);
    expect(await ensureConsole(2121, fake({ answers: ['3'], probes: ['closed'] }).deps)).toBe('dry');
    expect(await ensureConsole(2121, fake({ answers: ['x', '2'], probes: ['silent'] }).deps)).toBe('unanswered');
  });
});

describe('observer start: the whole launcher', () => {
  const start = async (settingsPath: string, f: ReturnType<typeof fake>) => {
    let got: SpectateOptions | null = null;
    const code = await runStart({ settingsPath, deps: f.deps, spectate: async (o) => { got = o; }, apiUrl: 'http://api.invalid' });
    return { code, o: got as SpectateOptions | null };
  };

  it('asks only for the match and how the client watches, then starts the spectator and remembers the match', async () => {
    const path = tempSettings();
    const first = fake({ answers: ['abc', '41234567', ''] });
    const r = await start(path, first);
    expect(r.code).toBe(0);
    expect(first.text()).toMatch(/isn't a match ID/);
    expect(first.ended()).toBe(true);
    expect(r.o).toMatchObject({ port: 2121, playcast: true, targeting: { by: 'slot', offset: 0 }, leadSec: null, anticipationSec: 1.5 });
    expect(r.o!.stream).toMatchObject({ matchId: '41234567', liveEventsUrl: 'http://localhost:3000', outDir: join(path, '..', 'recordings') });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ lastMatch: '41234567', watch: 'playcast' });

    // A correction during the run is kept for the next one.
    expect(r.o!.onTargeting!({ by: 'slot', offset: -1 })).toMatch(/saved/);
    const second = fake({ answers: ['', '2'] });
    const r2 = await start(path, second);
    expect(r2.o).toMatchObject({ playcast: false, targeting: { by: 'slot', offset: -1 } });
    expect(r2.o!.stream.matchId).toBe('41234567');
    expect(second.asked[0]).toMatch(/Enter for 41234567/);
  });

  it('runs dry without the game, and stops when live-events cannot start', async () => {
    const dry = await start(tempSettings(), fake({ answers: ['3', '41234567'], probes: ['closed'] }));
    expect(dry.o).toMatchObject({ port: null, playcast: false });
    const down = fake({ http: () => false, exec: () => ({ missing: true, code: null }) });
    expect(await start(tempSettings(), down)).toEqual({ code: 1, o: null });
  });
});

describe('observer start: console probe (local fake consoles)', () => {
  const servers: net.Server[] = [];
  afterEach(() => { for (const s of servers.splice(0)) s.close(); });
  const listen = async (answer: boolean) => {
    const server = net.createServer((sock) => {
      sock.on('data', (c) => { const m = /^echo (\S+)/.exec(c.toString()); if (m && answer) sock.write(`${m[1]}\n`); });
      sock.on('error', () => {});
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return (server.address() as net.AddressInfo).port;
  };

  it('tells a console that answers from a silent listener and from nothing at all', async () => {
    expect(await probeConsole(await listen(true), 500)).toBe('verified');
    expect(await probeConsole(await listen(false), 300)).toBe('silent');
    const port = await listen(false); servers.pop()!.close();
    await new Promise((r) => setTimeout(r, 50));
    expect(await probeConsole(port, 500)).toBe('closed');
  });
});

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { Picture } from './agent.js';
import type { Targeting } from './camera.js';
import { ClientTracker, consoleTrouble, describeSituation, LogTail, situation, type ClientState } from './gamelog.js';
import { CUT_CFG, CUT_KEY, foreignFiles, installKeybinds, KEYBINDS_CFG, keybindsReady, keybindsStatus, UNBINDS_CFG } from './keybinds.js';
import { NetconLink } from './netcon.js';
import { DEFAULT_PROFILE, loadProfile } from './profiles.js';
import { isBroadcastHost } from './record.js';
import type { SpectateOptions, SpectateResult } from './spectate.js';
import { consoleLogPath, findDeadlock, pcAccounts, type PcAccounts, type SteamReader } from './steam.js';

/**
 * `observer start`: a guided launcher for the standalone spectator (spectate.ts). It gets live-events running (starting its
 * Docker container if needed), checks that Deadlock's console answers (offering to launch Deadlock through Steam with
 * the console option), and starts the spectator: either for each match the client on this PC spectates (read from the
 * game's own log, `-condebug`), or for a typed match ID. Settings live in one JSON file. `observer.cmd` at the repo root
 * runs it on a double-click.
 */
export const DEADLOCK_STEAM_APP_ID = 1422450;
/**
 * Built from deadlock-api's monorepo (`live-events/`) on each push to master. The older `ghcr.io/deadlock-api/deadlock-live-events`
 * image stopped updating in March 2026 and can't parse current broadcasts ("unknown char", no entity events; seen November 2026).
 */
export const LIVE_EVENTS_IMAGE = 'ghcr.io/deadlock-api/deadlock-api/live-events:latest';
const DOCKER_DESKTOP = 'C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe';

export interface ObserverSettings {
  liveEventsUrl: string;
  /** The port Deadlock opens its console on (`-netconport`). */
  port: number;
  target: 'topbar' | 'slot' | 'name';
  slotOffset: number;
  anticipationSec: number;
  /** A fixed picture delay in seconds; null measures it. */
  leadSec: number | null;
  /**
   * How the observer client watches: the spectator loads the broadcast (`playcast`), someone loaded the broadcast
   * (`broadcast`: the Watch tab, or playcast typed in the console), or someone took a lobby spectator slot (`lobby`,
   * which runs ahead of the broadcast telemetry comes from, so cuts are held). The old value `spectator` reads as `lobby`.
   */
  watch: 'playcast' | 'broadcast' | 'lobby';
  lastMatch: string | null;
  /** Recordings and console logs, relative to the settings file. */
  outDir: string;
  /** A director profile file, relative to the settings file; null is the default (untuned) profile. */
  profile: string | null;
  /** Where the match comes from: the client on this PC (its log) or a typed match ID. */
  matchFrom: 'client' | 'typed';
  /** Deadlock's install folder (holding `game/citadel`); null finds it through Steam. */
  deadlockDir: string | null;
}

export const DEFAULT_SETTINGS: ObserverSettings = {
  liveEventsUrl: 'http://localhost:3000', port: 2121, target: 'topbar', slotOffset: 0, anticipationSec: 1.5, leadSec: null,
  watch: 'playcast', lastMatch: null, outDir: 'recordings', profile: null, matchFrom: 'client', deadlockDir: null,
};

export function loadSettings(path: string): { settings: ObserverSettings; existed: boolean; problems: string[] } {
  const settings = { ...DEFAULT_SETTINGS };
  if (!existsSync(path)) return { settings, existed: false, problems: [] };
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch (e) {
    return { settings, existed: true, problems: [`${path} isn't valid JSON (${(e as Error).message}), so the defaults are used`] };
  }
  const r = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  const problems: string[] = [];
  const take = <K extends keyof ObserverSettings>(k: K, ok: (v: unknown) => boolean, hint: string) => {
    if (!(k in r)) return;
    if (ok(r[k])) settings[k] = r[k] as ObserverSettings[K];
    else problems.push(`"${k}" should be ${hint}, so ${JSON.stringify(DEFAULT_SETTINGS[k])} is used`);
  };
  const int = (lo: number, hi: number) => (v: unknown) => Number.isInteger(v) && (v as number) >= lo && (v as number) <= hi;
  take('liveEventsUrl', (v) => typeof v === 'string' && /^https?:\/\/\S+$/.test(v), 'an http(s) address');
  take('port', int(1, 65535), 'a port number');
  take('target', (v) => v === 'topbar' || v === 'slot' || v === 'name', '"topbar", "slot" or "name"');
  take('slotOffset', int(-20, 20), 'a whole number');
  take('anticipationSec', (v) => typeof v === 'number' && v >= 0 && v <= 30, 'seconds (0 to 30)');
  take('leadSec', (v) => v === null || (typeof v === 'number' && Number.isFinite(v)), 'seconds or null');
  // "spectator" (before broadcast and lobby were told apart) meant a slot in the lobby, the safe reading: cuts are held.
  if (r.watch === 'spectator') r.watch = 'lobby';
  take('watch', (v) => v === 'playcast' || v === 'broadcast' || v === 'lobby', '"playcast", "broadcast" or "lobby"');
  take('lastMatch', (v) => v === null || typeof v === 'string', 'a match ID or null');
  take('outDir', (v) => typeof v === 'string' && v.trim().length > 0, 'a folder');
  take('profile', (v) => v === null || (typeof v === 'string' && v.trim().length > 0), 'a profile file or null');
  take('matchFrom', (v) => v === 'client' || v === 'typed', '"client" or "typed"');
  take('deadlockDir', (v) => v === null || (typeof v === 'string' && v.trim().length > 0), 'Deadlock\'s folder or null');
  return { settings, existed: true, problems };
}

export function saveSettings(path: string, s: ObserverSettings) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(s, null, 2)}\n`);
}

/**
 * Steam's own link for starting a game with launch options; Steam asks the user to allow them. `-netconport` opens the
 * console the agent drives (unverified, gate G3); `-condebug` makes the game write its console log, which the launcher reads.
 */
export const steamRunUrl = (port: number) => `steam://run/${DEADLOCK_STEAM_APP_ID}//-netconport ${port} -condebug/`;

export type ConsoleProbe = 'verified' | 'silent' | 'closed';
export interface ExecResult { code: number | null; stdout: string; missing: boolean }

/** Everything the launcher does to the outside world, so tests can replace it. */
export interface StartDeps {
  ask(question: string): Promise<string>;
  /** Ends the questions before the spectator takes over the keyboard. */
  endQuestions(): void;
  log(line: string): void;
  /** True when anything answers HTTP at the address. */
  httpUp(url: string): Promise<boolean>;
  exec(cmd: string, args: string[], o?: { show?: boolean }): ExecResult;
  /** Starts a program and leaves it running. */
  launch(file: string): boolean;
  openUrl(url: string): void;
  probeConsole(port: number): Promise<ConsoleProbe>;
  sleep(ms: number): Promise<void>;
  exists(path: string): boolean;
  readText(path: string): string | null;
  writeText(path: string, text: string): void;
  /** Whether deadlock.exe runs on this PC; null when that can't be checked here. */
  gameRunning(): boolean | null;
  platform: NodeJS.Platform;
  home?: string;
}

/** Deadlock's console log on this PC, read as it grows. */
export class GameWatch {
  readonly tracker = new ClientTracker();
  readonly tail: LogTail;
  private inFlight: Promise<ClientState> | null = null;
  constructor(readonly path: string) { this.tail = new LogTail(path, (l) => { this.tracker.line(l); }); }
  poll(): Promise<ClientState> {
    this.inFlight ??= this.tail.poll().then(() => this.tracker.state).finally(() => { this.inFlight = null; });
    return this.inFlight;
  }
}

async function choose(d: StartDeps, options: string[], def: number): Promise<number> {
  options.forEach((o, i) => d.log(`  ${i + 1}  ${o}`));
  for (;;) {
    const a = (await d.ask(`Choose 1-${options.length} [${def + 1}]: `)).trim();
    if (!a) return def;
    const n = Number(a);
    if (Number.isInteger(n) && n >= 1 && n <= options.length) return n - 1;
  }
}

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const dockerUp = (d: StartDeps) => d.exec('docker', ['info', '--format', '{{.ServerVersion}}']).code === 0;

async function ensureDocker(d: StartDeps): Promise<boolean> {
  if (d.exec('docker', ['version', '--format', '{{.Client.Version}}']).missing) {
    d.log('  Docker isn\'t installed. Install Docker Desktop (https://www.docker.com/products/docker-desktop/), start it, and run this again.');
    return false;
  }
  if (dockerUp(d)) return true;
  if (d.platform === 'win32' && d.exists(DOCKER_DESKTOP) && d.launch(DOCKER_DESKTOP)) d.log('  Docker isn\'t running, so I\'m starting Docker Desktop. This can take a minute…');
  else d.log('  Docker isn\'t running. Start Docker Desktop; I\'ll wait up to 2 minutes…');
  for (let i = 0; i < 60; i++) {
    await d.sleep(2000);
    if (dockerUp(d)) { d.log('  Docker is running.'); return true; }
  }
  d.log('  Docker didn\'t start within 2 minutes. Start it, then run this again.');
  return false;
}

/** live-events answering at `url`, starting its Docker container on this PC if needed. */
export async function ensureLiveEvents(url: string, d: StartDeps, waitSec = 90): Promise<boolean> {
  if (await d.httpUp(url)) { d.log(`  live-events answers at ${url}.`); return true; }
  const u = new URL(url);
  if (!LOCAL.has(u.hostname)) { d.log(`  Nothing answers at ${url}, and it isn't on this PC, so I can't start it. Check liveEventsUrl in the settings file.`); return false; }
  d.log(`  live-events isn't running at ${url}, so I'm starting it with Docker.`);
  if (!(await ensureDocker(d))) return false;
  const port = u.port || (u.protocol === 'https:' ? '443' : '80');
  // Reuse a container of the image that publishes this port (the compose one, or one this launcher made earlier).
  const names = d.exec('docker', ['ps', '-a', '--filter', `ancestor=${LIVE_EVENTS_IMAGE}`, '--format', '{{.Names}}']).stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const match = names.find((n) => d.exec('docker', ['inspect', '-f', '{{json .HostConfig.PortBindings}}', n]).stdout.includes(`"HostPort":"${port}"`));
  const r = match
    ? (d.log(`  Starting the existing container "${match}"…`), d.exec('docker', ['start', match]))
    : (d.log(`  Creating a live-events container on port ${port} (the first time downloads the image)…`),
      d.exec('docker', ['run', '-d', '--name', `dbd-observer-live-events-${port}`, '--restart', 'unless-stopped', '-p', `127.0.0.1:${port}:3000`, '-e', 'DEADLOCK_API_KEY', LIVE_EVENTS_IMAGE], { show: true }));
  if (r.code !== 0) { d.log('  Docker couldn\'t start live-events (its message is above). Is something else using that port?'); return false; }
  for (let i = 0; i < waitSec; i++) {
    if (await d.httpUp(url)) { d.log(`  live-events answers at ${url}.`); return true; }
    await d.sleep(1000);
  }
  d.log(`  The container started, but nothing answers at ${url} after ${waitSec} s. Check it with "docker logs ${match ?? `dbd-observer-live-events-${port}`}".`);
  return false;
}

/** Deadlock's console answering on `port`, offering to launch Deadlock through Steam with the console option. */
export async function ensureConsole(port: number, d: StartDeps, waitSec = 180, game: GameWatch | null = null): Promise<'ready' | 'unanswered' | 'dry' | 'quit'> {
  let st = await d.probeConsole(port);
  for (;;) {
    if (st === 'verified') { d.log(`  Deadlock's console answers on port ${port}.`); return 'ready'; }
    if (st === 'silent') {
      d.log(`  Something listens on port ${port} but doesn't answer like the game's console. If that's Deadlock, it may not take`);
      d.log('  commands this way (unverified, gate G3).');
      const c = await choose(d, ['Check again', 'Go on anyway (camera commands wait until the console answers)', 'Go on without the game (dry run: prints what it would send)', 'Quit'], 0);
      if (c === 1) return 'unanswered';
      if (c === 2) return 'dry';
      if (c === 3) return 'quit';
      st = await d.probeConsole(port);
      continue;
    }
    d.log(`  Deadlock's console isn't open on port ${port}. Deadlock opens it when started with "-netconport ${port}".`);
    const c = await choose(d, [
      `Start Deadlock for me with that option, through Steam (close Deadlock first if it's open)`,
      'I\'ll start it myself: show me how',
      'Go on without the game (dry run: prints what it would send)',
      'Quit',
    ], 0);
    if (c === 2) return 'dry';
    if (c === 3) return 'quit';
    if (c === 1) {
      d.log('  In Steam: Library, right-click Deadlock, Properties, General, Launch Options. Add:');
      d.log(`      -netconport ${port} -condebug`);
      d.log('  Then start Deadlock. (If it was open, close it first: the option only counts at launch.)');
      await d.ask('  Press Enter once Deadlock is running… ');
      st = await d.probeConsole(port);
      continue;
    }
    const since = game ? (await game.poll()).sessions : null;
    d.openUrl(steamRunUrl(port));
    d.log(`  Asked Steam to start Deadlock with "-netconport ${port} -condebug". Steam may ask you to allow it. Waiting for the`);
    d.log(`  console (up to ${Math.round(waitSec / 60)} minutes; Ctrl+C quits)…`);
    const until = waitSec * 1000; let waited = 0;
    let why: string | null = null; let silent = false;
    for (st = await d.probeConsole(port); st === 'closed' && waited < until; st = await d.probeConsole(port)) {
      if (game && since !== null) {
        const g = await game.poll();
        why = consoleTrouble(g, since, port);
        // The console opens while the engine starts, long before a map loads: a loaded map with no console is an answer.
        silent = g.sessions > since && g.map !== null;
        if (why || silent) { st = await d.probeConsole(port); break; }
      }
      await d.sleep(3000); waited += 3000;
    }
    if (st === 'closed') {
      if (why) d.log(`  The console didn't open. ${why}`);
      else if (silent) {
        d.log(`  Deadlock started with "-netconport ${port}" and loaded, but didn't open the console, and its log says nothing about`);
        d.log('  it. Deadlock doesn\'t seem to open this console (gate G3), so the camera can\'t be moved from here. The dry run still');
        d.log('  works: it follows the match and prints each cut for a person to make.');
      } else {
        d.log('  The console didn\'t open. Either Deadlock was already running (close it and try again), Steam didn\'t pass the option,');
        d.log('  or Deadlock doesn\'t open this console (unverified, gate G3).');
      }
    }
  }
}

/**
 * For a dry run: the numpad binds (keybinds.ts) let a person make each printed cut with one key. Writes them only when asked.
 * Returns observer_cut.cfg's path when the binds are in place, for the dry run to rewrite with each cut.
 */
export async function offerKeybinds(deadlockDir: string, d: StartDeps): Promise<string | null> {
  const k = keybindsStatus(deadlockDir, d);
  const load = () => {
    d.log(`  In the game's console, type "exec observer" once. Then press ${CUT_KEY.label} on each cut the dry run prints (or the slot's key it`);
    d.log('  shows). "exec observer_off" removes the binds.');
  };
  if (keybindsReady(k)) { d.log(`  The numpad binds (${KEYBINDS_CFG}) are in Deadlock's cfg folder.`); load(); return k.cut; }
  const theirs = foreignFiles(k);
  if (theirs.length) {
    d.log(`  ${theirs.join(' and ')} ${theirs.length > 1 ? 'are' : 'is'} in Deadlock's cfg folder but this tool didn't write ${theirs.length > 1 ? 'them' : 'it'}, so the numpad`);
    d.log('  binds aren\'t set up. "npm run observer -- keybinds --write --force" replaces it.');
    return null;
  }
  d.log(`  A dry run prints each cut for a person to make. ${k.state === 'missing' ? 'Numpad binds' : 'Newer numpad binds'} make each one a single key.`);
  const c = await choose(d, [`Write the numpad binds (${KEYBINDS_CFG}, ${UNBINDS_CFG}, ${CUT_CFG}) into Deadlock's cfg folder`, 'No, only print the cuts'], 0);
  if (c !== 0) return null;
  try { installKeybinds(deadlockDir, d); } catch (e) { d.log(`  Not written: ${(e as Error).message}`); return null; }
  d.log(`  Wrote them to ${k.dir}.`);
  load();
  return k.cut;
}

export async function askMatch(last: string | null, d: StartDeps): Promise<{ matchId?: string; broadcastUrl?: string; value: string }> {
  for (;;) {
    const a = (await d.ask(`  Deadlock match ID${last ? ` [Enter for ${last}]` : ''}: `)).trim() || last || '';
    if (/^\d{1,15}$/.test(a)) return { matchId: a, value: a };
    if (isBroadcastHost(a)) return { broadcastUrl: a, value: a };
    d.log(a ? '  That isn\'t a match ID (digits) or a Valve broadcast address.' : '  The match ID is needed (it\'s in the match page or the PUG site\'s Watch tab).');
  }
}

export interface StartOptions {
  settingsPath: string;
  deps: StartDeps;
  spectate: (o: SpectateOptions) => Promise<Partial<SpectateResult> | void>;
  apiUrl: string;
  apiKey?: string;
  signal?: AbortSignal;
}

/** The launcher. Returns the exit code. */
export async function runStart(o: StartOptions): Promise<number> {
  const d = o.deps;
  const dir = dirname(o.settingsPath);
  const loaded = loadSettings(o.settingsPath);
  const s = loaded.settings;
  d.log('Smart Observer: the standalone spectator. This checks everything it needs, then starts it.');
  for (const p of loaded.problems) d.log(`Settings: ${p}.`);
  if (!loaded.existed) { saveSettings(o.settingsPath, s); d.log(`Settings saved to ${o.settingsPath} (console port, slot offset, picture delay and more).`); }
  else d.log(`Settings: ${o.settingsPath}`);

  d.log('\n1/3  live-events (reads the match broadcast)');
  if (!(await ensureLiveEvents(s.liveEventsUrl, d))) { d.endQuestions(); return 1; }

  d.log('\n2/3  Deadlock (the observer client)');
  const steam: SteamReader = { exec: d.exec, readText: d.readText, exists: d.exists, platform: d.platform, home: d.home };
  const deadlockDir = s.deadlockDir ? resolve(dir, s.deadlockDir) : findDeadlock(steam);
  const game = deadlockDir ? new GameWatch(consoleLogPath(deadlockDir)) : null;
  if (game) d.log(`  Deadlock: ${deadlockDir} (its log: ${game.path})`);
  else d.log('  Couldn\'t find Deadlock through Steam, so its log can\'t be read. Set "deadlockDir" in the settings file to its folder.');
  const thisPc = pcAccounts(steam);
  const con = await ensureConsole(s.port, d, 180, game);
  if (con === 'quit') { d.endQuestions(); return 1; }
  const dry = con === 'dry';
  const cutCfg = dry && deadlockDir ? await offerKeybinds(deadlockDir, d) : null;

  d.log('\n3/3  The match');
  let follow = false;
  let m: { matchId?: string; broadcastUrl?: string; value: string } | null = null;
  if (game) {
    const c = await choose(d, [
      'Follow this PC\'s client: start for each match it spectates, stop when it leaves (reads the game\'s log)',
      'Type a match ID',
    ], s.matchFrom === 'typed' ? 1 : 0);
    follow = c === 0;
    s.matchFrom = follow ? 'client' : 'typed';
  }
  if (!follow) {
    m = await askMatch(s.lastMatch, d);
    const lobbyChoice = 'From a lobby spectator slot (cuts are held: it runs ahead of the broadcast the telemetry comes from)';
    if (!dry) {
      d.log('  How does the observer client watch it?');
      const w = await choose(d, [
        'Load the broadcast for me (playcast). Best: the camera can be timed to the picture',
        'I load the broadcast myself (the Watch tab, or playcast in the console)',
        lobbyChoice,
      ], s.watch === 'playcast' ? 0 : s.watch === 'broadcast' ? 1 : 2);
      s.watch = w === 0 ? 'playcast' : w === 1 ? 'broadcast' : 'lobby';
    } else {
      d.log('  Where do you watch it? (cuts wait while telemetry is behind your picture)');
      const w = await choose(d, ['The broadcast (the Watch tab, or playcast in the console)', lobbyChoice], s.watch === 'lobby' ? 1 : 0);
      // "playcast" also plays the broadcast, and stays the choice for runs with the console.
      if (w === 1) s.watch = 'lobby';
      else if (s.watch === 'lobby') s.watch = 'broadcast';
    }
    s.lastMatch = m.value;
  }
  saveSettings(o.settingsPath, s);
  d.endQuestions();

  const options = (match: { matchId?: string; broadcastUrl?: string }, playcast: boolean, picture: Picture, signal: AbortSignal | undefined): SpectateOptions => ({
    stream: {
      matchId: match.matchId, broadcastUrl: match.broadcastUrl, liveEventsUrl: s.liveEventsUrl, apiUrl: o.apiUrl, apiKey: o.apiKey,
      outDir: resolve(dir, s.outDir), syncPoll: true, maxReconnects: 20,
    },
    host: '127.0.0.1', port: dry ? null : s.port, allowRemote: false,
    profile: s.profile ? loadProfile(resolve(dir, s.profile)) : DEFAULT_PROFILE,
    targeting: s.target === 'name' ? { by: 'name' } : { by: s.target, offset: s.slotOffset },
    leadSec: s.leadSec, anticipationSec: s.anticipationSec,
    playcast, picture, tvDebug: true, signal, thisPc, cutCfg,
    onTargeting: (t: Targeting) => {
      // A correction typed during the run (:offset, :target) is kept for next time.
      s.target = t.by; if (t.by !== 'name') s.slotOffset = t.offset;
      saveSettings(o.settingsPath, s);
      return `saved in ${o.settingsPath}`;
    },
  });
  d.log('');
  if (follow) {
    return followClient(game!, d, o.signal, (matchId, signal, kind) => {
      s.lastMatch = matchId; saveSettings(o.settingsPath, s);
      // The client already shows the match (someone spectated it), so no playcast. Joined through a lobby, it watches
      // from a spectator slot; loaded another way, it's taken to be the broadcast (the Watch tab; unverified).
      return o.spectate(options({ matchId }, false, kind === 'formed' ? 'lobby' : 'broadcast', signal));
    }, thisPc.ids.length > 0 || thisPc.names.length > 0);
  }
  await o.spectate(options(m!, !dry && s.watch === 'playcast', s.watch === 'lobby' ? 'lobby' : 'broadcast', o.signal));
  return 0;
}

const hhmmss = () => new Date().toTimeString().slice(0, 8);

/**
 * Starts the spectator for each match the client on this PC spectates, and stops it when the client leaves that match.
 * The log can't tell a lobby's spectator from its players (both get `OnMatchFormed`), so for such a match it starts only
 * when `rosterCheck` (this PC's Steam accounts are known): the spectator then does nothing until the match roster shows
 * none of them plays, and stops if one does. Returns at Ctrl+C or :quit.
 */
export async function followClient(
  game: GameWatch, d: StartDeps, signal: AbortSignal | undefined,
  run: (matchId: string, signal: AbortSignal, kind: 'formed' | 'watching') => Promise<Partial<SpectateResult> | void>,
  rosterCheck: boolean,
): Promise<number> {
  d.log('Following the client on this PC: spectate a match in Deadlock and the spectator starts; it stops when the client');
  d.log('leaves the match. Ctrl+C quits.');
  let said = ''; let done: string | null = null; let polls = 0; let running: boolean | null = null;
  while (!signal?.aborted) {
    const st = await game.poll();
    if (polls++ % 5 === 0) running = d.gameRunning();
    const sit = situation(st, running, game.tail.problem);
    const key = JSON.stringify(sit);
    if (key !== said) {
      said = key; d.log(`${hhmmss()}  ${describeSituation(sit)}`);
      if (sit.kind === 'formed' && sit.matchId && sit.matchId !== done && !rosterCheck) {
        d.log('          This PC\'s Steam accounts weren\'t found, so nothing could check that it doesn\'t play this match: not starting.');
      }
    }
    if (!('matchId' in sit) || sit.matchId !== done) done = null;
    if ((sit.kind === 'watching' || (sit.kind === 'formed' && rosterCheck)) && sit.matchId && sit.matchId !== done) {
      const matchId: string = sit.matchId;
      const ac = new AbortController();
      const outer = () => ac.abort();
      signal?.addEventListener('abort', outer, { once: true });
      let left = false;
      const watcher = setInterval(() => {
        void game.poll().then((g) => { if (!g.inMatch || g.matchId !== matchId || (g.formed && !rosterCheck)) { left = true; ac.abort(); } });
      }, 1000);
      d.log(`${hhmmss()}  Starting the spectator for match ${matchId}.${sit.kind === 'formed' ? ' It checks the match roster first and does nothing unless it shows this PC isn\'t playing.' : ''}\n`);
      let r: Partial<SpectateResult> | void;
      try { r = await run(matchId, ac.signal, sit.kind); } finally { clearInterval(watcher); signal?.removeEventListener('abort', outer); }
      const by = r?.stoppedBy ?? 'stream';
      if (signal?.aborted || by === 'operator') return 0;
      if (left) d.log(`\n${hhmmss()}  The client left match ${matchId}, so the spectator stopped.`);
      else {
        done = matchId;
        d.log(by === 'refused'
          ? `\n${hhmmss()}  Not starting again for match ${matchId}.`
          : `\n${hhmmss()}  The telemetry for match ${matchId} ended. Waiting for the client to spectate another match.`);
      }
      said = '';
      continue;
    }
    await d.sleep(1000);
  }
  return 0;
}

/** Whether Deadlock's console answers an `echo` on this PC's `port`. */
export function probeConsole(port: number, waitMs = 4000): Promise<ConsoleProbe> {
  return new Promise((resolveProbe) => {
    let connected = false; let done = false;
    const finish = (r: ConsoleProbe) => { if (done) return; done = true; clearTimeout(t); link.stop(); resolveProbe(r); };
    const link = new NetconLink({
      host: '127.0.0.1', port, answerMs: waitMs, heartbeatMs: 3_600_000, reconnectMs: 3_600_000,
      onState: (st) => {
        if (st === 'verified') finish('verified');
        else if (st === 'unverified') connected = true;
        else if (st === 'connecting' && !connected) finish('closed');
      },
    });
    const t = setTimeout(() => finish(connected ? 'silent' : 'closed'), waitMs + 250);
    link.start();
  });
}

/** This PC's Steam install, read for real. */
export function systemSteamReader(): SteamReader {
  return {
    exec: (cmd, args) => { const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true }); return { code: r.status, stdout: r.stdout ?? '' }; },
    readText: (path) => { try { return readFileSync(path, 'utf8'); } catch { return null; } },
    exists: existsSync, platform: process.platform, home: homedir(),
  };
}

/** The real outside world. */
export function systemDeps(): StartDeps {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on('SIGINT', () => { rl.close(); console.log('\nStopped.'); process.exit(130); });
  const detached = (file: string, args: string[]) => {
    try { const c = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: true }); c.on('error', () => {}); c.unref(); return true; } catch { return false; }
  };
  return {
    ask: (q) => rl.question(q),
    endQuestions: () => rl.close(),
    log: (line) => console.log(line),
    httpUp: async (url) => { try { await fetch(url, { signal: AbortSignal.timeout(2000) }); return true; } catch { return false; } },
    exec: (cmd, args, opt = {}) => {
      const r = spawnSync(cmd, args, { encoding: 'utf8', stdio: opt.show ? ['ignore', 'inherit', 'inherit'] : 'pipe', windowsHide: true });
      return { code: r.status, stdout: r.stdout ?? '', missing: (r.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT' };
    },
    launch: (file) => detached(file, []),
    // `start` hands the link to Windows, which passes it to Steam. The empty argument is start's window title.
    openUrl: (url) => {
      if (process.platform === 'win32') detached('cmd', ['/c', 'start', '', url]);
      else detached(process.platform === 'darwin' ? 'open' : 'xdg-open', [url]);
    },
    probeConsole: (port) => probeConsole(port),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
    exists: existsSync,
    readText: (path) => { try { return readFileSync(path, 'utf8'); } catch { return null; } },
    writeText: (path, text) => writeFileSync(path, text),
    gameRunning: () => {
      if (process.platform !== 'win32') return null;
      const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq deadlock.exe', '/NH', '/FO', 'CSV'], { encoding: 'utf8', windowsHide: true });
      return r.status === 0 ? /"deadlock\.exe"/i.test(r.stdout ?? '') : null;
    },
    platform: process.platform,
    home: homedir(),
  };
}

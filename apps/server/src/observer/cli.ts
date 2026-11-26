import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readRecording, type ReadStats } from '../live/recording.js';
import { analyzeLines, formatAnalysis, parseAnchor, parseProbeLog, type Anchor } from './analyze.js';
import { runProbe } from './probe.js';
import { DEFAULT_PROFILE, loadProfile } from './profiles.js';
import { runRecord } from './record.js';
import { formatReplay, replayRecording } from './replay.js';
import { runSpectate } from './spectate.js';
import { runStart, systemDeps, systemSteamReader } from './start.js';
import { pcAccounts } from './steam.js';

/**
 * Smart Observer tools. Run from the repo root (or double-click observer.cmd for `start`):
 *   npm run observer -- start
 *   npm run observer -- record  --match <deadlock match id>
 *   npm run observer -- probe   --port 2121
 *   npm run observer -- analyze recordings/<file>.ndjson.gz --probe recordings/<probe>.ndjson
 *   npm run observer -- replay  recordings/<file>.ndjson.gz
 *   npm run observer -- spectate --match <deadlock match id> --port 2121
 * See docs/OBSERVER_TEST_KIT.md and docs/OBSERVER.md.
 */
const HELP = `Smart Observer tools. See docs/OBSERVER_TEST_KIT.md (Phase 0) and docs/OBSERVER.md (director).

  start   [--settings <file>]
      The easy way: checks live-events (starts its Docker container if needed) and Deadlock's
      console (offers to start Deadlock through Steam with it), asks for the match, then runs
      spectate. Settings are kept in observer-settings.json at the repo root. observer.cmd at the
      repo root runs this on a double-click.

  record  --match <id> | --broadcast-url <url>
          [--live-events <url>] [--api <url>] [--out <dir>] [--label <name>]
          [--entities <comma list>] [--no-sync] [--max-reconnects <n>]
      Saves every live-events event verbatim to <out>/<label>-<stamp>.ndjson.gz and prints the
      "playcast" line for the observer client. Env: LIVE_EVENTS_URL, DEADLOCK_API_URL, DEADLOCK_API_KEY.

  probe   --port <netcon port> | --tail <path to console.log>
          [--host 127.0.0.1] [--out <dir>] [--from-start] [--allow-remote]
      Logs the observer client's console with timestamps, sends typed commands (netcon only),
      records marks and spec_player slot walks. Type :help inside for commands.

  analyze <recording.ndjson.gz> [--probe <probe.ndjson>] [--anchor name@<ISO time>=<mm:ss>]...
          [--window <sec>] [--json] [--out <file>]
      Prints the gate evidence: events, naming, timing, players and slots, kills, objectives,
      combat log, and the lead of telemetry over the observer picture.

  replay  <recording.ndjson.gz> [--profile <profile.json>] [--no-log] [--max-log <n>] [--json] [--out <file>]
      Shadow mode on a recording: runs the director on the recorded telemetry and prints its
      decisions (who it would show and why) and metrics (kill coverage, switches/min, hold time).
      Sends no camera commands. The default profile's numbers are untuned placeholders.

  spectate --match <id> | --broadcast-url <url>   --port <netcon port> (omit for a dry run)
          [--live-events <url>] [--api <url>] [--host 127.0.0.1] [--allow-remote]
          [--target slot|name] [--slot-offset <n>] [--lead <sec>] [--anticipation <sec>]
          [--playcast] [--no-tv-debug] [--profile <profile.json>] [--out <dir>] [--label <name>]
      The standalone spectator: runs the director on live telemetry and moves the observer
      client's camera with spec_player over netcon, timed to the client's picture. Needs only
      live-events and the client (no PUG server). Saves the telemetry and a console log.
      Keys inside: Enter when a kill appears on screen, :pause, :resume, :take, :help.`;

const base = process.env.INIT_CWD ?? process.cwd();
const userPath = (p: string) => resolve(base, p);
const env = (k: string) => (process.env[k]?.trim() ? process.env[k]!.trim() : undefined);

function loadDotEnv() {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const p of [resolve(base, '.env'), resolve(here, '../../../../.env')]) {
    if (!existsSync(p)) continue;
    try { process.loadEnvFile(p); } catch { /* malformed .env: rely on the real environment */ }
    return;
  }
}

function stopSignal(): AbortSignal {
  const ac = new AbortController();
  let count = 0;
  process.on('SIGINT', () => {
    if (++count > 1) process.exit(130);
    console.log('\nStopping… (Ctrl+C again to force)');
    ac.abort();
  });
  return ac.signal;
}

async function record(args: string[]) {
  const { values } = parseArgs({ args, options: {
    match: { type: 'string' }, 'broadcast-url': { type: 'string' }, 'live-events': { type: 'string' }, api: { type: 'string' },
    out: { type: 'string' }, label: { type: 'string' }, entities: { type: 'string' }, 'no-sync': { type: 'boolean' }, 'max-reconnects': { type: 'string' },
  } });
  const liveEventsUrl = values['live-events'] ?? env('LIVE_EVENTS_URL');
  if (!liveEventsUrl) throw new Error('No live-events URL. Pass --live-events http://localhost:3000 or set LIVE_EVENTS_URL (docker compose --profile live up -d live-events).');
  if (!values.match && !values['broadcast-url']) throw new Error('Give --match <deadlock match id> or --broadcast-url <url>.');
  const result = await runRecord({
    matchId: values.match, broadcastUrl: values['broadcast-url'], liveEventsUrl,
    apiUrl: values.api ?? env('DEADLOCK_API_URL') ?? 'https://api.deadlock-api.com', apiKey: env('DEADLOCK_API_KEY'),
    outDir: userPath(values.out ?? 'recordings'), label: values.label, entities: values.entities,
    syncPoll: !values['no-sync'], maxReconnects: Number(values['max-reconnects'] ?? 20), signal: stopSignal(),
  });
  console.log(`Next: npm run observer -- analyze "${result.path}"`);
}

async function probe(args: string[]) {
  const { values } = parseArgs({ args, options: {
    port: { type: 'string' }, tail: { type: 'string' }, host: { type: 'string' }, out: { type: 'string' }, label: { type: 'string' },
    'from-start': { type: 'boolean' }, 'allow-remote': { type: 'boolean' },
  } });
  const port = values.port === undefined ? null : Number(values.port);
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('--port must be 1-65535');
  const { path } = await runProbe({
    host: values.host ?? '127.0.0.1', port, tail: values.tail ? userPath(values.tail) : null, fromStart: !!values['from-start'],
    outDir: userPath(values.out ?? 'recordings'), label: values.label, allowRemote: !!values['allow-remote'],
  });
  console.log(`Next: npm run observer -- analyze <recording> --probe "${path}"`);
  process.exit(0);
}

async function analyze(args: string[]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    probe: { type: 'string' }, anchor: { type: 'string', multiple: true }, window: { type: 'string' }, json: { type: 'boolean' }, out: { type: 'string' },
  } });
  const file = positionals[0];
  if (!file) throw new Error('Usage: analyze <recording.ndjson.gz> [--probe <probe.ndjson>] [--anchor name@<ISO>=<mm:ss>]');
  const anchors: Anchor[] = [];
  for (const a of values.anchor ?? []) {
    const p = parseAnchor(a);
    if (!p) throw new Error(`Bad --anchor "${a}". Format: name@2026-11-26T20:15:03.2+06:00=12:34`);
    anchors.push(p);
  }
  const probeLines = values.probe ? parseProbeLog(readFileSync(userPath(values.probe), 'utf8')) : undefined;
  const stats: ReadStats = { lines: 0, malformed: 0, truncated: false };
  const result = await analyzeLines(readRecording(userPath(file), stats), { anchors, probe: probeLines, markWindowSec: values.window ? Number(values.window) : undefined });
  const fileNote = `File: ${stats.lines} lines, ${stats.malformed} malformed${stats.truncated ? ', TRUNCATED (recorder did not exit cleanly; data up to the last flush is included)' : ''}.`;
  const text = values.json ? JSON.stringify({ file: stats, ...result }, null, 2) : `${formatAnalysis(result, file)}\n\n${fileNote}\n`;
  if (values.out) { writeFileSync(userPath(values.out), text); console.log(`Wrote ${userPath(values.out)}`); }
  else console.log(text);
}

async function replay(args: string[]) {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: {
    profile: { type: 'string' }, 'no-log': { type: 'boolean' }, 'max-log': { type: 'string' }, json: { type: 'boolean' }, out: { type: 'string' },
  } });
  const file = positionals[0];
  if (!file) throw new Error('Usage: replay <recording.ndjson.gz> [--profile <profile.json>]');
  const profile = values.profile ? loadProfile(userPath(values.profile)) : DEFAULT_PROFILE;
  const stats: ReadStats = { lines: 0, malformed: 0, truncated: false };
  const result = await replayRecording(readRecording(userPath(file), stats), profile);
  const fileNote = `File: ${stats.lines} lines, ${stats.malformed} malformed${stats.truncated ? ', TRUNCATED (data up to the last flush is included)' : ''}.`;
  const maxLog = values['max-log'] ? Number(values['max-log']) : undefined;
  const text = values.json
    ? JSON.stringify({ file: stats, ...result }, null, 2)
    : `${formatReplay(result, file, { log: values['no-log'] ? 'none' : 'switches', maxLog })}

${fileNote}
`;
  if (values.out) { writeFileSync(userPath(values.out), text); console.log(`Wrote ${userPath(values.out)}`); }
  else console.log(text);
}

async function spectate(args: string[]) {
  const { values } = parseArgs({ args, options: {
    match: { type: 'string' }, 'broadcast-url': { type: 'string' }, 'live-events': { type: 'string' }, api: { type: 'string' },
    port: { type: 'string' }, host: { type: 'string' }, 'allow-remote': { type: 'boolean' },
    target: { type: 'string' }, 'slot-offset': { type: 'string' }, lead: { type: 'string' }, anticipation: { type: 'string' },
    playcast: { type: 'boolean' }, 'no-tv-debug': { type: 'boolean' }, profile: { type: 'string' },
    out: { type: 'string' }, label: { type: 'string' }, entities: { type: 'string' }, 'max-reconnects': { type: 'string' },
  } });
  const liveEventsUrl = values['live-events'] ?? env('LIVE_EVENTS_URL');
  if (!liveEventsUrl) throw new Error('No live-events URL. Pass --live-events http://localhost:3000 or set LIVE_EVENTS_URL (docker compose --profile live up -d live-events).');
  if (!values.match && !values['broadcast-url']) throw new Error('Give --match <deadlock match id> or --broadcast-url <url>.');
  const port = values.port === undefined ? null : Number(values.port);
  if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('--port must be 1-65535');
  const num = (name: string, v: string | undefined, fallback: number | null) => {
    if (v === undefined) return fallback;
    const n = Number(v); if (!Number.isFinite(n)) throw new Error(`--${name} must be a number`); return n;
  };
  const target = values.target ?? 'slot';
  if (target !== 'slot' && target !== 'name') throw new Error('--target must be slot or name');
  const offset = num('slot-offset', values['slot-offset'], 0)!;
  if (!Number.isInteger(offset)) throw new Error('--slot-offset must be a whole number');
  const anticipation = num('anticipation', values.anticipation, 1.5)!;
  if (anticipation < 0 || anticipation > 30) throw new Error('--anticipation must be 0-30 seconds');
  const { sent } = await runSpectate({
    stream: {
      matchId: values.match, broadcastUrl: values['broadcast-url'], liveEventsUrl,
      apiUrl: values.api ?? env('DEADLOCK_API_URL') ?? 'https://api.deadlock-api.com', apiKey: env('DEADLOCK_API_KEY'),
      outDir: userPath(values.out ?? 'recordings'), label: values.label, entities: values.entities,
      syncPoll: true, maxReconnects: Number(values['max-reconnects'] ?? 20),
    },
    host: values.host ?? '127.0.0.1', port, allowRemote: !!values['allow-remote'],
    profile: values.profile ? loadProfile(userPath(values.profile)) : DEFAULT_PROFILE,
    targeting: target === 'name' ? { by: 'name' } : { by: 'slot', offset },
    leadSec: num('lead', values.lead, null), anticipationSec: anticipation,
    playcast: !!values.playcast, tvDebug: !values['no-tv-debug'], signal: stopSignal(),
    thisPc: pcAccounts(systemSteamReader()),
  });
  process.exit(sent >= 0 ? 0 : 1);
}

async function start(args: string[]) {
  const { values } = parseArgs({ args, options: { settings: { type: 'string' } } });
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
  const code = await runStart({
    settingsPath: values.settings ? userPath(values.settings) : resolve(repoRoot, 'observer-settings.json'),
    deps: systemDeps(), spectate: runSpectate, signal: stopSignal(),
    apiUrl: env('DEADLOCK_API_URL') ?? 'https://api.deadlock-api.com', apiKey: env('DEADLOCK_API_KEY'),
  });
  process.exit(code);
}

async function main() {
  loadDotEnv();
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case 'record': return record(rest);
    case 'probe': return probe(rest);
    case 'analyze': return analyze(rest);
    case 'replay': return replay(rest);
    case 'spectate': return spectate(rest);
    case 'start': return start(rest);
    case undefined: case 'help': case '--help': case '-h': console.log(HELP); return;
    default: console.error(`Unknown command "${cmd}".\n\n${HELP}`); process.exitCode = 1;
  }
}

main().catch((e: unknown) => { console.error(`Error: ${(e as Error).message}`); process.exitCode = 1; });

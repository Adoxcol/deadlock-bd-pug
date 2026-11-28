import { renameSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { parseEntityEventName } from '../live/normalize.js';
import { gameClock } from './analyze.js';
import { SpectatorAgent, type AgentLink, type AgentNote, type Picture } from './agent.js';
import { TOPBAR_COMMAND, type Targeting } from './camera.js';
import { CUT_KEY, KEYBINDS_CFG, keyFor, writeCut } from './keybinds.js';
import { formatReplay, heroName } from './replay.js';
import { NetconLink, type NetconState } from './netcon.js';
import { ProbeLog } from './probe.js';
import type { DirectorConfig } from './profiles.js';
import { runRecord, type RecordOptions } from './record.js';
import { sameAccount, type PcAccounts } from './steam.js';
import { PlaybackClock, type BroadcastGap } from './sync.js';

/**
 * `observer spectate`: the Smart Observer as a standalone spectator. Run it on the observer PC next to a Deadlock
 * client that a human or a bot account has joined as a spectator (or that plays the broadcast with `playcast`).
 *
 *   live-events (SSE) ──► recorder ──► director ──► sync queue ──► camera command over netcon ──► observer client
 *
 * It needs no PUG server, database or Redis: only live-events and the client's console. Every run also saves the raw
 * telemetry (like `observer record`) and a console log in the probe's format, so `observer analyze --probe` can
 * measure the picture delay afterwards and `observer replay` can tune the director on the same match.
 */
export interface SpectateOptions {
  stream: Omit<RecordOptions, 'onEvent' | 'onBroadcastUrl' | 'onSync' | 'log' | 'tool' | 'signal'>;
  host: string;
  /** netcon port; null is a dry run with no client (commands are printed, never sent). */
  port: number | null;
  allowRemote: boolean;
  profile: DirectorConfig;
  targeting: Targeting;
  leadSec: number | null;
  anticipationSec: number;
  /** Send `playcast "<url>"` once the console answers (for a client that watches the broadcast). */
  playcast: boolean;
  /**
   * Where the client's (or, in a dry run, the person's) picture comes from: the broadcast or a lobby spectator slot
   * (agent.ts). Cuts are held while telemetry trails it. Unset: the broadcast with `playcast`, otherwise unknown.
   */
  picture?: Picture | null;
  /** Send `tv_debug 1` so the client may print its playback tick (unverified), which makes sync automatic. */
  tvDebug: boolean;
  signal?: AbortSignal;
  input?: NodeJS.ReadableStream;
  log?: (line: string) => void;
  /** Called when the operator corrects the targeting (:offset, :target); may return where it was kept. */
  onTargeting?: (t: Targeting) => string | void;
  /**
   * This PC's Steam accounts. The spectator shows and sends nothing until the match's opening roster has been checked, and
   * stops for good if one of them is a player in the match: it never gives a player live information about their own match.
   */
  thisPc?: PcAccounts;
  /** Dry runs only: observer_cut.cfg in Deadlock's cfg folder, rewritten with each cut for the numpad + key (keybinds.ts). */
  cutCfg?: string | null;
}

export interface SpectateResult {
  recording: string;
  consoleLog: string;
  sent: number;
  /** `operator`: :quit. `signal`: stopped from outside (Ctrl+C, or the launcher). `stream`: the telemetry ended. `refused`: this PC plays in the match. */
  stoppedBy: 'operator' | 'signal' | 'stream' | 'refused';
}

/** The teams that play: Amber (2) and Sapphire (3). A controller on any other team (a lobby spectator) doesn't play. */
const PLAYING_TEAMS = new Set([2, 3]);

interface SeenController { id: unknown; name: string | null; team: number | null; since: number | null; noted: boolean }

export type GuardVerdict =
  /** `player`: on a playing team. `unknown team`: telemetry gave no team for two game seconds, so it may play. */
  | { verdict: 'refuse'; who: string; why: 'player' | 'unknown team' }
  /** This PC's account is in the match on a team that doesn't play (said once per controller). */
  | { verdict: 'spectator'; who: string; team: number }
  | { verdict: 'pass' };

/**
 * Watches a match's player controllers for this PC's Steam accounts. It passes once two game seconds of telemetry (the
 * opening roster) went by with players seen and none of them this PC's playing, and still refuses a later match (a
 * reconnect). The telemetry's `steam_id` decides when present; the Steam name only when it isn't. A controller of this PC on
 * Amber or Sapphire is refused at once; on another team (a lobby spectator slot) it's noted and allowed; with no team for
 * two game seconds it's refused, since it may play. A false match only stops the run.
 */
export class PlayerGuard {
  passed = false;
  /** Once refused, it stays refused. */
  refused = false;
  private firstTick: number | null = null;
  private players = 0;
  private seen = new Map<string, SeenController>();

  constructor(private pc: PcAccounts, private settleTicks = 128) {}

  private ours(c: SeenController): boolean {
    return c.id !== undefined && c.id !== null && c.id !== ''
      ? this.pc.ids.some((o) => sameAccount(c.id, o))
      : c.name !== null && this.pc.names.includes(c.name);
  }

  event(name: string, data: Record<string, unknown>): GuardVerdict | null {
    if (this.refused) return null;
    const tick = typeof data.tick === 'number' ? data.tick : typeof data.game_time === 'number' ? data.game_time * 64 : null;
    let note: GuardVerdict | null = null;
    const ent = parseEntityEventName(name);
    if (ent?.type === 'player_controller') {
      const key = typeof data.entity_index === 'number' ? `#${data.entity_index}` : `${String(data.steam_id ?? '')}|${String(data.steam_name ?? '')}`;
      if (ent.delta === 'deleted' || ent.delta === 'left') { this.seen.delete(key); return null; }
      let c = this.seen.get(key);
      if (!c) { c = { id: undefined, name: null, team: null, since: null, noted: false }; this.seen.set(key, c); this.players++; }
      if (data.steam_id !== undefined && data.steam_id !== null && data.steam_id !== '') c.id = data.steam_id;
      if (typeof data.steam_name === 'string') c.name = data.steam_name;
      if (typeof data.team === 'number') c.team = data.team;
      if (this.ours(c)) {
        const who = c.name ?? String(c.id);
        if (c.team !== null && PLAYING_TEAMS.has(c.team)) { this.refused = true; return { verdict: 'refuse', who, why: 'player' }; }
        if (c.team !== null && !c.noted) { c.noted = true; note = { verdict: 'spectator', who, team: c.team }; }
      }
    }
    if (tick === null) return note;
    let pending = false;
    for (const c of this.seen.values()) {
      if (c.team !== null || !this.ours(c)) continue;
      c.since ??= tick;
      if (tick - c.since >= this.settleTicks) { this.refused = true; return { verdict: 'refuse', who: c.name ?? String(c.id), why: 'unknown team' }; }
      pending = true;
    }
    if (this.passed || note) return note;
    this.firstTick ??= tick;
    if (this.players > 0 && !pending && tick - this.firstTick >= this.settleTicks) { this.passed = true; return { verdict: 'pass' }; }
    return null;
  }
}

export const SPECTATE_KEYS = `Keys (type, then Enter):
  <Enter>              a kill just appeared on the observer screen (measures the picture delay)
  :pause / :resume     take the camera yourself / hand it back
  :take <slot|name>    show this hero until :release      :lock / :unlock   keep the current hero
  :release             back to the director                :lead <sec>       set the picture delay by hand
  :offset <n>          the camera shows the wrong player? shift the slot number (e.g. :offset 1 or :offset -1)
  :target topbar|slot|name   how a hero is named: top bar place, spec_player slot, or spec_player "name"
  :watch broadcast|lobby     where the picture comes from: the broadcast (playcast, Watch tab) or a lobby spectator slot
  :status   :roster    :playcast    !<console command>     :quit (or Ctrl+C)`;

const pictureText = (p: Picture | null) => (p === 'broadcast' ? 'the broadcast (playcast or the Watch tab)' : p === 'lobby' ? 'a lobby spectator slot' : 'not said (:watch broadcast or :watch lobby)');

const targetingText = (t: Targeting) => {
  if (t.by === 'name') return 'spec_player "<player name>"';
  const slot = `<player_slot${t.offset ? ` ${t.offset > 0 ? '+' : '−'} ${Math.abs(t.offset)}` : ''}>`;
  return t.by === 'topbar' ? `${TOPBAR_COMMAND} ${slot} (the Nth hero on the top bar)` : `spec_player ${slot}`;
};
const wall = (ms = Date.now()) => new Date(ms).toISOString().slice(11, 21);
const secs = (s: number | null | undefined) => (s === null || s === undefined ? '?' : `${s.toFixed(1)} s`);

/** How far telemetry trails the broadcast, for :status and the status line. */
export function gapText(g: BroadcastGap): string {
  const join = g.joinSec >= 0 ? `${secs(g.joinSec)} behind` : `${secs(-g.joinSec)} ahead of`;
  return `telemetry ${join} where the broadcast starts a viewer${g.newestSec === null ? '' : `, ${secs(Math.max(0, g.newestSec))} behind its newest tick`}`;
}

/**
 * What a dry run prints for a command: with the numpad key that observer.cfg binds to it, for a person to press. With
 * `cutKey`, observer_cut.cfg holds the command, so the one cut key works for any command, a name included.
 */
export function dryRunLine(command: string, cutKey = false): string {
  const key = keyFor(command);
  const press = cutKey ? `${CUT_KEY.label}${key ? ` (or ${key.label})` : ''}` : key?.label;
  return `DRY RUN, not sent: ${command}${press ? `   → press ${press}` : ''}`;
}

/** A link for dry runs: prints what it would send, and puts it in observer_cut.cfg when there is one. */
class DryLink implements AgentLink {
  readonly verified = true;
  constructor(private log: (s: string) => void, private cut: ((command: string) => boolean) | null) {}
  send(command: string) {
    const written = this.cut ? this.cut(command) : false;
    this.log(`${wall()}  ${dryRunLine(command, written)}`);
    return true;
  }
}

/** Rewrites observer_cut.cfg at `path`; false when it couldn't be written. */
const cutWriter = (path: string) => (command: string | null) => {
  try { writeCut(path, command, { writeText: (p, t) => writeFileSync(p, t), rename: renameSync }); return true; } catch { return false; }
};

export async function runSpectate(o: SpectateOptions): Promise<SpectateResult> {
  const log = o.log ?? ((s: string) => console.log(s));
  const stop = new AbortController();
  o.signal?.addEventListener('abort', () => stop.abort(), { once: true });
  const dry = o.port === null;
  const clog = new ProbeLog(o.stream.outDir, `${o.stream.label ?? (o.stream.matchId ? `match-${o.stream.matchId}` : 'broadcast')}-console`);

  let broadcastUrl: string | null = o.stream.broadcastUrl ?? null;
  let playcastSent = false;
  let link: NetconLink | null = null;
  const sendRaw = (cmd: string) => (link ? link.send(cmd) : false);
  const playcast = () => {
    if (!broadcastUrl) {
      log(`${wall()}  No broadcast address (the deadlock-api lookup failed, see [stream] above), so the client can't be told to playcast.\n`
        + '             Watch the match in the client yourself (join as a spectator), or add DEADLOCK_API_KEY to .env and start again.');
      return;
    }
    if (sendRaw(`playcast "${broadcastUrl}"`)) {
      playcastSent = true; log(`${wall()}  sent playcast for ${broadcastUrl}`);
      // The client now plays the broadcast, whatever it showed before.
      if (agent.picture !== 'broadcast') { agent.setPicture('broadcast'); log(`${wall()}  picture: ${pictureText('broadcast')}`); }
    } else if (!dry) log(`${wall()}  playcast not sent: ${notOpen()}`);
  };
  const notOpen = () => (link ? "the console hasn't answered its check" : 'the console opens once the roster check passes');

  const label = (controller: number) => {
    const r = agent.hero(controller);
    return r ? `${r.name ?? `controller ${controller}`} (${heroName(r.heroId)}, ${r.team === 2 ? 'Amber' : r.team === 3 ? 'Sapphire' : `team ${r.team}`}, slot ${r.slot ?? '?'})` : `controller ${controller}`;
  };
  const onNote = (n: AgentNote) => {
    if (n.kind === 'sent') {
      clog.write('cmd', n.command);
      // A take isn't timed to the picture, so how far ahead it went says nothing.
      const late = n.lateSec === null || n.decision.mode === 'manual' ? '' : n.lateSec > 0 ? `, ${secs(n.lateSec)} after the action reached the picture` : `, ${secs(-n.lateSec)} ahead of the picture`;
      log(`${wall(n.at)}  ${gameClock(n.decision.time)}  ON AIR  ${label(n.controller)}  ${n.decision.mode} · ${n.decision.why}  → ${n.command}${late}`);
    } else if (n.kind === 'hold') {
      log(`${wall(n.at)}  HOLDING (${n.hold.reason}): ${n.hold.note}`);
      // The cut key mustn't cut to a target the director has stopped standing behind (it's written again on DRIVING).
      cut?.(null);
    } else if (n.kind === 'driving') log(`${wall(n.at)}  DRIVING the camera`);
    else { clog.write('info', `${n.problem}: ${n.line}`); log(`${wall(n.at)}  console: ${n.problem}: ${n.line}`); }
  };

  const cut = dry && o.cutCfg ? cutWriter(o.cutCfg) : null;
  // A cut left from an earlier match would show the wrong player.
  cut?.(null);
  const agentLink: AgentLink = dry ? new DryLink(log, cut) : { get verified() { return link?.verified ?? false; }, send: (c) => sendRaw(c) };
  const agent = new SpectatorAgent({
    profile: o.profile, link: agentLink, targeting: o.targeting, anticipationSec: o.anticipationSec, onNote,
    picture: o.picture ?? (o.playcast ? 'broadcast' : null),
    // A dry run prints each cut as its telemetry arrives; that's an assumption, so the broadcast check still applies.
    clock: new PlaybackClock({ fixedLeadSec: o.leadSec, assumedLeadSec: dry ? 0 : null }),
  });
  const guard = o.thisPc && (o.thisPc.ids.length || o.thisPc.names.length) ? new PlayerGuard(o.thisPc) : null;
  if (guard) agent.gate = { reason: 'roster', note: "checking that none of this PC's Steam accounts plays in this match" };
  let refused: { who: string; why: 'player' | 'unknown team'; afterPass: boolean } | null = null;
  let quitByOperator = false;

  // With a roster check, the client's console is left alone until it passes: nothing reaches a game this PC may play.
  const openConsole = () => {
    if (dry || link) return;
    link = new NetconLink({
      host: o.host, port: o.port!, allowRemote: o.allowRemote,
      onLine: (line, at) => { clog.write('out', line); agent.consoleLine(line, at); },
      onSend: (cmd) => { if (!cmd.startsWith('echo dbd-observer-') && !cmd.startsWith('spec_player') && !cmd.startsWith(TOPBAR_COMMAND)) clog.write('cmd', cmd); },
      onState: (s: NetconState, note) => {
        clog.write('info', `netcon ${s}: ${note}`);
        log(`${wall()}  console ${s}: ${note}`);
        if (s !== 'verified') return;
        if (o.tvDebug) sendRaw('tv_debug 1');
        if (o.playcast && !playcastSent) playcast();
      },
    });
    link.start();
  };
  if (!guard) openConsole();

  log([
    `Smart Observer spectator. Profile "${o.profile.name}"${o.profile.untuned ? ' (UNTUNED: placeholder numbers until tuned on real recordings)' : ''}.`,
    dry
      ? `DRY RUN: no game console, so commands are printed, never sent.${cut
        ? ` Each cut is also written to ${o.cutCfg}: with the numpad binds loaded in the game (type exec observer in its console once), press ${CUT_KEY.label} on each cut.`
        : o.targeting.by === 'topbar' ? ` With the numpad binds loaded in the game (${KEYBINDS_CFG}: type exec observer in its console once), press the key printed with each cut.` : ''}`
      : `Client console: netcon ${o.host}:${o.port}${guard ? ', opened once the roster check passes' : ''}. Commands are held until it answers a check (whether Deadlock opens netcon is gate G3).`,
    `Targeting: ${targetingText(o.targeting)}. Unverified (gate G4): if the camera shows a different player than the one named ON AIR, type :offset 1 (or -1), or :target topbar, slot or name.`,
    guard
      ? `This PC's Steam accounts (${o.thisPc!.names.join(', ') || `${o.thisPc!.ids.length} account(s)`}): nothing is shown or sent until the roster shows none of them plays in this match.`
      : "This PC's Steam accounts weren't found, so nothing checks that this PC isn't playing in the match. Only spectate matches this PC doesn't play.",
    `Picture delay: ${o.leadSec !== null ? `${o.leadSec} s (--lead)` : dry ? 'assumed 0 s (dry run: each cut is printed as its telemetry arrives)' : 'measured from the client\'s playback ticks if it prints them, otherwise press Enter when a kill appears on screen'}. Cuts arrive ${o.anticipationSec} s before the action.`,
    `Picture: ${pictureText(agent.picture)}. ${agent.picture === 'lobby'
      ? "Cuts are held: a lobby spectator slot runs ahead of Valve's broadcast, which telemetry comes from, so each cut would come after the action. :take still works."
      : "Cuts are held while the broadcast's /sync shows telemetry behind where it starts a viewer (each cut would come late)."}`,
    '', SPECTATE_KEYS, '', `Console log: ${clog.path}`,
  ].join('\n'));

  const timer = setInterval(() => agent.tick(), 100);
  const statusTimer = setInterval(() => {
    const s = agent.status();
    log(`${wall()}  [status] ${s.hold ? `holding (${s.hold.reason})` : 'driving'} · on air ${s.onAir ? label(s.onAir.controller) : 'nothing yet'} · picture delay ${s.lead ? `${secs(s.lead.sec)} (${s.lead.source})` : 'unknown'} · telemetry ${s.edge === null ? 'none yet' : gameClock(s.edge)}${s.broadcast ? ` · ${gapText(s.broadcast)}` : ''} · ${s.sent} cuts`);
  }, 30_000);
  const broadcastLine = (g: BroadcastGap | null) => (g
    ? `${gapText(g)} (${g.samples} /sync answer${g.samples === 1 ? '' : 's'})`
    : broadcastUrl && o.stream.syncPoll ? 'no recent /sync answer' : 'not checked (no broadcast address to poll /sync)');

  const status = () => {
    if (agent.gate) return `holding (${agent.gate.reason}): ${agent.gate.note}`;
    const s = agent.status(); const d = s.director;
    return [
      `on air     ${s.onAir ? `${label(s.onAir.controller)} (${s.onAir.command}, ${secs((Date.now() - s.onAir.at) / 1000)} ago)` : 'nothing sent yet'}`,
      `director   ${d ? `${d.mode} · ${d.action} · ${d.why}${d.shot ? ` · wants ${label(d.shot.target)}` : ''}` : 'no decision yet'}`,
      `picture    ${pictureText(s.picture)} · delay ${s.lead ? `${secs(s.lead.sec)} ${s.lead.source === 'assumed' ? '(assumed)' : `from ${s.lead.source} (${s.lead.samples} sample${s.lead.samples === 1 ? '' : 's'})`}` : 'unknown'} · showing ${s.clientTime === null ? '?' : gameClock(s.clientTime)} · telemetry at ${s.edge === null ? '?' : gameClock(s.edge)}`,
      `broadcast  ${broadcastLine(s.broadcast)}`,
      `camera     ${s.hold ? `holding (${s.hold.reason}): ${s.hold.note}` : 'driving'} · ${s.queued} decision(s) waiting for the picture · ${s.sent} cuts sent`,
      `console    ${dry ? 'dry run' : link ? `${link.state}: ${link.note}` : 'not opened until the roster check passes'} · targeting ${targetingText(agent.targeting)}`,
    ].join('\n');
  };
  const roster = () => {
    const rows = agent.run.rosterEntries();
    return rows.length ? rows.map((r) => `  slot ${String(r.slot ?? '?').padStart(2)}  ${(r.name ?? '?').padEnd(20)} ${heroName(r.heroId).padEnd(14)} ${r.team === 2 ? 'Amber' : r.team === 3 ? 'Sapphire' : r.team}`).join('\n') : 'no heroes yet';
  };
  const findHero = (q: string) => {
    const rows = agent.run.rosterEntries();
    if (/^\d+$/.test(q)) return rows.find((r) => r.slot === Number(q));
    const lq = q.toLowerCase();
    return rows.find((r) => r.name?.toLowerCase() === lq) ?? rows.find((r) => r.name?.toLowerCase().includes(lq) || heroName(r.heroId).toLowerCase().includes(lq));
  };

  const rl = createInterface({ input: o.input ?? process.stdin });
  // Closing stdin doesn't stop it, so it can run unattended; :quit and Ctrl+C do.
  rl.on('line', (raw) => {
    const line = raw.trim();
    try {
      // While the roster is being checked (or this PC was found in it), only :quit, :status and :help answer.
      if (agent.gate && !/^:(quit|q|status|help)$/.test(line)) { log(status()); return; }
      if (!line) {
        // Logged either way: `analyze --probe` matches marks afterwards, with all the telemetry in hand.
        const r = agent.mark(); clog.write('mark', 'kill');
        if (r && 'refused' in r) { log(`${wall()}  mark not taken: ${r.refused}`); return; }
        log(r ? `${wall()}  mark: kill at ${gameClock(r.killTime)} is on screen, so the picture is ${secs(r.leadSec)} behind telemetry (now ${secs(agent.clock.lead(Date.now())?.sec)})` : `${wall()}  mark: no kill received in the last 30 s to match it to`);
        return;
      }
      if (line.startsWith('!')) { const cmd = line.slice(1).trim(); log(dry ? 'dry run: no console' : sendRaw(cmd) ? `${wall()}  sent: ${cmd}` : `${wall()}  not sent: ${notOpen()}`); return; }
      if (!line.startsWith(':')) { log('Commands start with ":" (or "!" for a raw console command). :help lists them.'); return; }
      const [cmd, ...args] = line.slice(1).split(/\s+/); const arg = args.join(' ');
      switch (cmd) {
        case 'pause': agent.pause(); break;
        case 'resume': agent.resume(); break;
        case 'lock': case 'unlock': case 'release': agent.command({ kind: cmd as 'lock' | 'unlock' | 'release' }); log(`${wall()}  ${cmd}`); break;
        case 'take': {
          const h = arg ? findHero(arg) : undefined;
          if (!h) { log(`No hero matches "${arg}". :roster lists them.`); break; }
          agent.command({ kind: 'take', target: h.controller }); log(`${wall()}  take: ${label(h.controller)} until :release`); break;
        }
        case 'lead': {
          if (arg === 'auto' || arg === 'off') { agent.setLead(null); log('Picture delay: back to console ticks or Enter marks.'); break; }
          const v = Number(arg);
          if (!arg || !Number.isFinite(v)) { log('usage: :lead <seconds> (or :lead auto)'); break; }
          agent.setLead(v); log(`Picture delay set to ${v} s.`); break;
        }
        case 'offset': case 'target': {
          const cur = agent.targeting;
          const offset = cur.by === 'name' ? 0 : cur.offset;
          const t: Targeting | null = cmd === 'target'
            ? (arg === 'name' ? { by: 'name' } : arg === 'slot' || arg === 'topbar' ? { by: arg, offset } : null)
            // An offset keeps the slot or top bar targeting it corrects (name targeting goes back to slots).
            : (/^[+-]?\d{1,2}$/.test(arg) ? { by: cur.by === 'topbar' ? 'topbar' : 'slot', offset: Number(arg) } : null);
          if (!t) { log(cmd === 'target' ? 'usage: :target topbar  or  :target slot  or  :target name' : 'usage: :offset <whole number>, e.g. :offset 1 or :offset -1'); break; }
          agent.setTargeting(t);
          const kept = o.onTargeting?.(t);
          log(`${wall()}  targeting: ${targetingText(t)}${kept ? ` (${kept})` : ''}`);
          break;
        }
        case 'watch': {
          const p: Picture | null = arg === 'broadcast' || arg === 'lobby' ? arg : null;
          if (!p) { log('usage: :watch broadcast  (playcast or the Watch tab)  or  :watch lobby  (a lobby spectator slot)'); break; }
          agent.setPicture(p); log(`${wall()}  picture: ${pictureText(p)}`); break;
        }
        case 'status': log(status()); break;
        case 'roster': log(guard && !guard.passed ? 'The roster is shown once the check that this PC doesn\'t play in the match passes.' : roster()); break;
        case 'playcast': playcast(); break;
        case 'help': log(SPECTATE_KEYS); break;
        case 'quit': case 'q': quitByOperator = true; stop.abort(); break;
        default: log(`Unknown command :${cmd ?? ''}. :help lists them.`);
      }
    } catch (e) { log(`${wall()}  ${(e as Error).message}`); }
  });

  let recording = '';
  try {
    const r = await runRecord({
      ...o.stream, tool: 'observer spectate', signal: stop.signal,
      log: (s) => log(s.split('\n').map((l) => (l ? `[stream] ${l}` : l)).join('\n')),
      onEvent: (name, data, at) => {
        if (refused) return;
        const g = guard?.event(name, data);
        if (g?.verdict === 'refuse') {
          refused = { who: g.who, why: g.why, afterPass: guard!.passed };
          agent.gate = { reason: 'roster', note: 'this PC plays in this match' };
          stop.abort();
          return;
        }
        if (g?.verdict === 'spectator') log(`${wall(at)}  "${g.who}", a Steam account that uses this PC, is in this match on team ${g.team}, which doesn't play (a spectator slot). Allowed.`);
        if (g?.verdict === 'pass') {
          agent.gate = null; log(`${wall(at)}  roster checked: none of this PC's Steam accounts plays in this match.`);
          openConsole();
        }
        agent.event(name, data, at);
      },
      onBroadcastUrl: (url) => { broadcastUrl = url; if (o.playcast && link?.verified && !playcastSent) playcast(); },
      onSync: (body, at) => agent.clock.broadcastSync(body, at),
    });
    recording = r.path;
  } finally {
    // `link` is set in a callback, which TypeScript's narrowing doesn't see.
    clearInterval(timer); clearInterval(statusTimer); rl.close(); (link as NetconLink | null)?.stop();
    // Nothing of this match stays behind the cut key (a roster refusal included).
    cut?.(null);
    agent.run.finish();
    await clog.close();
  }
  if (refused) {
    const r = refused as { who: string; why: 'player' | 'unknown team'; afterPass: boolean };
    log(r.why === 'player'
      ? `\nSTOPPED: "${r.who}", a Steam account that uses this PC, is a player in this match. The spectator never runs for a match`
      : `\nSTOPPED: "${r.who}", a Steam account that uses this PC, is in this match and telemetry didn't say its team, so it may play. The spectator never runs for a match`);
    log(`this PC plays in, so a player can't get live information about their own match. ${r.afterPass ? 'They joined after the start; the spectator stopped then.' : 'Nothing was shown or sent.'}`);
    return { recording, consoleLog: clog.path, sent: agent.sent, stoppedBy: 'refused' };
  }
  const stoppedBy: SpectateResult['stoppedBy'] = quitByOperator ? 'operator' : o.signal?.aborted ? 'signal' : 'stream';
  const result = agent.run.result();
  log(`\n${formatReplay(result, recording, { log: 'none', heading: ['SPECTATOR RUN', "The director's decisions on this run's telemetry, operator takes included. Coverage is judged at telemetry time; the client got each cut later, when its picture caught up (times in the console log)."] })}`);
  log(`\n${agent.sent} camera cuts sent${dry ? ' (dry run: none really sent)' : ''}.`);
  log(`Telemetry: ${recording}\nConsole log: ${clog.path}\nPicture delay report: npm run observer -- analyze "${recording}" --probe "${clog.path}"`);
  return { recording, consoleLog: clog.path, sent: agent.sent, stoppedBy };
}

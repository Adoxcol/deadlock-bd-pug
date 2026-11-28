# Smart Observer director

The director decides **who the spectator camera should show and why**. It runs in three places:

- on recorded telemetry (replay, §1), to test and tune it;
- live on every match the server tracks (shadow mode, §6, with a staff console). This sends no camera commands;
- as a **standalone spectator** (§7): a command-line agent on the observer PC that moves a real spectator client's camera with
  `citadel_spectate_topbar_player` (or `spec_player`). It needs only live-events and the client, not the PUG server.

Background and the reasoning behind the design: [SMART_OBSERVER_FEASIBILITY.md](SMART_OBSERVER_FEASIBILITY.md) §6–§7.
Recording real matches: [OBSERVER_TEST_KIT.md](OBSERVER_TEST_KIT.md).

> **The default profile is untuned.** Every radius, weight and threshold in `profiles.ts` is a placeholder chosen so the engine runs.
> None has been measured on a real match. Replay output says so at the top. Read its numbers as a test of the engine, not of the camera,
> until the profile has been tuned on real recordings (§5).

---

## 1. Try it

```powershell
npm run observer -- replay recordings/<recording>.ndjson.gz
```

| Option | Effect |
|---|---|
| `--profile <file.json>` | Overrides the default profile (§4) |
| `--no-log` / `--max-log <n>` | Hide or shorten the decision log |
| `--json` | Everything (decisions with every score term, segments, kill checks, metrics) as JSON |
| `--out <file>` | Write to a file instead of the terminal |

Any recording from `record`, or from the server with `LIVE_RECORD_DIR` set, works. A recording without hero positions makes the
director stay suspended, and the report says so.

**Privacy:** the report names players and shows who was about to die where. Treat it like the recording: staff only.

---

## 2. How it works

```
live-events payloads (recording or LiveManager)
  └─ frames.ts       WorldModel: heroes, objectives, kills → WorldFrame at 10 steps per game second
      └─ engagements.ts  union-find fights + stable ids across frames
          └─ scoring.ts      explainable score per fight; ambient ranking when nobody fights
              └─ director.ts     step(state, frame, profile, commands) → { state, decision }   (pure, deterministic)
                  └─ camera.ts       CameraController: NullController (shadow) only, for now
run.ts                   ShadowRun: feeds events in one at a time, steps the director, keeps log, segments and kill checks
replay.ts + metrics.ts   a ShadowRun over a recording, report decisions and metrics
service.ts               a ShadowRun per live match (LiveManager listener), staff-only topic and commands (§6)
access.ts                who may see a match's observer data (§6)
profiles.ts              default profile (placeholders) and validated overrides
```

Replay and the live service share `run.ts`, so a recording of a match replays to the same decisions the live service made. The two
exceptions: operator commands (live only) and the wall-clock staleness check (§6).

**Time** is game time (`game_time`). An event without it gets `tick / 64` plus the last tick/game-time offset (64 ticks per second is
the interval upstream reads from the demo's server info). The director steps once all events of a tick have arrived, at most 10 times
per game second. Decisions are stamped with game time and tick, so a later sync layer can schedule them against the observer client's
playback (gate G5).

**Stream start (seen November 2026, current live-events image).** Each stream opens with a bare `tick_end` at tick 0, game time 0,
wherever the match is. Then the first tick or two carry raw `tick / 64` as their game time (24:04 on a match whose clock read 22:00),
and only then the real clock. `StreamStartFix` (`frames.ts`) passes the tick-0 marker on without its tick and time, holds those first
ticks, and times them back from the first real clock. It does this again at each reconnect. Without it the director froze on
the raw time for minutes, and replays counted from 0:00.

**World model** (`frames.ts`). Uses only fields the stream provides; anything missing stays null:

| Signal | Source |
|---|---|
| Position, velocity | `player_pawn` `position`; velocity is an EMA (`velocityTauSec`), reset on jumps faster than `teleportSpeed` |
| Health ratio | `player_pawn` `health` / `max_health` |
| Damage taken | Health drops, in a window that halves every `damageHalfLifeSec` |
| Damage dealt | Rises in the controller's cumulative `hero_damage`, same window |
| Alive | Health > 0; `hero_killed` marks the victim dead; a respawn counts only `respawnGuardSec` after the death |
| Slot, name, team | `player_controller` `player_slot`, `steam_name`, `team` (teams 2 and 3 only) |
| Objectives | The entity types listed in `analyze.ts` (`OBJECTIVE_TYPES`): health drops near a fight |
| Kills | `hero_killed`; pawn indices resolved to players through the pawn's `controller` field or the controller's `pawn` |

**Engagements** (`engagements.ts`). Opposing heroes within `engageRadius` are fighting. So are opposing heroes within `fireRadius` while
either is under fire (has lost `underFireRatio` of its max health over the damage window), because Deadlock fights happen at gun range;
the damage source isn't known, so this can also catch trooper damage. Within `threatRadius`, heroes count if they are
closing at `minClosingSpeed` or faster with a time-to-contact up to `ttcMaxSec` (an *imminent* fight). Allies within `supportRadius` join.
Groups with both teams are engagements. Each keeps its id while its membership overlaps, and for `engagementGraceSec` if it flickers out.

**Score** (`scoring.ts`). Every term is 0–1, multiplied by its weight and the phase factor, and kept for the explanation:

| Term | Meaning |
|---|---|
| intensity | Health bars lost in the fight over the damage window, saturating (`intensityScale`) |
| killThreat | Highest (1 − health ratio) × pressure of any member. Pressure: enemies within the engage radius (`pressureEnemies` = full), or damage coming in. The best predictor of the next kill |
| size | log₂(1 + heroes) / log₂(13), so a 6v6 beats a 1v1 without being worth six times as much |
| objective | Weighted (`objectiveWeights`) objective damage within `objectiveRadius`. Which in-game objective each entity type is hasn't been verified |
| anticipation | For an imminent fight: 1 − ttc / `ttcMaxSec`. 0.8 for a gank (two or more enemies converging on a hero with no ally near) |
| momentum | Rise of the rest of the score over `momentumWindowSec` |

Phase (early, mid, late at `phaseStartsMin`) only changes weights. The fight's **focus** is its hero most likely to be in the next kill
(highest kill threat; pressure counts enemies within the engage radius, or within `fireRadius` while the hero is under fire), else a gank target, else the most involved hero. The **shot kind** is a recommendation: POV when each side has
at most 2 heroes, chase for bigger fights, overhead from `overheadMinHeroes` heroes or a wide spread. When nobody fights, heroes are
ranked for **ambient** mode by enemy proximity, low health, souls and objective damage nearby (`ambientWeights`).

**Switching** (`director.ts`), in priority order:

| Rule | Why code | Setting |
|---|---|---|
| Stale telemetry or no hero to show: suspend automation, never guess | `telemetry-stale`, `no-heroes` | `world.staleSec` |
| Operator take: show that hero until released | `manual` | command `take` / `release` |
| The hero on camera died: stay on the death, then follow the killer | `death-hold`, `kill-followup` | `deathHoldSec` |
| Operator lock: keep the target | `locked` | command `lock` / `unlock` |
| Game paused: hold | `paused` | |
| Never stay on a dead or vanished hero | `target-dead`, `target-lost` | |
| The target walked out of the fight being shown: stay with the fight | `refocus` | |
| Never leave a fight whose kill threat is high (pre-kill lock) | `pre-kill-lock` | `lockThreat` |
| No switch right after a switch | `cooldown` | `cooldownSec` |
| Emergency: a kill is imminent elsewhere and the current shot is calm | `emergency` | `emergencyThreat`, `calmScore` |
| Minimum hold (longer in ambient) | `min-hold` | `minHoldSec`, `ambientMinHoldSec` |
| Ambient rotation | `ambient-rotate` | `ambientMaxHoldSec` |
| A challenger must beat the current score + `continuityBonus` by `hysteresis`, for `confirmSec` | `confirming`, `better-shot` | |
| A target shown in the last `pingPongWindowSec` loses `pingPongPenalty` of its score | | |

A fight that reaches the hero on camera is adopted without a cut. A shot-kind change on the same hero is a `reframe`, at most every
`reframeHoldSec`. Modes: `ambient`, `imminent`, `engaged`, `objective` (objective is the largest term), `aftermath` (after a death or the
end of the fight on camera, `aftermathSec`), `manual`, `degraded`.

---

## 3. Reading a replay report

| Metric | Meaning |
|---|---|
| Kill coverage, on camera | Victim or killer was the hero on camera when the kill happened |
| Kill coverage, in the fight | …or the victim was in the fight on camera |
| Anticipation | For covered kills: how long the camera had been on that hero before the kill |
| Switches/min, hold per target | Pace of the cutting; holds exclude suspended stretches |
| Time by mode | Share of game time per mode |
| Suspended | Time with automation off (stale telemetry, no positions) |

Kills whose victim can't be tied to a hero are listed separately and not counted. These metrics compare the camera with the telemetry;
they don't measure what viewers think. That needs human review of the same match.

The decision log lists every switch, reframe and suspension with the reason, the fight's sides, age and biggest score terms, and the
command shadow mode would have planned.

---

## 4. Profiles

A profile is a JSON file with any subset of `DEFAULT_PROFILE` (`apps/server/src/observer/profiles.ts`). Unknown keys, wrong types and
non-positive radii or times are rejected; new keys are only allowed in `score.objectiveWeights` and `score.phaseWeights.*`.

```json
{
  "name": "lan-final",
  "untuned": false,
  "engage": { "engageRadius": 1000, "threatRadius": 2600 },
  "switching": { "minHoldSec": 6, "hysteresis": 0.35 },
  "score": { "weights": { "killThreat": 2 } }
}
```

Set `untuned` to `false` only for a profile that was actually tuned (§5); the report's warning depends on it.

---

## 5. Tuning (to do with real recordings)

1. Record at least two real matches (test kit §3, or `LIVE_RECORD_DIR` on the server).
2. Run `analyze` first: it gives the hero position bounds (map scale), event rates and whether `max_health` and `hero_damage` arrive.
3. Set the radii from the data: fights in the decision log should match fights on the broadcast or the post-match replay. Too many
   imminent fights that never happen → lower `ttcMaxSec` or `threatRadius`; supporters missing → raise `supportRadius`.
4. Tune pacing with the metrics: kill coverage up, switches per minute and very short holds down. Change one group at a time and
   replay the same recordings, since replays are deterministic.
5. Have a human observer watch the same matches and compare. Their choices are also the labelled data any later learning would need.

---

## 6. Live shadow mode

With shadow mode on, the server runs the director on every match it tracks live (real and simulated) and shows its decisions to
observer staff as the match happens. It still **sends no camera commands**: the view says `shadow: true` and `sendsCommands: false`,
and each decision lists the command it *would* have sent.

```
OBSERVER_SHADOW=true                     # off by default
OBSERVER_PROFILE=./observer.json         # optional; default is the untuned profile (§4). A bad file stops the server at startup
```

### Who can see it

### The console

`/matches/:id/observer`, linked as **Observer** on the match page for moderators. It shows what is on air and why, the next-best
shot, both rosters (health, fight, on air) with a **Take** button per hero, **Lock shot**, **Release take**, the live fights with
their score terms, the decision log with the command shadow mode would have sent, and the metrics so far. It says on every visit
that nothing is sent to a game client, that the data is undelayed and staff only, and whether the profile is untuned. Commands
change the director's decisions only.

### Who can see it

The decisions say who is about to die and where a fight is about to start, so they are live competitive intelligence. Access needs
**both**:

1. Role MODERATOR or higher.
2. Not playing in that match. The roster is the match's participants, the PUG's participants, the draft's participants, and the draft
   state's captains and team members. As a backstop, the user's linked Steam account is compared with the Steam IDs in the live
   telemetry (both the 64-bit ID and the account ID, because the format of the stream's `steam_id` hasn't been verified).

The check runs on every request, reads the user fresh (so a role change applies at once), and is repeated every 15 seconds on an open
WebSocket subscription; losing access ends the subscription with an error. **Limit:** a player with no roster row and no linked Steam
account can't be recognised. Keep observer staff and players separate accounts for tournaments.

The same rule covers the moderator live view (`GET /api/matches/:id/live` and the `match:<id>:mod` topic), which shows current hero
positions on the match page. A moderator who is playing gets the public view, delayed and redacted like everyone else's, with
`moderatorView: false` and a `moderatorNote` saying why. The page shows that note and hides its view toggle. The `:mod` subscription is
refused with that reason, and rechecked every 15 seconds like the observer topic. The check is `moderatorLiveDenied` in
`observer/access.ts`.

### API

| | Request | Result |
|---|---|---|
| View | `GET /api/matches/:id/observer` | `{ enabled, profile, view }`; `view` is null until the match is tracked live |
| Command | `POST /api/matches/:id/observer/command` with `{ "kind": "take", "target": <slot> }`, `release`, `lock` or `unlock` | The updated view. Audited as `observer.<kind>`, 60 per minute. 503 when shadow mode is off, 409 after the match ended, 400 for a hero not in the match |
| Live | WebSocket `{ "op": "sub", "topic": "observer:<matchId>" }` | `observer.state` messages: at once on every switch, reframe, suspend or resume, otherwise at most once a second, and only while someone is subscribed |

Denials: 401 not logged in, 403 not staff or playing in the match, 404 unknown match. Commands go into the director's next step, the same
way replay would apply them.

### The view

Status (`waiting`, `running`, `ended`), telemetry health (events, game clock, last event, stale, heroes with positions), the director
(mode, current shot with its reason, score, challenger, manual/locked), the live engagements with their score terms and explanation,
the roster (alive, health, on camera, fight), the newest 50 decisions and the metrics of §3 so far. **Hero positions are never in the
view.** Simulated matches are flagged `simulated: true`.

### Behaviour to know

- **Stale telemetry:** a once-a-second watchdog suspends the director (`telemetry-stale`) when no event arrives for `world.staleSec`
  of wall-clock time, and logs it once per stale stretch. It resumes on the next events. Replay can't see wall-clock gaps, so this is
  the one decision replay doesn't reproduce.
- **No positions, no camera:** the simulator sends no hero positions, so on simulated matches the director stays suspended
  (`no-heroes`). That shows the plumbing works, not the director.
- **In memory:** a run lives in the server process. A restart starts a new run when tracking resumes. Finished runs stay viewable for
  6 hours. There's no decision log in the database yet; for a record, set `LIVE_RECORD_DIR` and replay the recording.

---

## 7. The spectator agent (`observer spectate`)

A Deadlock client on the observer PC watches the match: a person or a bot account has joined it as a spectator, or it plays the
broadcast with `playcast`. The agent runs next to it, runs the director on live telemetry and moves that client's camera:

```
live-events (SSE) ─► recorder ─► director ─► waits for the picture ─► spec_player over netcon ─► observer client ─► OBS
```

It needs no PUG server, database or Redis. Joining the match is not part of it: whoever runs the observer account gets the client into
the match (or passes `--playcast` so the agent sends `playcast` itself), and the agent drives from there.

### The easy way: `observer.cmd`

On the observer PC you need Node.js (LTS), Docker Desktop, Steam with Deadlock, and this repo. Double-click `observer.cmd` at the repo
root (or run `npm run observer -- start`). It installs dependencies on the first run, then goes through three checks:

1. **live-events.** If nothing answers, it starts the container: an existing live-events container that publishes the same port
   (the compose one), or a new `dbd-observer-live-events-<port>` one. It starts Docker Desktop first if Docker isn't running.
2. **Deadlock's console.** It finds Deadlock through Steam (or `deadlockDir` in the settings) so it can read the game's own log. If
   the console doesn't answer on the port, you can let it start Deadlock through Steam with `-netconport <port> -condebug` (Steam's
   `steam://run` link; Steam asks you to allow the options), get the steps to set the launch options yourself, or go on with a dry
   run. While it waits, it reads the new game session's log and stops waiting with the reason when Steam didn't pass the option,
   when the game printed a line about its network console, or when the game loaded a map without opening the console.
   **Gate G3, first real try (November 2026, one PC):** Deadlock started through Steam with `-netconport 2121` loaded but never
   opened the port. That launch had no `-condebug`, so its log couldn't say why. **Second try (same PC, later that month):**
   started with `-netconport 2121 -condebug` and `-vconsole -vconport 29000`, the game spectated a lobby match while listening
   on neither port (only on one other local port), and its log had no line about either console. Until a console opens, only the
   dry run works, with a person making each printed cut on the numpad (offered here when you choose the dry run; see "Without a
   console" below).
3. **The match.** Two ways:
   - **Follow this PC's client** (the default): spectate a match in the Deadlock client and the spectator starts for it, stops when
     the client leaves the match, and starts again for the next one. It needs the game started with `-condebug` (below).
   - **Type a match ID** (Enter reuses the last one) and say how the client watches: the agent loads the broadcast (`playcast`,
     best, since the camera can then be timed to the picture), you load the broadcast yourself (the Watch tab, or `playcast` in
     the console), or from a lobby spectator slot. A dry run asks where you watch: the broadcast or a lobby spectator slot. A
     lobby slot holds every cut (see "Telemetry behind the picture" below).

Then the spectator starts. Settings are kept in `observer-settings.json` at the repo root (not committed): live-events address,
console port, targeting (`topbar`, `slot` or `name`) and its offset, anticipation, a fixed picture delay, how the client watches
(`watch`: `playcast`, `broadcast` or `lobby`; the older `spectator` reads as `lobby`), output folder, profile, last match, how to pick
the match (`matchFrom`: `client` or `typed`) and Deadlock's folder (`deadlockDir`; found through Steam when null). A correction
typed during a run (`:offset`, `:target`) is saved there for next time. `DEADLOCK_API_KEY` stays in `.env`.

### Following the client

The launcher reads `game/citadel/console.log` in Deadlock's folder, which the game writes only when started with `-condebug` and
starts afresh at each launch. It only reads the file, opening it for each read (once a second). It prints what the client is
doing whenever that changes: Deadlock isn't running; running without its log (restart it with `-condebug`); in the menu or
hideout; joining match N; in match N, joined through a lobby or matchmaking (the spectator starts, and the roster check below
decides); watching match N, loaded another way (the spectator starts). When the telemetry of a match ends, or the spectator
refused it, it isn't started again for that match. Ctrl+C or `:quit` ends it. A match joined through a lobby is taken to be
watched from a spectator slot, so its cuts are held; one loaded another way is taken to be the broadcast (**unverified**: what
the Watch tab writes to the log, below). `:watch` corrects either during the run.

It uses these lines, read from two real logs (November 2026): a match played, and a private lobby's match watched from its
spectator slot. The lines are the launch options (`[CommandLine]`), the match server ticket
(`Received Steam datagram ticket … match_id=N`), `CCitadel_PlayController::OnMatchFormed`, and the map (`[Client] Map:`; the
hideout or `<empty>` mean out of a match). Both logs had the ticket and `OnMatchFormed`, so `OnMatchFormed` says the client joined
through a lobby or matchmaking, not that it plays. **Unverified:** what a match watched another way (the Watch tab, `playcast`)
writes. If the log has no match ID, the launcher says it can't tell which match, and you use "Type a match ID" instead.

### Never for a match this PC plays in

The spectator's terminal shows telemetry ahead of the picture, so it must never run for a match that someone on this PC plays in.
Two checks:

- **The game's log** (when following the client) can't tell a lobby's players from its spectators: both get `OnMatchFormed`. For
  such a match the launcher starts the spectator only if it found this PC's Steam accounts, so the roster check can decide.
  Otherwise it says so and doesn't start.
- **The roster** (every run, launcher or `spectate`): the Steam accounts that have signed in on this PC (Steam's
  `config/loginusers.vdf`) are compared with the match's players in telemetry, by `steam_id`, or by Steam name when telemetry has
  no ID. Until two game seconds of roster have shown none of them, the spectator holds (`roster`): it shows and sends nothing, it
  doesn't connect to the game's console, and the keyboard only answers `:status`, `:help` and `:quit`. If one of them is a player,
  even one who joins later, it stops at once, says who, and shows no summary. A lobby's spectator slots (team 1) pass the check. **Unverified:** the form telemetry gives `steam_id` in; a 64-bit ID and a 32-bit account ID, as
  text or a number, are all accepted.

If the PC's Steam accounts can't be found, it says that nothing checks this. Either way the rule under Safety stands.

### Run it by hand

1. Start Deadlock on the observer PC with the launch option `-netconport 2121`. **Unverified (gate G3):** it's a Source 2 option;
   whether Deadlock honours it is checked by the agent itself (below).
2. Get the client watching the match: join as a spectator, or let the agent send `playcast` (`--playcast`).
3. Start live-events (`docker compose --profile live up -d live-events`) and run:

```powershell
npm run observer -- spectate --match <deadlock match id> --port 2121
```

Without `--port` it's a dry run: everything runs and the commands it would send are printed, but nothing is sent. When the
numpad binds are in Deadlock's cfg folder, it also rewrites `observer_cut.cfg` there with each cut (next section).

| Option | Effect |
|---|---|
| `--match <id>` / `--broadcast-url <url>` | The match. With `--match`, the broadcast URL is looked up once (deadlock-api, about 6 lookups per hour without `DEADLOCK_API_KEY`) |
| `--live-events <url>` | live-events base URL (or `LIVE_EVENTS_URL`) |
| `--port <n>` | The client's netcon port. Omit for a dry run |
| `--host <h>` / `--allow-remote` | netcon has no password, so only this PC is accepted unless `--allow-remote` |
| `--target topbar\|slot\|name` / `--slot-offset <n>` | How the camera command names a hero. `topbar` (default): `citadel_spectate_topbar_player <player_slot + offset>`, the Nth hero on the top bar (1–12, left to right), which the game's own spectator keys use. `slot`: `spec_player <player_slot + offset>`. `name`: `spec_player "<name>"`. **Unverified (G4):** that the top bar runs in `player_slot` order; check it once (below) |
| `--lead <sec>` | The picture delay by hand. Otherwise measured (below) |
| `--anticipation <sec>` | Cut this long before the action reaches the picture (default 1.5) |
| `--playcast` | Send `playcast "<url>"` once the console answers (the picture is then the broadcast) |
| `--watch broadcast\|lobby` | Where the picture comes from: the broadcast (playcast, the Watch tab) or a lobby spectator slot, which holds every cut. Unset: unknown, checked like the broadcast |
| `--no-tv-debug` | Don't send `tv_debug 1` |
| `--profile <file>` / `--out <dir>` / `--label <name>` | As for `replay` and `record` |

### How it times the cuts

Telemetry runs ahead of a client that watches the broadcast. Each decision waits until the client's picture is `--anticipation`
seconds short of it, so the camera arrives just before the action. The picture delay comes from, best first:

- **the client's playback ticks:** the agent sends `tv_debug 1`, and when the client prints `Tick: N. playcast:` lines the delay is
  measured all the time. **Unverified** that Deadlock prints them;
- **your marks:** press Enter when a kill appears on the observer screen. Your reaction time adds to the delay, and the default
  anticipation absorbs it;
- **`--lead` or `:lead <sec>`.** Of marks and a fixed lead, the one given last counts.

A dry run assumes 0 s (each cut is printed as its telemetry arrives) until one of these replaces it.

### Telemetry behind the picture

Timing only works while telemetry is ahead of the picture. It wasn't on a private lobby match watched from its spectator slot
(November 2026, measured once, at one moment): the slot showed tick 64744; the broadcast's newest tick was 62619 (about 33 s
behind it), and the tick where it starts a new viewer 61083 (about 57 s behind); the telemetry was at 56666 (about 126 s behind,
and growing). Each cut came about two minutes after the action.

**Why it falls behind** (two recordings, November 2026). live-events doesn't start at the match's start: it starts at the fragment
where Valve starts a new viewer, then downloads one 3 s fragment at a time, never more than one at once. In both recordings the
relay was in Chicago (about 243 ms ping from the PC that ran them; a `/sync` round trip took about 530 ms). Each fragment's events
arrived in one short burst, then nothing until the next fragment, so parsing and the director waited on downloads; the director
replays the whole match in 17 s. In busy stretches a fragment took up to about 6 s to arrive, half of real time, and the telemetry
only gained ground during a pause, when fragments are small. **Inferred** from that timing, not measured: the per-fragment
download time and what limits it (the long route, the connection, or Docker's networking). Reconnecting starts again where Valve
starts a new viewer, but in a busy stretch it falls behind again.

**Finding the limit: `observer fetchtest`.** While the spectator runs, double-click `observer-fetchtest.cmd` at the repo root (or
run `npm run observer -- fetchtest`). It takes the broadcast from the newest recording and works out from it how fast live-events
got the telemetry over the last 2 minutes. Then it downloads the 6 fragments just behind where Valve starts a viewer, one at a time
as live-events does and then 3 at once, in two rounds, and times what a new live-events connection downloads first (the start data
and a full snapshot). It takes a minute or two, shares the connection with live-events and the game meanwhile, and reads only the
public broadcast. 1.25× real time or faster counts as keeping up, judged on the slower round. It ends with one of:

- one at a time keeps up but live-events didn't: the limit is on live-events' side (Docker's networking is the likely cause);
- one at a time keeps up, and so did live-events (or there's no recording to compare with): run it again in a busy stretch;
- only several at once keep up: each download waits on the round trip, and a proxy that downloads ahead would fix it;
- even several at once don't: this PC's connection is the limit, and live-events would have to run nearer the relay.

`--broadcast-url`, `--match`, `--recording`, `--count`, `--parallel`, `--rounds` and `--no-reconnect` change what it tests. **Not
run on a live match yet.**

So the agent compares the telemetry's tick with the broadcast's `/sync` answers (polled every 5 s; both are server ticks, which
keep counting through a pause), and holds the director's cuts (`late`) with the numbers:

- **The broadcast** (`playcast`, the Watch tab, or not said): held while the telemetry is more than 3 s behind where the broadcast
  starts a viewer (the median of the last five answers), released under 1.5 s. A viewer who loaded the broadcast is about there,
  unless their playback stalled. **Unverified** that the Watch tab starts viewers at that tick, as other Source 2 broadcasts do.
- **A lobby spectator slot**: always held. It plays the match's own server, ahead of the broadcast the telemetry comes from, so
  each cut would come after the action; watch through the broadcast instead and type `:watch broadcast`.

Console playback ticks and a lead you set (`--lead`, `:lead`) measure the picture itself, so they override this. Enter marks
don't, and aren't taken while it holds: a mark can only be matched to a kill telemetry has already sent, so with telemetry behind,
it would match an earlier kill and give a wrong delay. `:take` still goes out. In a dry run, `observer_cut.cfg` is reset to "no
cut yet" whenever the agent holds, so numpad + can't cut to a target the director has stopped standing behind. Without a
broadcast address (the deadlock-api lookup failed) there are no `/sync` answers, and only a lobby slot is held. `:status` and the
30 s status line show the gap.

### When it holds

The agent sends nothing, and whoever is at the keyboard keeps the camera, while any of these is true. It prints why.

| Hold | Why |
|---|---|
| `operator` | You typed `:pause` (`:resume` hands it back) |
| `link` | The console hasn't answered the agent's `echo` check, or refused the camera command. The check repeats every 10 s, so a hung game stops it |
| `telemetry` / `director` | No telemetry yet, or it stopped (the director suspends) |
| `stalled` | The client printed a playback error, or its playback ticks stopped (`:resume` once the picture moves again) |
| `sync` | The picture delay is unknown |
| `late` | Telemetry is behind the picture: the measured delay says it arrives more than 3 s after the picture, the broadcast's `/sync` shows it behind where viewers start, or the client watches from a lobby spectator slot (above) |
| `target` | Telemetry hasn't sent the hero's slot (or name) yet, or the slot plus the offset has no place on the top bar (1–12) |
| `roster` | The opening roster is still being checked for this PC's Steam accounts (above). Blocks `:take` and the keyboard too |

An operator `:take` only needs the console (and the roster check): it names a hero, so it goes out at once even before the delay
is known.

### Without a console: the numpad

While the console stays shut (G3), a person makes the cuts. `npm run observer -- keybinds --write` (or `observer start` when you
pick the dry run) writes three files into Deadlock's `game/citadel/cfg` folder, never replacing ones it didn't write:

- `observer.cfg`: binds numpad 1–9 to the top bar's heroes 1–9 (`citadel_spectate_topbar_player 1`–`9`), numpad 0 to 10, . to 11
  and Enter to 12, and numpad + to `exec observer_cut`. Type `exec observer` in the game's console once; the binds stay in the key
  settings (Steam Cloud syncs them).
- `observer_off.cfg`: `exec observer_off` removes those binds.
- `observer_cut.cfg`: the director's latest cut. A dry run rewrites it whole on each cut (a temporary file renamed over it), and
  resets it to "no cut yet" when a run starts and ends.

Each printed cut then names the key: `DRY RUN, not sent: citadel_spectate_topbar_player 7   → press numpad + (or numpad 7)`.
Numpad + always makes the latest cut, so the person needn't read the number, and it also works with `slot` and `name` targeting.
The key names come from Deadlock's own `inputsystem.dll`.

**Checking G4 with the keys:** in a dry run, type `:roster` to list each hero's `player_slot`, then press numpad 1 to Enter in the
game and note who each shows. If numpad n shows the hero with slot n, the default is right; if it's always one off, `:offset 1`
or `:offset -1`; if the order is unrelated, `:target slot` or `:target name` (with the cut key, numpad +). **Unverified until tried in the game:** that `exec` reads the file again on each press (a community tool,
gustavijavi/deadlock-director, reports it does), and which of `KP_DEL`/`KP_DECIMAL` is the numpad's ".". The picture delay in a
dry run is assumed 0 s unless `--lead` or the settings give one, so cuts print as soon as the telemetry has them, and the check
for telemetry behind the picture (above) still holds them.

Pressing numpad + from a program (Windows `SendInput` to the focused game) would make this automatic. It isn't built: Steam's
Subscriber Agreement has an automation clause (section 4.C) against scripts, bots and macros, and Valve hasn't said whether a
spectator tool is fine. That's for the observer account's owner to decide.

### Keys

Type, then Enter: Enter alone (kill on screen), `:pause`, `:resume`, `:take <slot|name|hero>`, `:release`, `:lock`, `:unlock`,
`:lead <sec|auto>`, `:offset <n>` and `:target topbar|slot|name` (when the camera shows a different player than the one named ON AIR),
`:watch broadcast|lobby` (where the picture comes from), `:status`, `:roster`, `:playcast` (also makes the picture the
broadcast), `!<console command>`, `:help`, `:quit`. Closing the input doesn't stop it, so it
can run unattended; `:quit` or Ctrl+C does.

### What it leaves behind

The telemetry (a recording, like `record`) and a console log in the probe's format. `npm run observer -- analyze <recording> --probe
<console log>` reports the picture delay over the run (G5), and `replay` reruns the director on the same match for tuning.

### Safety

- It only uses the console the game exposes (netcon), the public delayed broadcast and live-events: no injection, no game memory.
  The numpad fallback adds cfg files in Deadlock's cfg folder, which the game runs only when a person types or presses their key.
- Its terminal shows telemetry ahead of the picture, and who is about to die. Run it only on a staff observer PC, never on the PC of
  anyone on either roster, and keep the observer account a spectator. The roster check (above) only knows the Steam accounts that
  signed in on this PC; it backs this rule up and doesn't replace it.
- It reads the game's log file and Steam's account list; it changes neither. The only files it writes in the game's folder are
  the three `observer*.cfg` files above.

### Tested so far

Unit tests (`observer.spectator.test.ts`, synthetic data) cover the sync clock, the agent's holds and timing (the broadcast
check and a lobby slot's hold included), targeting, and the netcon check against local fake consoles; `observer.start.test.ts` covers the launcher with Docker, Steam and the keyboard faked.
`observer.cmd` was also run against the fake observer PC with typed answers, with and without a console. An end-to-end run against a fake observer PC (synthetic stream, fake netcon console with
a picture 4 s behind) measured the delay at 4.0 s from playback ticks, cut 1.4 to 1.5 s before each action, and had both kills on
screen. With Enter marks it held until the first mark, then covered the next kill.

`observer.follow.test.ts` covers the log reader, following the client, the roster check and why the console didn't open, with
made-up log lines in the real format. `observer.cmd` in follow mode ran against a fake game log and the fake observer PC: it started
the spectator for a spectated match, stopped it when the client left, never started it for a match the PC played, started it for
the next spectated match, and the keyboard answered only with the hold during the roster check. A test with a fake console checks
that the spectator never connects to it while the roster check holds, or at all when this PC plays.

`observer.fetchtest.test.ts` runs the download test against a fake relay (which fragments, how many at once, the verdicts) and on
made-up recordings. On the real PC it read the last match's 23-minute recording in a few seconds (live-events at 1.06× real time
over its last 2 minutes, 180 s behind the newest tick) and reported that match's broadcast had ended.

On a real PC (November 2026) it found Deadlock and both Steam accounts through Steam. It read the logs of a played match and of a
private lobby match watched from a spectator slot. In that lobby match, a dry run (typed match ID) passed the roster check from
the spectator slot and cut 4 times in its first minute. A replay of the last 14.5 minutes of the same match (28:54 to the end at
43:24) made 62 switches (4.3 a minute, a median 15 s on each player) and had 29 of 32 kills in shot. Follow mode was started on
that PC as the match ended, so it hasn't followed a whole real match yet.

**None of it has driven a real Deadlock client yet.** On the one PC tried, the console didn't open, twice (G3, step 2 above); G4
and G5 are open.

---

## 8. Not built yet

| Piece | Depends on |
|---|---|
| A run of `spectate` against a real client | G3 (no console opened on the one PC tried, twice), G4 (top bar order), G5 (picture delay) |
| Following the client through a whole real match | A run on a lobby match (its log is known); other ways of watching are unverified |
| Decision log in the database | Nothing |
| Shot kinds as commands (POV/chase/overhead) | The matching console commands are unverified |
| Pressing the cut key from a program | Steam's automation clause (Subscriber Agreement 4.C); the observer account owner's decision |
| Joining a match automatically with a bot account | Steam and game coordinator automation; not planned |

## Files

`apps/server/src/observer/` — `frames.ts`, `engagements.ts`, `scoring.ts`, `director.ts`, `camera.ts`, `profiles.ts`, `metrics.ts`,
`run.ts`, `replay.ts`, `service.ts`, `access.ts`, the spectator agent's `netcon.ts`, `sync.ts`, `agent.ts`, `spectate.ts` and its
launcher `start.ts` (with `gamelog.ts` for the game's log, `steam.ts` for Steam's folders and accounts, and `keybinds.ts` for the
numpad fallback), `fetchtest.ts` for the broadcast download test, and the `replay`, `spectate`, `start`, `keybinds` and
`fetchtest` commands in `cli.ts`. `observer.cmd` at the repo root runs `start`, and `observer-fetchtest.cmd` runs `fetchtest`. The listener hook is in
`live/ingestor.ts` (`LiveListener`), the routes and the WebSocket topic in `app.ts`, the access rule in `auth/rbac.ts`
(`observerDenial`). Tests with synthetic, labelled fixtures in `apps/server/test/observer.director.test.ts`,
`observer.service.test.ts`, `observer.spectator.test.ts`, `observer.start.test.ts`, `observer.follow.test.ts`,
`observer.keybinds.test.ts` and `observer.fetchtest.test.ts`. The console is
`apps/web/src/pages/ObserverConsole.vue`.

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { AlertTriangle, Clapperboard, Crosshair, EyeOff, Lock, LockOpen, Radio, Skull, Swords, Undo2 } from 'lucide-vue-next';
import { api } from '../lib/api';
import { realtime } from '../lib/ws';
import { duration, pct } from '../lib/format';
import { useHeroes } from '../stores/heroes';
import PageHeader from '../components/PageHeader.vue';
import PageState from '../components/PageState.vue';
import StatusBadge from '../components/StatusBadge.vue';
import SimBadge from '../components/SimBadge.vue';
import HeroCard from '../components/HeroCard.vue';
import StatTile from '../components/StatTile.vue';

/**
 * Smart Observer console (shadow mode): what the director would show, and why, live. Staff only and never anyone
 * playing in the match; the server enforces that on the route and the topic. Nothing here moves a game camera.
 * Types mirror `ObserverView` in apps/server/src/observer/service.ts.
 */
type TermKey = 'intensity' | 'killThreat' | 'size' | 'objective' | 'anticipation' | 'momentum';
type ShotKind = 'pov' | 'chase' | 'overhead';
interface HeroRef { controller: number; slot: number | null; name: string | null; team: number; heroId: number | null; hero: string }
interface Spread { median: number; p10: number; p90: number }
interface LogEntry { time: number; clock: string; action: string; why: string; mode: string; target: HeroRef | null; kind: ShotKind | null; explanation: string | null; wouldSend: string[] }
interface Engagement {
  id: number; members: number[]; sides: Record<string, number>; imminent: boolean; ttc: number | null; startedAt: number;
  total: number; terms: Record<TermKey, number>; weighted: Record<TermKey, number>;
  focus: { controller: number; why: string; threat: number; hpRatio: number | null; enemiesNear: number };
  shot: ShotKind; objective: string | null; gank: boolean; explanation: string;
}
interface View {
  matchId: string; simulated: boolean; shadow: true; sendsCommands: boolean; camera: string;
  profile: { name: string; untuned: boolean };
  status: 'waiting' | 'running' | 'ended'; startedAt: number; endedAt: number | null; completed: boolean;
  telemetry: { events: number; gameTime: number | null; clock: string | null; tick: number; lastEventAt: number | null; stale: boolean; heroes: number; heroesWithPosition: number };
  director: {
    time: number; clock: string; mode: string; action: string; why: string;
    shot: { target: HeroRef; engagementId: number | null; kind: ShotKind; since: number; why: string } | null;
    currentScore: number | null;
    challenger: { target: HeroRef; engagementId: number | null; kind: ShotKind; score: number; adjusted: number; killThreat: number } | null;
    manual: number | null; locked: boolean;
  } | null;
  pendingCommands: number;
  engagements: Engagement[];
  roster: Array<HeroRef & { alive: boolean | null; hpRatio: number | null; onCamera: boolean; fight: number | null }>;
  log: LogEntry[]; logTotal: number;
  metrics: {
    durationSec: number; kills: number; onTarget: number; inShot: number; coverageOnTarget: number | null; coverageInShot: number | null;
    switches: number; switchesPerMin: number | null; holdSec: Spread | null; anticipationSec: Spread | null; suspendedSec: number;
    modeSec: Record<string, number>;
  } | null;
}
interface ObserverResponse { enabled: boolean; profile: { name: string; untuned: boolean } | null; view: View | null }
type Command = { kind: 'take'; target: number } | { kind: 'release' } | { kind: 'lock' } | { kind: 'unlock' };

const props = defineProps<{ matchId: string }>();
const heroes = useHeroes();
const match = ref<any>(null);
const enabled = ref<boolean | null>(null);
const profile = ref<ObserverResponse['profile']>(null);
const view = ref<View | null>(null);
const error = ref<string | null>(null);
const busy = ref<string | null>(null);
const cmdError = ref<string | null>(null);
const lastUpdate = ref<number | null>(null);
const now = ref(Date.now());

const TEAMS = [2, 3] as const;
const WHY: Record<string, string> = {
  initial: 'first shot', 'better-shot': 'better shot', emergency: 'kill imminent elsewhere', 'kill-followup': 'following the killer',
  'target-dead': 'target died', 'target-lost': 'target lost', refocus: 'back to the fight', 'ambient-rotate': 'ambient rotation',
  manual: 'operator take', hold: 'holding', 'min-hold': 'minimum hold', cooldown: 'cooldown after a cut', 'pre-kill-lock': 'kill threat high, staying',
  confirming: 'confirming a better shot', 'death-hold': 'holding on the death', locked: 'locked by operator', paused: 'game paused',
  reframe: 'reframe', 'telemetry-stale': 'telemetry stale', 'no-heroes': 'no hero positions',
};
const TERMS: Array<[TermKey, string]> = [['killThreat', 'Kill threat'], ['intensity', 'Intensity'], ['size', 'Size'], ['anticipation', 'Anticipation'], ['objective', 'Objective'], ['momentum', 'Momentum']];
const KIND: Record<ShotKind, string> = { pov: 'POV', chase: 'Chase', overhead: 'Overhead' };

const v = computed(() => view.value);
const d = computed(() => view.value?.director ?? null);
const suspended = computed(() => d.value?.action === 'suspend');
const ended = computed(() => view.value?.status === 'ended');
const badge = computed(() => (!view.value ? 'waiting' : view.value.status === 'running' ? 'live' : view.value.status === 'ended' ? 'completed' : 'waiting'));
const matchOver = computed(() => !!match.value?.result || ['MATCH_COMPLETED', 'MATCH_DATA_PENDING'].includes(match.value?.trackingState));
const rosterBy = computed(() => new Map((view.value?.roster ?? []).map((r) => [r.controller, r])));
const team = (t: number) => (view.value?.roster ?? []).filter((r) => r.team === t).sort((a, b) => (a.slot ?? 99) - (b.slot ?? 99));
const sideOf = (t: number) => (t === 2 ? 'amber' : 'sapphire');
const teamName = (t: number): string => match.value?.draft?.teamNames?.[sideOf(t)] ?? match.value?.pug?.teams?.find((x: any) => x.side === sideOf(t).toUpperCase())?.name ?? (t === 2 ? 'Team Amber' : 'Team Sapphire');
const teamText = (t: number | undefined) => (t === 2 ? 'text-amber-team' : t === 3 ? 'text-sapphire-team' : 'text-text');
const heroName = (r: { heroId: number | null; hero: string } | null | undefined) => (r ? heroes.byId(r.heroId)?.name ?? r.hero : 'Unknown hero');
const heroSrc = (r: { heroId: number | null } | null | undefined) => (r ? heroes.byId(r.heroId)?.imageUrl : null);
const playerName = (r: { name: string | null } | null | undefined) => r?.name ?? 'Unknown player';
const why = (w: string | null | undefined) => (w ? WHY[w] ?? w : '—');
const secs = (x: number | null | undefined) => (x == null ? '—' : `${x.toFixed(1)} s`);
const hpTone = (x: number) => (x > 0.5 ? 'bg-accent' : x > 0.25 ? 'bg-warn' : 'bg-danger');
const sides = (e: Engagement) => `${e.sides['2'] ?? 0}v${e.sides['3'] ?? 0}`;
const membersOf = (e: Engagement, t: number) => e.members.map((c) => rosterBy.value.get(c)).filter((r): r is NonNullable<typeof r> => !!r && r.team === t);
const onAirFor = computed(() => (d.value?.shot ? Math.max(0, d.value.time - d.value.shot.since) : null));
const lastEventAgo = computed(() => {
  const at = view.value?.telemetry.lastEventAt;
  return at == null ? null : Math.max(0, Math.round((now.value + realtime.clockOffset.value - at) / 1000));
});
const logNote = computed(() => { const x = view.value; return !x ? '' : x.log.length < x.logTotal ? `newest ${x.log.length} of ${x.logTotal}` : `${x.logTotal} so far`; });
const noPositions = computed(() => !!view.value && view.value.telemetry.heroes > 0 && view.value.telemetry.heroesWithPosition === 0);
const modeShare = computed(() => {
  const m = view.value?.metrics;
  if (!m || m.durationSec <= 0) return [];
  return Object.entries(m.modeSec).filter(([, s]) => s > 0).sort((a, b) => b[1] - a[1]).map(([mode, s]) => ({ mode, share: s / m.durationSec }));
});

function setView(x: View | null) { view.value = x; lastUpdate.value = Date.now(); }

let unsub = () => {};
function subscribe() {
  unsub();
  unsub = realtime.subscribe(`observer:${props.matchId}`, (m) => {
    if (m.type === 'observer.state') setView(m.payload);
    // Access is re-checked while subscribed; the server ends the subscription with an error when it's lost.
    else if (m.type === 'error') { error.value = String(m.payload); view.value = null; unsub(); }
  });
}

async function load() {
  try {
    const o = await api<ObserverResponse>(`/matches/${props.matchId}/observer`);
    enabled.value = o.enabled; profile.value = o.profile; setView(o.view);
    match.value = await api(`/matches/${props.matchId}`).catch(() => null);
    if (o.enabled) subscribe();
  } catch (e) { error.value = (e as Error).message; }
}

async function send(cmd: Command) {
  busy.value = cmd.kind === 'take' ? `take:${cmd.target}` : cmd.kind; cmdError.value = null;
  try { const r = await api<ObserverResponse>(`/matches/${props.matchId}/observer/command`, { method: 'POST', body: cmd }); setView(r.view); }
  catch (e) { cmdError.value = (e as Error).message; }
  finally { busy.value = null; }
}

let timer: number;
onMounted(async () => { await Promise.all([heroes.load().catch(() => {}), load()]); timer = window.setInterval(() => (now.value = Date.now()), 1000); });
onUnmounted(() => { unsub(); clearInterval(timer); });
</script>

<template>
  <div class="max-w-6xl mx-auto space-y-5">
    <PageHeader :eyebrow="`${match?.pug ? `PUG #${match.pug.number} · ` : ''}Smart Observer`" title="Observer console" :subtitle="match ? `${teamName(2)} vs ${teamName(3)}` : undefined">
      <StatusBadge v-if="enabled && !error" :status="badge" /><SimBadge v-if="v?.simulated || match?.isSimulated" />
      <RouterLink :to="`/matches/${matchId}/live`" class="btn-ghost !h-9"><Radio class="w-4 h-4" />Live view</RouterLink>
      <RouterLink :to="`/matches/${matchId}`" class="btn-ghost !h-9">Match</RouterLink>
    </PageHeader>

    <PageState :loading="enabled === null && !error" :error="error">
      <div class="space-y-5">
        <!-- What this page is, every time -->
        <div class="card border-warn/40 px-4 py-3 text-sm space-y-1.5" role="note">
          <p class="flex gap-2"><EyeOff class="w-4 h-4 shrink-0 mt-0.5 text-warn" /><span><strong class="text-warn">Shadow mode.</strong> The director's decisions are shown here and never sent to a game client. Your commands steer its decisions, not a camera.</span></p>
          <p class="flex gap-2"><AlertTriangle class="w-4 h-4 shrink-0 mt-0.5 text-warn" /><span><strong class="text-warn">Staff only, undelayed.</strong> This shows every hero's health and the fight about to happen. Never share it with anyone playing.</span></p>
          <p v-if="profile?.untuned" class="flex gap-2"><AlertTriangle class="w-4 h-4 shrink-0 mt-0.5 text-warn" /><span>Profile <span class="font-mono">{{ profile.name }}</span> is <strong class="text-warn">untuned</strong>: its settings are placeholders, so judge the engine, not the camera work.</span></p>
        </div>

        <section v-if="!enabled" class="card-ornate p-5">
          <PageState empty empty-text="The Smart Observer is off on this server." />
          <p class="text-sm text-muted text-center -mt-4">An admin can turn it on with <span class="font-mono text-text">OBSERVER_SHADOW=true</span> (docs/OBSERVER.md).</p>
        </section>

        <section v-else-if="!v && matchOver" class="card-ornate p-5">
          <PageState empty empty-text="No observer run for this match." />
          <p class="text-sm text-muted text-center -mt-4">Runs are kept in memory for 6 hours after a match and are lost when the server restarts. For a lasting record, set <span class="font-mono text-text">LIVE_RECORD_DIR</span> and replay the recording.</p>
        </section>

        <section v-else-if="!v" class="card-ornate p-5">
          <PageState empty empty-text="Waiting for live tracking." />
          <p class="text-sm text-muted text-center -mt-4">The director starts when live tracking starts for this match. This page updates by itself.</p>
        </section>

        <template v-else>
          <!-- Telemetry health -->
          <div class="flex flex-wrap items-center gap-x-5 gap-y-1 font-mono text-[11px] uppercase tracking-wider text-muted">
            <span>Game <span class="text-text tabular-nums">{{ v.telemetry.clock ?? '—' }}</span></span>
            <span>Events <span class="text-text tabular-nums">{{ v.telemetry.events.toLocaleString() }}</span></span>
            <span :class="v.telemetry.stale && 'text-warn'">Last event <span class="tabular-nums">{{ lastEventAgo === null ? 'never' : `${lastEventAgo}s ago` }}</span></span>
            <span>Positions <span class="text-text tabular-nums">{{ v.telemetry.heroesWithPosition }}/{{ v.telemetry.heroes }}</span></span>
            <span>Camera <span class="text-text">{{ v.camera }}</span> · sends {{ v.sendsCommands ? 'commands' : 'nothing' }}</span>
          </div>
          <div v-if="v.telemetry.stale" class="card border-warn/40 px-4 py-2 text-sm text-warn flex items-center gap-2" role="status"><AlertTriangle class="w-4 h-4 shrink-0" />Telemetry has stopped arriving. The director suspends rather than guess.</div>
          <div v-if="noPositions" class="card border-warn/40 px-4 py-2 text-sm text-warn flex items-start gap-2" role="status"><AlertTriangle class="w-4 h-4 shrink-0 mt-0.5" /><span>The feed has no hero positions, so the director has nothing to choose from.{{ v.simulated ? ' Simulated matches never have positions.' : '' }}</span></div>
          <div v-if="ended" class="card px-4 py-2 text-sm text-muted" role="status">The match {{ v.completed ? 'ended' : 'stopped being tracked' }}. This run stays here for 6 hours; commands are closed.</div>

          <!-- On air -->
          <section class="card-ornate p-4 sm:p-5" aria-label="On air">
            <div class="flex flex-wrap items-center gap-x-3 gap-y-1 mb-3">
              <h2 class="h-section flex items-center gap-2"><Clapperboard class="w-5 h-5 text-primary" />On air</h2>
              <span v-if="d" class="font-mono text-[11px] uppercase tracking-wider text-muted">Mode <span class="text-text">{{ d.mode }}</span> · now <span class="text-text">{{ why(d.why) }}</span> · at {{ d.clock }}</span>
            </div>

            <PageState :empty="!d" empty-text="No decision yet: waiting for the first timed events.">
              <div v-if="d" class="grid lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-4">
                <div>
                  <div v-if="suspended || !d.shot" class="flex items-start gap-3 text-warn">
                    <AlertTriangle class="w-6 h-6 shrink-0" />
                    <div>
                      <div class="font-display text-xl uppercase">Automation suspended</div>
                      <p class="text-sm text-muted mt-1">{{ d.why === 'telemetry-stale' ? 'No telemetry is arriving. The director holds off until it returns.' : d.why === 'no-heroes' ? 'There is no hero with a position to show.' : why(d.why) }}</p>
                    </div>
                  </div>
                  <div v-else class="flex items-center gap-3 min-w-0">
                    <HeroCard size="sm" class="shrink-0 ring-2 ring-primary" :name="heroName(d.shot.target)" :src="heroSrc(d.shot.target)" />
                    <div class="min-w-0">
                      <div :class="['font-display text-2xl uppercase leading-tight break-words', teamText(d.shot.target.team)]">{{ playerName(d.shot.target) }}</div>
                      <div class="text-sm text-muted">{{ heroName(d.shot.target) }} · slot {{ d.shot.target.slot ?? '?' }}</div>
                      <div class="font-mono text-[11px] uppercase tracking-wider text-muted mt-1">
                        {{ KIND[d.shot.kind] }} · {{ d.shot.engagementId !== null ? `fight #${d.shot.engagementId}` : 'ambient' }} · on air {{ secs(onAirFor) }} · cut in for {{ why(d.shot.why) }}
                      </div>
                    </div>
                  </div>
                  <p v-if="d.shot && !suspended" class="text-xs text-muted mt-2">The shot kind is a recommendation only: no command for it has been verified yet.</p>
                </div>

                <div class="space-y-3">
                  <div class="text-sm">
                    <div class="font-mono text-[10px] font-bold uppercase tracking-[0.2em] text-muted mb-1">Next best</div>
                    <div v-if="d.challenger" class="flex items-center gap-2 min-w-0">
                      <HeroCard size="xs" class="shrink-0" :name="heroName(d.challenger.target)" :src="heroSrc(d.challenger.target)" />
                      <div class="min-w-0">
                        <div class="truncate"><span :class="['font-semibold', teamText(d.challenger.target.team)]">{{ playerName(d.challenger.target) }}</span> <span class="text-muted">{{ heroName(d.challenger.target) }}</span></div>
                        <div class="font-mono text-[11px] text-muted tabular-nums">score {{ d.challenger.adjusted.toFixed(2) }} vs {{ d.currentScore?.toFixed(2) ?? '—' }} on air{{ d.why === 'confirming' ? ' · confirming' : '' }}</div>
                      </div>
                    </div>
                    <div v-else class="text-muted">{{ d.manual !== null ? 'None: the operator take overrides the director.' : 'None: nothing beats the current shot.' }}</div>
                  </div>

                  <div class="flex flex-wrap items-center gap-2">
                    <button v-if="!d.locked" type="button" class="btn-ghost !h-9" :disabled="ended || !!busy" @click="send({ kind: 'lock' })"><Lock class="w-4 h-4" />Lock shot</button>
                    <button v-else type="button" class="btn-primary !h-9" :disabled="ended || !!busy" @click="send({ kind: 'unlock' })"><LockOpen class="w-4 h-4" />Unlock</button>
                    <button v-if="d.manual !== null" type="button" class="btn-ghost !h-9" :disabled="ended || !!busy" @click="send({ kind: 'release' })"><Undo2 class="w-4 h-4" />Release take</button>
                    <span v-if="d.locked" class="font-mono text-[11px] uppercase tracking-wider text-primary">Locked</span>
                    <span v-if="d.manual !== null" class="font-mono text-[11px] uppercase tracking-wider text-primary">Operator take: {{ playerName(rosterBy.get(d.manual)) }}</span>
                    <span v-if="v.pendingCommands" class="font-mono text-[11px] uppercase tracking-wider text-muted">{{ v.pendingCommands }} command{{ v.pendingCommands === 1 ? '' : 's' }} waiting for telemetry</span>
                  </div>
                  <p v-if="cmdError" class="text-sm text-danger" role="alert">{{ cmdError }}</p>
                  <p class="text-xs text-muted">Commands are logged in the audit log. Take a hero from the roster below.</p>
                </div>
              </div>
            </PageState>
          </section>

          <!-- Roster: Amber left, Sapphire right -->
          <section class="grid md:grid-cols-2 gap-4" aria-label="Heroes">
            <div v-for="t in TEAMS" :key="t" :class="['card-ornate overflow-hidden border-t-2', t === 2 ? '!border-t-amber-team' : '!border-t-sapphire-team']">
              <h2 :class="['px-4 pt-3 pb-2 text-lg truncate', teamText(t)]">{{ teamName(t) }}</h2>
              <PageState :empty="!team(t).length" empty-text="No heroes yet.">
                <ul class="divide-y divide-line/60">
                  <li v-for="r in team(t)" :key="r.controller" :class="['flex items-center gap-3 px-4 py-2', r.onCamera && 'bg-primary/10']">
                    <HeroCard size="xs" :class="['shrink-0', r.alive === false && 'grayscale opacity-50']" :name="heroName(r)" :src="heroSrc(r)" />
                    <div class="flex-1 min-w-0">
                      <div class="flex items-center gap-2 min-w-0">
                        <span class="font-semibold truncate">{{ playerName(r) }}</span>
                        <span v-if="r.onCamera" class="shrink-0 font-mono text-[10px] font-bold uppercase tracking-wider text-primary">On air</span>
                      </div>
                      <div class="font-mono text-[10px] uppercase tracking-wider text-muted truncate">{{ heroName(r) }} · slot {{ r.slot ?? '?' }}<template v-if="r.fight !== null"> · fight #{{ r.fight }}</template></div>
                      <div class="flex items-center gap-2 mt-1">
                        <template v-if="r.alive === false"><Skull class="w-3.5 h-3.5 text-danger" aria-hidden="true" /><span class="font-mono text-[10px] font-bold uppercase tracking-wider text-danger">Dead</span></template>
                        <template v-else-if="r.hpRatio !== null">
                          <div class="h-1.5 w-24 bg-bg border border-line/60" aria-hidden="true"><div :class="['h-full', hpTone(r.hpRatio)]" :style="{ width: `${Math.round(r.hpRatio * 100)}%` }" /></div>
                          <span class="font-mono text-[10px] tabular-nums text-muted">{{ pct(r.hpRatio) }} HP</span>
                        </template>
                        <span v-else class="font-mono text-[10px] text-muted/70" title="Not in the telemetry yet">HP n/a</span>
                      </div>
                    </div>
                    <button v-if="d?.manual === r.controller" type="button" class="btn-ghost !h-8 shrink-0" :disabled="ended || !!busy" :aria-label="`Release the take on ${playerName(r)}`" title="Hand the shot back to the director" @click="send({ kind: 'release' })"><Undo2 class="w-4 h-4" /><span class="hidden sm:inline">Release</span></button>
                    <button v-else type="button" class="btn-ghost !h-8 shrink-0" :disabled="ended || !!busy" :aria-label="`Take ${playerName(r)}`" :title="`Show ${playerName(r)} until released`" @click="send({ kind: 'take', target: r.controller })"><Crosshair class="w-4 h-4" /><span class="hidden sm:inline">Take</span></button>
                  </li>
                </ul>
              </PageState>
            </div>
          </section>

          <!-- Fights -->
          <section class="card-ornate p-4 sm:p-5" aria-label="Fights">
            <h2 class="h-section flex items-center gap-2 mb-3"><Swords class="w-5 h-5 text-primary" />Fights</h2>
            <PageState :empty="!v.engagements.length" :empty-text="suspended ? 'Not scored while the director is suspended.' : 'Nobody is fighting.'">
              <div class="grid lg:grid-cols-2 gap-3">
                <article v-for="e in v.engagements" :key="e.id" :class="['card p-3 space-y-3', d?.shot?.engagementId === e.id && !suspended && 'border-primary/60']">
                  <div class="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <span class="font-display text-lg uppercase">Fight #{{ e.id }}</span>
                    <span class="font-mono text-xs tabular-nums">{{ sides(e) }}</span>
                    <span class="font-mono text-[11px] uppercase tracking-wider text-muted">{{ e.imminent ? `forming${e.ttc !== null ? ` · contact in ${e.ttc.toFixed(1)} s` : ''}` : `${Math.round((d?.time ?? e.startedAt) - e.startedAt)} s old` }}</span>
                    <span v-if="d?.shot?.engagementId === e.id && !suspended" class="font-mono text-[10px] font-bold uppercase tracking-wider text-primary">On air</span>
                    <span class="ml-auto font-display text-2xl tabular-nums leading-none text-primary" :title="'Total score'">{{ e.total.toFixed(2) }}</span>
                  </div>
                  <div class="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
                    <div v-for="(t, i) in TEAMS" :key="t" :class="['flex flex-wrap gap-1', i === 1 && 'order-3 justify-end']">
                      <HeroCard v-for="r in membersOf(e, t)" :key="r.controller" size="xs" :class="['ring-2', r.controller === e.focus.controller ? 'ring-primary' : t === 2 ? 'ring-amber-team/50' : 'ring-sapphire-team/50', r.alive === false && 'grayscale opacity-50']" :name="heroName(r)" :src="heroSrc(r)" :title="`${playerName(r)} · ${heroName(r)}${r.controller === e.focus.controller ? ' · focus' : ''}`" />
                    </div>
                    <span class="order-2 font-mono text-[10px] font-bold uppercase text-muted">vs</span>
                  </div>
                  <div class="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-1.5">
                    <div v-for="[k, label] in TERMS" :key="k" class="min-w-0" :title="`${label}: ${e.terms[k].toFixed(2)} × weight = ${e.weighted[k].toFixed(2)}`">
                      <div class="flex justify-between font-mono text-[10px] uppercase tracking-wider text-muted"><span class="truncate">{{ label }}</span><span class="tabular-nums text-text">{{ e.terms[k].toFixed(2) }}</span></div>
                      <div class="h-1 bg-bg mt-0.5" aria-hidden="true"><div class="h-full bg-primary" :style="{ width: `${Math.round(Math.min(1, e.terms[k]) * 100)}%` }" /></div>
                    </div>
                  </div>
                  <p class="text-xs text-muted">
                    Focus <span :class="['font-semibold', teamText(rosterBy.get(e.focus.controller)?.team)]">{{ playerName(rosterBy.get(e.focus.controller)) }}</span>
                    <template v-if="e.focus.why === 'kill-threat'"> · {{ pct(e.focus.hpRatio) }} HP, {{ e.focus.enemiesNear }} {{ e.focus.enemiesNear === 1 ? 'enemy' : 'enemies' }} in range</template>
                    <template v-else-if="e.focus.why === 'gank-target'"> · gank target</template>
                    <template v-else> · most involved</template>
                    · {{ KIND[e.shot] }}<template v-if="e.gank"> · gank</template><template v-if="e.objective"> · objective {{ e.objective.replace(/_/g, ' ') }}</template>
                  </p>
                </article>
              </div>
            </PageState>
          </section>

          <!-- Decision log -->
          <section class="card-ornate p-4 sm:p-5" aria-label="Decision log">
            <div class="flex flex-wrap items-baseline gap-x-3 mb-2">
              <h2 class="h-section">Decisions</h2>
              <span class="font-mono text-[11px] uppercase tracking-wider text-muted">{{ logNote }}</span>
            </div>
            <PageState :empty="!v.log.length" empty-text="No cuts yet.">
              <ol class="divide-y divide-line/50 max-h-[60vh] overflow-y-auto">
                <li v-for="(e, i) in v.log" :key="`${e.time}-${i}`" class="py-2 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 min-w-0">
                  <span class="w-14 shrink-0 font-mono text-xs tabular-nums text-muted">{{ e.clock }}</span>
                  <span :class="['shrink-0 font-mono text-[10px] font-bold uppercase tracking-wider', e.action === 'switch' ? 'text-primary' : e.action === 'suspend' ? 'text-warn' : 'text-muted']">{{ e.action }}</span>
                  <span v-if="e.target" class="min-w-0 break-words"><span :class="['font-semibold', teamText(e.target.team)]">{{ playerName(e.target) }}</span> <span class="text-muted">{{ heroName(e.target) }}<template v-if="e.kind"> · {{ KIND[e.kind] }}</template></span></span>
                  <span class="text-sm" :title="e.why">{{ why(e.why) }}</span>
                  <div v-if="e.explanation || e.wouldSend.length" class="basis-full sm:pl-[4.25rem] text-xs text-muted break-words">
                    {{ e.explanation }}<template v-for="c in e.wouldSend" :key="c"> · would send <span class="font-mono text-text">{{ c }}</span></template>
                  </div>
                </li>
              </ol>
            </PageState>
          </section>

          <!-- Metrics so far -->
          <section v-if="v.metrics" class="card-ornate p-4 sm:p-5" aria-label="Metrics">
            <h2 class="h-section mb-3">So far</h2>
            <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
              <StatTile :label="`Kills on camera (${v.metrics.onTarget}/${v.metrics.kills})`" :value="pct(v.metrics.coverageOnTarget)" />
              <StatTile :label="`In the fight shown (${v.metrics.inShot}/${v.metrics.kills})`" :value="pct(v.metrics.coverageInShot)" />
              <StatTile label="Switches / min" :value="v.metrics.switchesPerMin?.toFixed(1) ?? '—'" />
              <StatTile label="Median hold" :value="secs(v.metrics.holdSec?.median)" />
              <StatTile label="Median anticipation" :value="secs(v.metrics.anticipationSec?.median)" />
              <StatTile label="Suspended" :value="duration(v.metrics.suspendedSec)" />
            </div>
            <div v-if="modeShare.length" class="mt-4">
              <div class="font-mono text-[10px] font-bold uppercase tracking-[0.2em] text-muted mb-1.5">Time by mode</div>
              <div class="flex flex-wrap gap-x-4 gap-y-1 font-mono text-xs">
                <span v-for="m in modeShare" :key="m.mode"><span class="text-muted uppercase">{{ m.mode }}</span> <span class="tabular-nums">{{ pct(m.share) }}</span></span>
              </div>
            </div>
            <p class="text-xs text-muted mt-3">Measured against the telemetry, not against what viewers think. Kills whose victim can't be tied to a hero aren't counted.</p>
          </section>

          <p class="font-mono text-[11px] uppercase tracking-wider text-muted">Updated {{ lastUpdate ? `${Math.max(0, Math.round((now - lastUpdate) / 1000))}s ago` : 'never' }} · director started {{ new Date(v.startedAt).toLocaleTimeString() }}</p>
        </template>
      </div>
    </PageState>
  </div>
</template>

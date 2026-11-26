import { createApp } from 'vue';
import { createPinia } from 'pinia';
import { createRouter, createWebHistory } from 'vue-router';
import App from './App.vue';
import './style.css';
import { useSession } from './stores/session';

const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', component: () => import('./pages/Dashboard.vue') },
    { path: '/pugs/:pugId', component: () => import('./pages/PugRoom.vue'), props: true },
    { path: '/queue', component: () => import('./pages/Queue.vue') },
    { path: '/login', component: () => import('./pages/Login.vue') },
    { path: '/drafts', component: () => import('./pages/Drafts.vue') },
    { path: '/drafts/new', component: () => import('./pages/CreateLobby.vue') },
    { path: '/drafts/external', component: () => import('./pages/NewDraft.vue') },
    { path: '/d/:code', component: () => import('./pages/JoinDraft.vue'), props: true },
    { path: '/draft/:draftId', component: () => import('./pages/DraftRoom.vue'), props: (r) => ({ draftId: r.params.draftId, spectate: false }) },
    { path: '/draft/:draftId/spectate', component: () => import('./pages/DraftRoom.vue'), props: (r) => ({ draftId: r.params.draftId, spectate: true }) },
    { path: '/tracker', component: () => import('./pages/Tracker.vue') },
    { path: '/matches', component: () => import('./pages/Matches.vue') },
    { path: '/matches/:matchId', component: () => import('./pages/Match.vue'), props: true },
    { path: '/matches/:matchId/replay', component: () => import('./pages/MatchReplay.vue'), props: true },
    { path: '/matches/:matchId/live', component: () => import('./pages/LiveMatch.vue'), props: true },
    { path: '/matches/:matchId/observer', component: () => import('./pages/ObserverConsole.vue'), props: true },
    { path: '/leaderboard', component: () => import('./pages/Leaderboard.vue') },
    { path: '/players/:playerId', component: () => import('./pages/Player.vue'), props: true },
    { path: '/profile', redirect: (to) => { const s = useSession(); return s.user ? { path: `/players/${s.user.id}`, query: to.query } : '/login'; } },
    { path: '/admin', component: () => import('./pages/Admin.vue') },
    { path: '/:pathMatch(.*)*', component: () => import('./pages/NotFound.vue') },
  ],
});

const app = createApp(App).use(createPinia()).use(router);
await useSession().load().catch(() => {});
app.mount('#app');

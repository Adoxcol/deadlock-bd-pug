import { observerDenial } from '../auth/rbac.js';

/**
 * Who may see a match's Smart Observer data: the rule is `observerDenial` (auth/rbac.ts); this gathers the roster it
 * needs. The lookups are passed in (Prisma and LiveManager in app.ts) so the check can be tested without a database.
 */
export interface ObserverAccessLookup {
  user(id: string): Promise<{ id: string; role: string } | null>;
  match(id: string): Promise<{ pugId: string | null; draftId: string | null; participantUserIds: string[] } | null>;
  pugUserIds(pugId: string): Promise<string[]>;
  /** Draft participant rows plus the draft's captains and team members. */
  draftUserIds(draftId: string): Promise<string[]>;
  /** The user's linked Steam account in every form telemetry might use (SteamID64 and account id). */
  steamIds(userId: string): Promise<string[]>;
  /** Steam IDs in the match's live telemetry. */
  liveSteamIds(matchId: string): string[];
}

export interface ObserverDenied { status: 401 | 403 | 404; reason: 'login' | 'role' | 'match' | 'roster'; error: string }

/** Why this user may not see the observer data for this match, or null. Reads the user afresh, so a role change counts at once. */
export async function observerDenied(lookup: ObserverAccessLookup, userId: string | null, matchId: string): Promise<ObserverDenied | null> {
  const user = userId ? await lookup.user(userId) : null;
  const early = observerDenial(user, { userIds: [], liveSteamIds: [] }, []);
  if (early === 'login') return { status: 401, reason: 'login', error: 'Login required' };
  if (early === 'role') return { status: 403, reason: 'role', error: 'Observer staff only (moderators and up).' };
  const m = await lookup.match(matchId);
  if (!m) return { status: 404, reason: 'match', error: 'Match not found' };
  const [pug, draft, steam] = await Promise.all([
    m.pugId ? lookup.pugUserIds(m.pugId) : [],
    m.draftId ? lookup.draftUserIds(m.draftId) : [],
    lookup.steamIds(user!.id),
  ]);
  const denial = observerDenial(user, { userIds: [...m.participantUserIds, ...pug, ...draft], liveSteamIds: lookup.liveSteamIds(matchId) }, steam);
  return denial === 'roster' ? { status: 403, reason: 'roster', error: 'You are playing in this match, so you cannot see its observer data.' } : null;
}

/**
 * Why this user may not have the moderator live view (current state and hero positions, no spectator delay), or null.
 * It is the same rule as the observer: staff only, and never someone playing in the match. Denied users get the public view.
 */
export async function moderatorLiveDenied(lookup: ObserverAccessLookup, userId: string | null, matchId: string): Promise<string | null> {
  const d = await observerDenied(lookup, userId, matchId);
  if (!d) return null;
  if (d.reason === 'roster') return 'You are playing in this match, so you see the public view with the spectator delay.';
  return d.reason === 'match' ? d.error : 'Moderators only';
}

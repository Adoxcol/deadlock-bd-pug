export const ROLES = ['SPECTATOR', 'PLAYER', 'CAPTAIN', 'MODERATOR', 'ADMIN', 'OWNER'] as const;
export type Role = (typeof ROLES)[number];
export const atLeast = (role: Role | undefined, min: Role) => !!role && ROLES.indexOf(role) >= ROLES.indexOf(min);
/** Only owners may grant ADMIN/OWNER; admins may grant up to MODERATOR. */
export function canAssignRole(actor: Role, target: Role): boolean {
  if (actor === 'OWNER') return true;
  if (actor === 'ADMIN') return ROLES.indexOf(target) <= ROLES.indexOf('MODERATOR');
  return false;
}

export type ObserverDenial = 'login' | 'role' | 'roster';
/**
 * Smart Observer data shows every hero's health and the fight about to happen, undelayed: ghosting material.
 * Staff (MODERATOR and up) only, and never anyone playing in that match, staff or not. A player counts as on the
 * roster through the match, PUG or draft rows, or (backstop for unlisted substitutes) when a Steam ID linked to
 * their account appears in the match's telemetry. Someone playing with no roster row and no linked Steam account
 * can't be detected.
 */
export function observerDenial(
  user: { id: string; role: string } | null,
  roster: { userIds: Iterable<string>; liveSteamIds: Iterable<string> },
  userSteamIds: Iterable<string>,
): ObserverDenial | null {
  if (!user) return 'login';
  if (!atLeast(user.role as Role, 'MODERATOR')) return 'role';
  if (new Set(roster.userIds).has(user.id)) return 'roster';
  const live = new Set(roster.liveSteamIds);
  for (const id of userSteamIds) if (live.has(id)) return 'roster';
  return null;
}

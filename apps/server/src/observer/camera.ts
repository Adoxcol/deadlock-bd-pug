import type { Decision } from './director.js';

/**
 * Camera controllers turn director decisions into observer-client commands. The director never knows how
 * (or whether) they are delivered.
 *
 * Two commands are planned, both in Deadlock's client.dll: `spec_player` ("name or slot") and
 * `citadel_spectate_topbar_player` (the Nth hero on the top bar). Which shows the hero telemetry names is gate G4,
 * and whether commands can be delivered over netcon is gate G3; both are unverified until the Phase 0 tests.
 * Shot kinds (POV/chase/overhead) are not turned into commands yet, because the matching console commands are unverified.
 */

export interface CameraController {
  readonly name: string;
  /** False for controllers that only log (shadow mode). */
  readonly sendsCommands: boolean;
  /** Returns the commands sent (or, for shadow mode, the ones that would have been sent). */
  apply(decision: Decision): Promise<string[]>;
}

/**
 * How the camera command names a hero.
 * - `slot`: `spec_player <player_slot + offset>` (its help text says "by name or slot").
 * - `name`: `spec_player "<name>"`.
 * - `topbar`: `citadel_spectate_topbar_player <player_slot + offset>`. Deadlock's client.dll describes it as "While spectating,
 *   switch to the Nth hero on the top bar, numbered 1-12 from left to right", and the game's own spectator keys use it.
 *   Telemetry's player slots also run 1-12 (Amber 1-6, Sapphire 7-12).
 * Which one shows the right hero is gate G4, unverified. A tournament observer guide says spec_target's numbers are assigned
 * at random each game. Whether the top bar is in player_slot order is unverified too. `offset` covers a consistent n±1 difference.
 */
export type Targeting = { by: 'slot'; offset: number } | { by: 'topbar'; offset: number } | { by: 'name' };

export const TOPBAR_COMMAND = 'citadel_spectate_topbar_player';

/** The camera command for one hero, or null when telemetry hasn't sent what the targeting needs (or the top bar has no such place). */
export function targetCommand(t: Targeting, hero: { slot: number | null; name: string | null } | undefined): string | null {
  if (!hero) return null;
  if (t.by === 'slot') return hero.slot === null ? null : `spec_player ${hero.slot + t.offset}`;
  if (t.by === 'topbar') {
    const n = hero.slot === null ? null : hero.slot + t.offset;
    return n !== null && n >= 1 && n <= 12 ? `${TOPBAR_COMMAND} ${n}` : null;
  }
  // A quote or a console separator in the name would break the command, so such names can't be targeted.
  return hero.name && !/["\\;\r\n]/.test(hero.name) ? `spec_player "${hero.name}"` : null;
}

/** The commands a decision would produce. `slotOf` maps a controller index to its `player_slot`. */
export function plannedCommands(d: Decision, slotOf: (controller: number) => number | null): string[] {
  if (d.action !== 'switch' || !d.shot) return [];
  const slot = slotOf(d.shot.target);
  return slot === null ? [] : [`spec_player ${slot}`];
}

/** Shadow mode: records what it would send and sends nothing. */
export class NullController implements CameraController {
  readonly name = 'shadow';
  readonly sendsCommands = false;
  readonly log: Array<{ time: number; commands: string[] }> = [];
  constructor(private slotOf: (controller: number) => number | null) {}
  async apply(d: Decision): Promise<string[]> {
    const commands = plannedCommands(d, this.slotOf);
    if (commands.length) this.log.push({ time: d.time, commands });
    return commands;
  }
}

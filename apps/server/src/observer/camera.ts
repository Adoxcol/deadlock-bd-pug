import type { Decision } from './director.js';

/**
 * Camera controllers turn director decisions into observer-client commands. The director never knows how
 * (or whether) they are delivered.
 *
 * Only `spec_player` is planned: it exists in Deadlock's console (string dump) and takes "name or slot".
 * Whether its slot is the telemetry `player_slot` is gate G4, and whether commands can be delivered over
 * netcon is gate G3; both are unverified until the Phase 0 tests. Shot kinds (POV/chase/overhead) are not
 * turned into commands yet, because the matching console commands are unverified.
 */

export interface CameraController {
  readonly name: string;
  /** False for controllers that only log (shadow mode). */
  readonly sendsCommands: boolean;
  /** Returns the commands sent (or, for shadow mode, the ones that would have been sent). */
  apply(decision: Decision): Promise<string[]>;
}

/**
 * How `spec_player` names a hero (its help text says "by name or slot"). Which works, and whether the slot is the
 * telemetry `player_slot`, is gate G4: the probe's `:walk` shows it. `offset` covers a consistent n±1 difference.
 */
export type Targeting = { by: 'slot'; offset: number } | { by: 'name' };

/** The `spec_player` command for one hero, or null when telemetry hasn't sent what the targeting needs. */
export function targetCommand(t: Targeting, hero: { slot: number | null; name: string | null } | undefined): string | null {
  if (!hero) return null;
  if (t.by === 'slot') return hero.slot === null ? null : `spec_player ${hero.slot + t.offset}`;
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

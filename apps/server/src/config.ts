import { z } from 'zod';

const bool = z.enum(['true', 'false']).default('false').transform((v) => v === 'true');
const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().default(3001),
  PUBLIC_URL: z.string().url().default('http://localhost:5173'),
  DATABASE_URL: z.string().optional(),
  REDIS_URL: z.string().optional(),
  SESSION_SECRET: z.string().min(32, 'SESSION_SECRET must be at least 32 chars'),
  TRUST_PROXY: bool,
  DISCORD_CLIENT_ID: z.string().optional(),
  DISCORD_CLIENT_SECRET: z.string().optional(),
  DISCORD_BOT_TOKEN: z.string().optional(),
  DISCORD_GUILD_ID: z.string().optional(),
  OWNER_DISCORD_IDS: z.string().default(''),
  /** Public invite link shown on the landing page ("Join Discord"). */
  DISCORD_INVITE_URL: z.string().url().optional(),
  DEADLOCK_API_URL: z.string().url().default('https://api.deadlock-api.com'),
  DEADLOCK_API_KEY: z.string().optional(),
  LIVE_EVENTS_URL: z.string().url().optional(),
  /** Observer test kit: when set, raw live-events for every tracked match are also saved here as gzipped NDJSON. Contains Steam IDs and names. */
  LIVE_RECORD_DIR: z.string().min(1).optional().catch(undefined),
  /** Smart Observer: run the camera director in shadow mode on every live match. Staff-only decisions; it sends no camera commands. */
  OBSERVER_SHADOW: bool,
  /** Director profile JSON (any subset of DEFAULT_PROFILE in observer/profiles.ts). Unset: the untuned default profile. */
  OBSERVER_PROFILE: z.string().min(1).optional().catch(undefined),
  /** deadlock-api ServerRegion (snake_case), e.g. singapore, hong_kong, japan, eu_london. */
  DEADLOCK_LOBBY_REGION: z.string().regex(/^[a-z_]+$/).default('singapore'),
  PUBLIC_LIVE_DELAY_SEC: z.coerce.number().default(120),
  SIMULATION_MODE: bool,
  /** Built web app (apps/web/dist). When set, the server also serves the website, so one container ships both. */
  WEB_DIST_DIR: z.string().optional(),
});

export type Config = z.infer<typeof schema>;
export function loadConfig(env = process.env): Config {
  const c = schema.parse(env);
  if (c.NODE_ENV === 'production' && c.SIMULATION_MODE) console.warn('[config] SIMULATION_MODE is on in production — simulated data is flagged and never rated.');
  return c;
}

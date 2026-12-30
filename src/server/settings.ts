import { eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "./db/client";
import { settings } from "./db/schema";
import { setLogLevel } from "./logger";
import { MAX_AGE_MINUTES, TAG_POLICIES } from "../shared/images";
import { DEFAULT_TIME_PREFERENCES, TIME_FORMATS, TIME_STYLES, isValidTimeZone } from "../shared/time";

export const appSettingsSchema = z.object({
  agentUpdateCheckMinutes: z.number().int().min(5).max(1440).default(15),
  /** How often registries are asked for newer images. */
  imageCheckMinutes: z.number().int().min(15).max(10_080).default(360),
  /** Which newer version tags count, unless an image overrides it. */
  tagPolicy: z.enum(TAG_POLICIES).default("major"),
  /** Minutes a release has to be out before it is reported, unless a service or group overrides it. */
  minAgeMinutes: z.number().int().min(0).max(MAX_AGE_MINUTES).default(1440),
  /** Failed checks in a row before an image counts as failing and is notified. */
  failedChecksBeforeAlert: z.number().int().min(1).max(20).default(4),
  /** One notification for all updates instead of one per image. */
  groupUpdates: z.boolean().default(true),
  /** Show the names of Coolify resources instead of the ids Coolify gives their projects. */
  coolifyNames: z.boolean().default(true),
  /** Show the short digest of images that state no version, unless a service or group overrides it. */
  showDigests: z.boolean().default(false),
  eventRetentionDays: z.number().int().min(1).max(3650).default(90),
  /** Lines below this level are not logged. Null uses LOG_LEVEL. */
  logLevel: z.enum(["debug", "info", "warn", "error"]).nullable().default(null),
  time: z
    .object({
      timezone: z.string().refine(isValidTimeZone, "Unknown timezone").nullable().default(null),
      timeFormat: z.enum(TIME_FORMATS).default("auto"),
      timeStyle: z.enum(TIME_STYLES).default("relative"),
    })
    .default(DEFAULT_TIME_PREFERENCES),
  templates: z
    .record(z.string().max(64), z.object({ title: z.string().max(500), body: z.string().max(4000) }))
    .default({}),
});

export type AppSettings = z.infer<typeof appSettingsSchema>;

const KEY = "app";
let cache: AppSettings | null = null;

function remember(next: AppSettings): AppSettings {
  cache = next;
  setLogLevel(next.logLevel);
  return next;
}

export function getSettings(): AppSettings {
  if (cache) return cache;
  const row = db.select().from(settings).where(eq(settings.key, KEY)).get();
  const raw = row ? JSON.parse(row.value) : {};
  const parsed = appSettingsSchema.safeParse(raw);
  return remember(parsed.success ? parsed.data : appSettingsSchema.parse({}));
}

export function updateSettings(patch: Partial<AppSettings>): AppSettings {
  const next = appSettingsSchema.parse({ ...getSettings(), ...patch });
  const value = JSON.stringify(next);
  db.insert(settings)
    .values({ key: KEY, value })
    .onConflictDoUpdate({ target: settings.key, set: { value, updatedAt: new Date() } })
    .run();
  return remember(next);
}

/** The timezone for schedules and notifications. Undefined is the one of the process. */
export const serverTimeZone = () => getSettings().time.timezone ?? (process.env.TZ || undefined);

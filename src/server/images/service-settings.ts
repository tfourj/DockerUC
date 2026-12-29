import { and, eq, isNotNull } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client";
import { containers, serviceUpdates, settingsGroups } from "../db/schema";
import { getSettings } from "../settings";
import { BACKUP_MODES } from "../../shared/backups";
import { MAX_AGE_MINUTES, TAG_POLICIES, type TagPolicy } from "../../shared/images";

type ServiceUpdateRow = typeof serviceUpdates.$inferSelect;
export type GroupRow = typeof settingsGroups.$inferSelect;

export const serviceSettingsSchema = z.object({
  autoUpdate: z.boolean().nullable(),
  backupMode: z.enum(BACKUP_MODES).nullable(),
  policy: z.enum(TAG_POLICIES).nullable(),
  minAgeMinutes: z.number().int().min(0).max(MAX_AGE_MINUTES).nullable(),
  prereleases: z.boolean(),
  ignored: z.boolean(),
  showDigest: z.boolean().nullable(),
});

export type ServiceSettings = z.infer<typeof serviceSettingsSchema>;

export const DEFAULT_SERVICE_SETTINGS: ServiceSettings = {
  autoUpdate: null,
  backupMode: null,
  policy: null,
  minAgeMinutes: null,
  prereleases: false,
  ignored: false,
  showDigest: null,
};

/** The settings that count for a service: those of its group, else its own. */
export function settingsOf(update: ServiceUpdateRow | null, group: GroupRow | null): ServiceSettings {
  const { autoUpdate, backupMode, policy, minAgeMinutes, prereleases, ignored, showDigest } =
    group ?? update ?? DEFAULT_SERVICE_SETTINGS;
  return { autoUpdate, backupMode, policy, minAgeMinutes, prereleases, ignored, showDigest };
}

type ServiceId = Pick<ServiceUpdateRow, "serverId" | "project" | "service">;

/** Whether a service shows digests where its image states no version. */
export function showsDigest({ serverId, project, service }: ServiceId): boolean {
  const row = db
    .select({ update: serviceUpdates, group: settingsGroups })
    .from(serviceUpdates)
    .leftJoin(settingsGroups, eq(settingsGroups.id, serviceUpdates.groupId))
    .where(
      and(
        eq(serviceUpdates.serverId, serverId),
        eq(serviceUpdates.project, project),
        eq(serviceUpdates.service, service),
      ),
    )
    .get();
  return settingsOf(row?.update ?? null, row?.group ?? null).showDigest ?? getSettings().showDigests;
}

/** What versions to look for, and how old one has to be. */
export type Need = { policy: TagPolicy; prereleases: boolean; minAgeMinutes: number };

/** What the services of each image need to know. Images that all their services ignore are left out. */
export function imageNeeds(key?: string): Map<string, Need[]> {
  const sameService = and(
    eq(serviceUpdates.serverId, containers.serverId),
    eq(serviceUpdates.project, containers.project),
    eq(serviceUpdates.service, containers.service),
  );
  const rows = db
    .select({ key: containers.imageKey, update: serviceUpdates, group: settingsGroups })
    .from(containers)
    .leftJoin(serviceUpdates, sameService)
    .leftJoin(settingsGroups, eq(settingsGroups.id, serviceUpdates.groupId))
    .where(key ? eq(containers.imageKey, key) : isNotNull(containers.imageKey))
    .all();
  const defaults = getSettings();
  const needs = new Map<string, Need[]>();
  for (const { key, update, group } of rows) {
    const { ignored, prereleases, ...own } = settingsOf(update, group);
    if (ignored) continue;
    const policy = own.policy ?? defaults.tagPolicy;
    const minAgeMinutes = own.minAgeMinutes ?? defaults.minAgeMinutes;
    const known = needs.get(key!) ?? [];
    const same = known.find((need) => need.policy === policy && need.prereleases === prereleases);
    if (same) same.minAgeMinutes = Math.max(same.minAgeMinutes, minAgeMinutes);
    else needs.set(key!, [...known, { policy, prereleases, minAgeMinutes }]);
  }
  return needs;
}

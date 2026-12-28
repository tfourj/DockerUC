import { eq, inArray } from "drizzle-orm";
import { db } from "../db/client";
import { containers, images, servers } from "../db/schema";
import { getSettings } from "../settings";
import { evaluateImage, parseImageRef, registryUrl } from "../../shared/images";
import { compareNames } from "../../shared/sort";

export type ContainerRow = typeof containers.$inferSelect;
export type ImageRow = typeof images.$inferSelect;

export function evaluateRow(container: ContainerRow, image: ImageRow | null) {
  const { minAgeDays, failedChecksBeforeAlert } = getSettings();
  const remote = image && {
    ...image,
    minAgeDays: image.minAgeDays ?? minAgeDays,
    failing: image.failures >= failedChecksBeforeAlert,
  };
  return evaluateImage(container, remote);
}

/** A service with its image and update state, for the UI. */
function serialize(container: ContainerRow, serverName: string, image: ImageRow | null) {
  const { notifiedTarget, ...rest } = container;
  const ref = parseImageRef(container.image);
  return {
    ...rest,
    serverName,
    ...evaluateRow(container, image),
    registryUrl: ref ? registryUrl(ref) : null,
    latestDigest: image?.digest ?? null,
    latestCreatedAt: image?.createdAt ?? null,
    checkedAt: image?.checkedAt ?? null,
    checkError: image?.error ?? null,
    policy: image?.policy ?? null,
    ignored: image?.ignored ?? false,
    skippedTarget: image?.skippedTarget ?? null,
    prereleases: image?.prereleases ?? false,
    minAgeDays: image?.minAgeDays ?? null,
  };
}

export type ImageView = ReturnType<typeof serialize>;

/** Services of all servers or one, ordered by server, project and service. Projects come before single containers. */
export function listImages(serverId?: string): ImageView[] {
  return db
    .select({ container: containers, serverName: servers.name, image: images })
    .from(containers)
    .innerJoin(servers, eq(servers.id, containers.serverId))
    .leftJoin(images, eq(images.key, containers.imageKey))
    .where(serverId ? eq(containers.serverId, serverId) : undefined)
    .all()
    .map((row) => serialize(row.container, row.serverName, row.image))
    .sort(
      (a, b) =>
        compareNames(a.serverName, b.serverName) ||
        Number(!a.project) - Number(!b.project) ||
        compareNames(a.project, b.project) ||
        compareNames(a.service, b.service),
    );
}

/** Image keys used by a server, or by all of them. */
export function usedImageKeys(serverId?: string): string[] {
  const rows = db
    .selectDistinct({ key: containers.imageKey })
    .from(containers)
    .where(serverId ? eq(containers.serverId, serverId) : undefined)
    .all();
  return rows.map((row) => row.key).filter((key): key is string => key !== null);
}

export function imageRows(keys: string[]): ImageRow[] {
  return keys.length ? db.select().from(images).where(inArray(images.key, keys)).all() : [];
}

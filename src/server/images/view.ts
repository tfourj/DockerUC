import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { db } from "../db/client";
import { agents, backups, containers, images, servers, serviceUpdates } from "../db/schema";
import { getSettings } from "../settings";
import { evaluateImage, newerBuild, parseImageRef, registryUrl } from "../../shared/images";
import { compareNames } from "../../shared/sort";
import { namesOf } from "./names";

export type ContainerRow = typeof containers.$inferSelect;
export type ImageRow = typeof images.$inferSelect;

export type ServiceUpdateRow = typeof serviceUpdates.$inferSelect;

/** An update that got no answer for this long, for example because the agent is gone, no longer counts as running. */
export const UPDATE_TTL_MS = 25 * 60_000;

export function isUpdating(update: ServiceUpdateRow | null, now = Date.now()): boolean {
  return update?.status === "updating" && now - (update.changedAt?.getTime() ?? 0) < UPDATE_TTL_MS;
}

function remoteOf(image: ImageRow | null) {
  const { minAgeMinutes, failedChecksBeforeAlert } = getSettings();
  return (
    image && {
      ...image,
      minAgeMinutes: image.minAgeMinutes ?? minAgeMinutes,
      failing: image.failures >= failedChecksBeforeAlert,
    }
  );
}

export function evaluateRow(container: ContainerRow, image: ImageRow | null) {
  return evaluateImage(container, remoteOf(image));
}

/** Services with everything that decides about their updates. */
export function serviceRows(serverId?: string) {
  const sameService = and(
    eq(serviceUpdates.serverId, containers.serverId),
    eq(serviceUpdates.project, containers.project),
    eq(serviceUpdates.service, containers.service),
  );
  const rows = db
    .select({ container: containers, server: servers, image: images, update: serviceUpdates, agent: agents })
    .from(containers)
    .innerJoin(servers, eq(servers.id, containers.serverId))
    .leftJoin(agents, eq(agents.serverId, containers.serverId))
    .leftJoin(images, eq(images.key, containers.imageKey))
    .leftJoin(serviceUpdates, sameService)
    .where(serverId ? eq(containers.serverId, serverId) : undefined)
    .all();
  return rows.map((row) => ({ ...row, container: { ...row.container, ...namesOf(row.container) } }));
}

export type ServiceRow = ReturnType<typeof serviceRows>[number];

/** The build and versions that can be installed, and whether the build is installed by itself. */
export function updatePlan({ container, server, image, update, agent }: ServiceRow) {
  const installable = agent?.canUpdate && container.state === "running" && !container.image.includes("@");
  const { offers } = evaluateRow(container, image);
  const build = installable ? newerBuild(container, offers) : null;
  // Agents that can start containers can also change the version.
  const newer = installable && agent.canControl ? offers.filter(({ level }) => level !== "rebuild") : [];
  const versions = newer.filter(({ status }) => status === "update" || status === "waiting").map((o) => o.latest!);
  return { build, versions, auto: !!agent?.canUpdate && (update?.autoUpdate ?? server.autoUpdate) };
}

/** Projects that are being backed up or restored, by server. */
function busyProjects() {
  const active = and(inArray(backups.status, ["running", "restoring"]), isNotNull(backups.serverId));
  const rows = db.select().from(backups).where(active).all();
  return new Map(rows.map((row) => [`${row.serverId}\n${row.project || `/${row.service}`}`, row.status]));
}

/** A service with its image and update state, for the UI. */
function serialize(row: ServiceRow, busy: ReturnType<typeof busyProjects>) {
  const { container, server, image, update, agent } = row;
  const plan = updatePlan(row);
  const evaluation = evaluateRow(container, image);
  const failed = update?.error && evaluation.offers.some(({ target }) => target === update.target);
  const ref = parseImageRef(container.image);
  return {
    ...container,
    serverName: server.name,
    ...evaluation,
    registryUrl: ref ? registryUrl(ref) : null,
    latestCreatedAt: image?.createdAt ?? null,
    checkedAt: image?.checkedAt ?? null,
    checkError: image?.error ?? null,
    policy: image?.policy ?? null,
    ignored: image?.ignored ?? false,
    prereleases: image?.prereleases ?? false,
    minAgeMinutes: image?.minAgeMinutes ?? null,
    ...plan,
    canUpdate: agent?.canUpdate ?? false,
    autoUpdate: update?.autoUpdate ?? null,
    canControl: agent?.canControl ?? false,
    canBackup: agent?.canBackup ?? false,
    backupMode: update?.backupMode ?? null,
    /** Whether its project is being backed up or restored. */
    busy: busy.get(`${server.id}\n${container.project || `/${container.service}`}`) ?? null,
    updating: isUpdating(update),
    updateError: failed ? update.error : null,
  };
}

export type ImageView = ReturnType<typeof serialize>;

/** Services of all servers or one, ordered by server, project and service. Projects come before single containers. */
export function listImages(serverId?: string): ImageView[] {
  const busy = busyProjects();
  return serviceRows(serverId)
    .map((row) => serialize(row, busy))
    .sort(
      (a, b) =>
        compareNames(a.serverName, b.serverName) ||
        Number(!a.project) - Number(!b.project) ||
        compareNames(a.projectName, b.projectName) ||
        compareNames(a.project, b.project) ||
        compareNames(a.serviceName, b.serviceName),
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

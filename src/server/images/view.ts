import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { isAgentImage, neededServerVersion } from "../agents/compatibility";
import { db } from "../db/client";
import { agents, backups, containers, images, servers, serviceUpdates, settingsGroups } from "../db/schema";
import { getSettings } from "../settings";
import { evaluateImage, newerBuilds, newerTags, parseImageRef, registryUrl } from "../../shared/images";
import { compareNames } from "../../shared/sort";
import { namesOf } from "./names";
import { settingsOf } from "./service-settings";

export type ContainerRow = typeof containers.$inferSelect;
export type ImageRow = typeof images.$inferSelect;

export type ServiceUpdateRow = typeof serviceUpdates.$inferSelect;

/** An update that got no answer for this long, for example because the agent is gone, no longer counts as running. */
export const UPDATE_TTL_MS = 25 * 60_000;

export function isUpdating(update: ServiceUpdateRow | null, now = Date.now()): boolean {
  return update?.status === "updating" && now - (update.changedAt?.getTime() ?? 0) < UPDATE_TTL_MS;
}

/** What the registry offers, as far as the settings of the service allow it. */
function remoteOf({ image, settings, update }: ServiceRow) {
  if (!image) return null;
  const { minAgeMinutes, failedChecksBeforeAlert, tagPolicy, showDigests } = getSettings();
  const { policy, prereleases, ignored } = settings;
  const tags = image.newer.map(({ tag }) => tag);
  const { minors, majors } = newerTags(image.tag, tags, policy ?? tagPolicy, prereleases);
  const known = (tag: string) => image.newer.find((newer) => newer.tag === tag)!;
  return {
    ...image,
    minors: minors.map(known),
    majors: majors.map(known),
    ignored,
    prereleases,
    skipped: update?.skipped ?? [],
    minAgeMinutes: settings.minAgeMinutes ?? minAgeMinutes,
    showDigest: settings.showDigest ?? showDigests,
    failing: image.failures >= failedChecksBeforeAlert,
  };
}

export const evaluateRow = (row: ServiceRow) => evaluateImage(row.container, remoteOf(row));

/** Services with everything that decides about their updates. */
export function serviceRows(serverId?: string) {
  const sameService = and(
    eq(serviceUpdates.serverId, containers.serverId),
    eq(serviceUpdates.project, containers.project),
    eq(serviceUpdates.service, containers.service),
  );
  const rows = db
    .select({
      container: containers,
      server: servers,
      image: images,
      update: serviceUpdates,
      group: settingsGroups,
      agent: agents,
    })
    .from(containers)
    .innerJoin(servers, eq(servers.id, containers.serverId))
    .leftJoin(agents, eq(agents.serverId, containers.serverId))
    .leftJoin(images, eq(images.key, containers.imageKey))
    .leftJoin(serviceUpdates, sameService)
    .leftJoin(settingsGroups, eq(settingsGroups.id, serviceUpdates.groupId))
    .where(serverId ? eq(containers.serverId, serverId) : undefined)
    .all();
  return rows.map((row) => ({
    ...row,
    container: { ...row.container, ...namesOf(row.container) },
    settings: settingsOf(row.update, row.group),
  }));
}

export type ServiceRow = ReturnType<typeof serviceRows>[number];

/** The builds and versions that can be installed, and whether the first build is installed by itself. */
export function updatePlan(row: ServiceRow) {
  const { container, server, settings, agent } = row;
  const installable = agent?.canUpdate && container.state === "running" && !container.image.includes("@");
  const { offers } = evaluateRow(row);
  const builds = installable ? newerBuilds(container, offers) : [];
  // Agents that can start containers can also change the version.
  const newer = installable && agent.canControl ? offers.filter(({ level }) => level !== "rebuild") : [];
  const versions = newer.filter(({ status }) => status === "update" || status === "waiting").map((o) => o.latest!);
  const auto = !!agent?.canUpdate && (settings.autoUpdate ?? server.autoUpdate);
  /** DockerUC version that has to be installed before its agent is updated. */
  const needsServer = builds.length + versions.length && isAgentImage(container.image) ? neededServerVersion() : null;
  return { build: builds[0] ?? null, builds, versions, auto, needsServer };
}

/** Projects that are being backed up or restored, by server. */
function busyProjects() {
  const active = and(inArray(backups.status, ["running", "restoring"]), isNotNull(backups.serverId));
  const rows = db.select().from(backups).where(active).all();
  return new Map(rows.map((row) => [`${row.serverId}\n${row.project || `/${row.service}`}`, row.status]));
}

/** A service with its image and update state, for the UI. */
function serialize(row: ServiceRow, busy: ReturnType<typeof busyProjects>) {
  const { container, server, image, update, group, settings, agent } = row;
  const plan = updatePlan(row);
  const evaluation = evaluateRow(row);
  const failed = update?.error && evaluation.offers.some(({ target }) => target === update.target);
  const ref = parseImageRef(container.image);
  return {
    ...container,
    serverName: server.name,
    ...evaluation,
    registryUrl: ref ? registryUrl(ref) : null,
    /** The build the tag points at now. */
    latestDigest: image?.digest ?? null,
    latestCreatedAt: image?.createdAt ?? null,
    checkedAt: image?.checkedAt ?? null,
    checkError: image?.error ?? null,
    ...settings,
    group: group && { id: group.id, name: group.name },
    ...plan,
    canUpdate: agent?.canUpdate ?? false,
    canControl: agent?.canControl ?? false,
    canBackup: agent?.canBackup ?? false,
    /** Whether its project is backed up before each update. */
    backupFirst: (settings.backupMode ?? server.backupMode) !== "off",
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

/** Version of an installed build, when it is or was behind the tag. */
export function knownVersion(image: ImageRow, digests: string[]): string | null {
  return [image, ...image.builds].find(({ digest }) => digest && digests.includes(digest))?.version ?? null;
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

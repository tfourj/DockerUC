import { eq } from "drizzle-orm";
import { awaitsRelease, updateServerFirst } from "../agents/compatibility";
import { agentHub } from "../agents/hub";
import { activeBackup, onBackup, onRestore, startBackup } from "../backups/jobs";
import { db } from "../db/client";
import { agents, images, serviceUpdates } from "../db/schema";
import { emitEvent } from "../events";
import { createLogger } from "../logger";
import { abandonRun, activeRun, beginRun, finishRun, releaseRun } from "../scripts/runner";
import { runBefore, strandedRuns } from "../scripts/runner";
import { imageKey, parseImageRef, tagTarget } from "../../shared/images";
import { serviceLabel } from "../../shared/names";
import { isUpdating, serviceRows, UPDATE_TTL_MS, updatePlan, type ServiceRow, type ServiceUpdateRow } from "./view";

const log = createLogger("updates");

/** A build that could not be installed, for example because a pull failed, is tried again after this long. */
const RETRY_MS = 6 * 3600_000;

type ServiceId = Pick<ServiceUpdateRow, "serverId" | "project" | "service">;

export function saveServiceUpdate(id: ServiceId, set: Partial<ServiceUpdateRow>) {
  const { serverId, project, service } = id;
  db.insert(serviceUpdates)
    .values({ serverId, project, service, ...set })
    .onConflictDoUpdate({
      target: [serviceUpdates.serverId, serviceUpdates.project, serviceUpdates.service],
      set,
    })
    .run();
}

/** What to install: a build of the tag in use, or with `tag` a newer version. */
type Install = { image: string; digest: string; tag?: string };

const targetOf = ({ digest, tag }: Pick<Install, "digest" | "tag">) => (tag ? tagTarget(tag) : digest);

function markUpdating(id: ServiceId, install: Install) {
  saveServiceUpdate(id, { status: "updating", target: targetOf(install), error: null, changedAt: new Date() });
}

function sendUpdate(agentId: string, id: ServiceId, { image, digest, tag }: Install) {
  const install = { image, digest, tag };
  markUpdating(id, install);
  const { project, service } = id;
  const payload = { project, service, image, digest, ...(tag ? { tag } : {}) };
  const send = () => {
    log.info("container update started", { serverId: id.serverId, ...payload });
    agentHub.send(agentId, "update-container", { ttlMs: UPDATE_TTL_MS, payload });
  };
  const run = beginRun(id, { on: "update", service, image, tag });
  if (!run) return void send();
  void runBefore(run)
    .then((error) => {
      if (error) return endUpdate(id, targetOf(install), error, "failed");
      // The steps before may have taken a while.
      markUpdating(id, install);
      send();
      releaseRun(run);
    })
    .catch((error) => log.error("could not start an update", { error }));
}

/**
 * Has the agent install the newer build, or the build or version that is given, after a backup where that is turned on.
 * Returns why that is not possible, or null once it was asked.
 */
export function startUpdate(row: ServiceRow, chosen?: { tag?: string; digest: string }): string | null {
  const { container, agent, update, settings, server } = row;
  const { build: newer, builds, versions, needsServer } = updatePlan(row);
  const build = chosen ?? newer;
  const tag = chosen?.tag;
  if (!agent?.canUpdate) return "container updates are not allowed on this server";
  if (!agentHub.isConnected(agent.id)) return "agent is not connected";
  if (isUpdating(update)) return "the update is already running";
  if (!build) return "there is no newer build of this tag to install";
  if (tag && !agent.canControl) return "this needs a newer agent";
  const offered = tag ? versions.includes(tag) : builds.some(({ digest }) => digest === build.digest);
  if (!offered) return "this version is not offered any more";
  if (needsServer) return updateServerFirst(needsServer);
  if (activeBackup(server.id)) return "a backup or restore is running on this server";
  if (activeRun(server.id)) return "a script is running on this server";
  const { service, image } = container;
  const mode = settings.backupMode ?? server.backupMode;
  const install: Install = { image, digest: build.digest, ...(tag ? { tag } : {}) };
  if (mode === "off") {
    sendUpdate(agent.id, container, install);
    return null;
  }
  const options = { stop: mode === "stop", folders: server.backupFolders, update: { service, ...install } };
  const error = startBackup(container, options);
  if (error) return `it cannot be backed up first: ${error}`;
  markUpdating(container, install);
  return null;
}

/**
 * Whether an automatic update may start. A build that was rolled back waits for the next one, or for the user. After
 * a success the agent's next report can take a moment, so the same build is not requested again meanwhile.
 */
export function mayAutoUpdate(update: ServiceUpdateRow | null, digest: string, now = Date.now()): boolean {
  if (update?.target !== digest) return true;
  if (update.status === "rolled_back") return false;
  return now - (update.changedAt?.getTime() ?? 0) >= (update.status === "failed" ? RETRY_MS : UPDATE_TTL_MS);
}

/** Whether a build came before the one that was rolled back, or before a restore. It is not installed by itself. */
function isBeforeRollback({ update, image }: ServiceRow, digest: string): boolean {
  if (update?.status !== "rolled_back" || !image) return false;
  const order = [image.digest, ...image.builds.map((build) => build.digest)];
  const rolledBack = order.indexOf(update.target);
  return rolledBack >= 0 && order.indexOf(digest) > rolledBack;
}

/** Whether a service has a build that is installed by itself as soon as its server is free. */
function isDue(row: ServiceRow): boolean {
  const { build, auto, needsServer } = updatePlan(row);
  if (!auto || needsServer || !build?.ready || awaitsRelease(row.container.image, build.latest)) return false;
  if (isUpdating(row.update) || isBeforeRollback(row, build.digest)) return false;
  return mayAutoUpdate(row.update, build.digest);
}

/** Why no automatic update can start on a server now, or null when one can. Takes all services of the server. */
function blockedBy(rows: ServiceRow[]): string | null {
  const { server, agent } = rows[0]!;
  const updating = rows.find((row) => isUpdating(row.update));
  if (updating) return `Waiting for ${updating.container.serviceName} to finish updating`;
  const backup = activeBackup(server.id);
  if (backup) return `Waiting for a ${backup.status === "restoring" ? "restore" : "backup"} to finish`;
  if (activeRun(server.id)) return "Waiting for a script to finish";
  if (!agent || !agentHub.isConnected(agent.id)) return "Waiting for the agent to connect";
  return null;
}

function rowsByServer(serverId?: string): ServiceRow[][] {
  const byServer = new Map<string, ServiceRow[]>();
  for (const row of serviceRows(serverId)) {
    byServer.set(row.server.id, [...(byServer.get(row.server.id) ?? []), row]);
  }
  return [...byServer.values()];
}

/** Why each due automatic update has not started yet, by container id. */
export function queuedUpdates(serverId?: string): Map<string, string> {
  const queued = new Map<string, string>();
  for (const rows of rowsByServer(serverId)) {
    const due = rows.filter(isDue);
    if (!due.length) continue;
    const blocked = blockedBy(rows);
    const next = due[0]!.container;
    for (const { container } of due) {
      const turn = container === next ? "Starts within a minute" : `Waiting for ${next.serviceName} to update first`;
      queued.set(container.id, blocked ?? turn);
    }
  }
  return queued;
}

/** Starts the next automatic update on every server, or on one. Each server updates one service at a time. */
export function runAutoUpdates(serverId?: string) {
  for (const rows of rowsByServer(serverId)) {
    if (blockedBy(rows)) continue;
    const next = rows.find(isDue);
    if (!next) continue;
    const { container, server } = next;
    log.info("starting automatic update", { server: server.name, service: serviceLabel(container) });
    const error = startUpdate(next);
    if (error) updateFailed(container, updatePlan(next).build!.digest, error, "failed");
  }
}

function findService({ serverId, project, service }: ServiceId): ServiceRow | undefined {
  const same = ({ container }: ServiceRow) => container.project === project && container.service === service;
  return serviceRows(serverId).find(same);
}

function notifyFailure(row: ServiceRow, error: string) {
  const { container, server } = row;
  const { projectName, serviceName, image } = container;
  emitEvent({
    type: "container_update_failed",
    serverId: server.id,
    title: `Could not update ${serviceName} on ${server.name}`,
    message: `${serviceLabel(container)} on ${server.name} was not updated: ${error}`,
    data: { server: server.name, project: projectName, service: serviceName, image, error },
  });
}

function updateFailed(id: ServiceId, target: string, error: string, status: "failed" | "rolled_back") {
  const row = findService(id);
  // A repeated attempt at the same build fails quietly.
  const known = row?.update?.notifiedTarget === target;
  log.warn("container update failed", { project: id.project, service: id.service, error, status });
  saveServiceUpdate(id, { status, target, error, notifiedTarget: target, changedAt: new Date() });
  if (row && !known) notifyFailure(row, error);
}

/** Runs the scripts that wait for an update, and then the next update. */
function afterUpdate({ serverId }: ServiceId, error: string | null) {
  finishRun(serverId, null, error, () => runAutoUpdates(serverId));
}

function endUpdate(id: ServiceId, target: string, error: string, status: "failed" | "rolled_back") {
  updateFailed(id, target, error, status);
  afterUpdate(id, error);
}

/** Ends updates whose scripts were interrupted by a restart, or whose agent never answered. */
export function checkUpdateScripts() {
  for (const run of strandedRuns()) {
    if (run.backupId) continue;
    const update = findService(run)?.update ?? null;
    if (run.phase === "after") void abandonRun(run);
    else if (run.phase === "before") endUpdate(run, update?.target ?? "", "DockerUC was restarted", "failed");
    else if (!isUpdating(update)) afterUpdate(run, "the agent did not answer");
  }
}

/** Goes on with the update that waited for a backup. Without a backup there is no update. */
onBackup(({ serverId, project, update }, error) => {
  if (!serverId) return;
  if (update) {
    const id = { serverId, project, service: update.service };
    const agent = findService(id)?.agent;
    if (error) updateFailed(id, targetOf(update), `the backup before it failed: ${error}`, "failed");
    else if (agent) sendUpdate(agent.id, id, update);
    else saveServiceUpdate(id, { status: null });
  }
  runAutoUpdates(serverId);
});

/** The builds newer than a restored backup are not installed again by themselves. */
onRestore(({ serverId, project, service, images: restored }, error) => {
  if (!serverId || error) return;
  for (const row of serviceRows(serverId)) {
    const { container, image } = row;
    if (container.project !== project || (!project && container.service !== service)) continue;
    // The backup may bring back an earlier tag, which the agent has not reported yet.
    const saved = restored.find((entry) => entry.service === container.service);
    const ref = saved && parseImageRef(saved.image);
    const key = ref && imageKey(ref);
    const known = key ? db.select().from(images).where(eq(images.key, key)).get() : image;
    const target = known?.digest;
    if (!target || target === saved?.digest || (!saved && container.digests.includes(target))) continue;
    saveServiceUpdate(container, { status: "rolled_back", target, error: null, changedAt: new Date() });
  }
});

agentHub.onAck((command, ack) => {
  const { payload } = command;
  if (command.type !== "update-container" || !payload) return;
  const agent = db.select().from(agents).where(eq(agents.id, command.agentId)).get();
  if (!agent) return;
  const { project = "", service = "", digest = "", tag } = payload;
  const target = targetOf({ digest, tag });
  const id = { serverId: agent.serverId, project, service };
  if (ack.ok) {
    log.info("container update done", { ...id, target });
    saveServiceUpdate(id, { status: null, target, error: null, changedAt: new Date() });
    afterUpdate(id, null);
  } else {
    endUpdate(id, target, ack.error ?? "unknown error", ack.result?.rolledBack === true ? "rolled_back" : "failed");
  }
});

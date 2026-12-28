import { eq } from "drizzle-orm";
import { agentHub } from "../agents/hub";
import { db } from "../db/client";
import { agents, serviceUpdates } from "../db/schema";
import { emitEvent } from "../events";
import { createLogger } from "../logger";
import { serviceLabel } from "../../shared/images";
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

/** Has the agent install the newer build. Returns why that is not possible, or null once it was asked. */
export function startUpdate(row: ServiceRow): string | null {
  const { container, agent, update } = row;
  const { build } = updatePlan(row);
  if (!agent?.canUpdate) return "container updates are not allowed on this server";
  if (!agentHub.isConnected(agent.id)) return "agent is not connected";
  if (isUpdating(update)) return "the update is already running";
  if (!build) return "there is no newer build of this tag to install";
  const { project, service, image } = container;
  saveServiceUpdate(container, { status: "updating", target: build.digest, error: null, changedAt: new Date() });
  agentHub.send(agent.id, "update-container", {
    ttlMs: UPDATE_TTL_MS,
    payload: { project, service, image, digest: build.digest },
  });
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

/** Starts the next automatic update on every server, or on one. Each server updates one service at a time. */
export function runAutoUpdates(serverId?: string) {
  const byServer = new Map<string, ServiceRow[]>();
  for (const row of serviceRows(serverId)) {
    byServer.set(row.server.id, [...(byServer.get(row.server.id) ?? []), row]);
  }
  for (const rows of byServer.values()) {
    if (rows.some((row) => isUpdating(row.update))) continue;
    if (!rows[0]!.agent || !agentHub.isConnected(rows[0]!.agent.id)) continue;
    const next = rows.find((row) => {
      const { build, auto } = updatePlan(row);
      return auto && build?.ready && mayAutoUpdate(row.update, build.digest);
    });
    if (!next) continue;
    const { container, server } = next;
    log.info("starting automatic update", { server: server.name, service: serviceLabel(container) });
    startUpdate(next);
  }
}

function findService({ serverId, project, service }: ServiceId): ServiceRow | undefined {
  const same = ({ container }: ServiceRow) => container.project === project && container.service === service;
  return serviceRows(serverId).find(same);
}

function notifyFailure(row: ServiceRow, error: string) {
  const { container, server } = row;
  const { project, service, image } = container;
  emitEvent({
    type: "container_update_failed",
    serverId: server.id,
    title: `Could not update ${service} on ${server.name}`,
    message: `${serviceLabel(container)} on ${server.name} was not updated: ${error}`,
    data: { server: server.name, project, service, image, error },
  });
}

agentHub.onAck((command, ack) => {
  const { payload } = command;
  if (command.type !== "update-container" || !payload) return;
  const agent = db.select().from(agents).where(eq(agents.id, command.agentId)).get();
  if (!agent) return;
  const { project = "", service = "", digest = "" } = payload;
  const id = { serverId: agent.serverId, project, service };
  if (ack.ok) {
    saveServiceUpdate(id, { status: null, target: digest, error: null, changedAt: new Date() });
  } else {
    const error = ack.error ?? "unknown error";
    const row = findService(id);
    // A repeated attempt at the same build fails quietly.
    const known = row?.update?.notifiedTarget === digest;
    const status = ack.result?.rolledBack === true ? "rolled_back" : "failed";
    log.warn("container update failed", { service: serviceLabel({ project, service }), error, status });
    saveServiceUpdate(id, { status, target: digest, error, notifiedTarget: digest, changedAt: new Date() });
    if (row && !known) notifyFailure(row, error);
  }
  runAutoUpdates(agent.serverId);
});

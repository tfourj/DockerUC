import { inArray } from "drizzle-orm";
import { isAgentUpdating } from "./agents/releases";
import { kindOf, scopeLabel, scopeName, type BackupRow } from "./backups/jobs";
import { verifyingId, verifyProgress } from "./backups/verify";
import { db } from "./db/client";
import { agents, backups, scriptRuns, servers } from "./db/schema";
import { checkProgress } from "./images/checker";
import { isUpdating, serviceRows } from "./images/view";
import type { Job } from "../shared/jobs";

const BEFORE = "Running its scripts first";
const nameOf = ({ serverId, project, service }: Pick<BackupRow, "serverId" | "project" | "service">) =>
  serverId ? scopeName({ serverId, project, service }) : scopeLabel({ project, service });

function backupJob(row: BackupRow, kind: "backup" | "restore" | "verify"): Job {
  const { id, serverId, serverName, update, createdAt } = row;
  const before = kind === "backup" && update;
  const service = before && (serverId ? scopeName({ ...row, serverId }, update.service) : update.service);
  return {
    id: `${kind}-${id}`,
    kind,
    name: nameOf(row),
    serverId,
    serverName,
    detail: service ? `Before updating ${service}` : null,
    // Only the start of the backup itself is known.
    startedAt: kind === "backup" ? createdAt.getTime() : null,
    progress: kind === "verify" ? verifyProgress(id) : null,
    backupKind: kindOf(row),
  };
}

/** Everything DockerUC and its agents work on now. An update that waits for its backup is listed as that backup. */
export function runningJobs(): Job[] {
  const jobs: Job[] = [];
  const runs = db.select().from(scriptRuns).all();
  const active = db.select().from(backups).where(inArray(backups.status, ["running", "restoring"])).all();

  for (const row of active) {
    const job = backupJob(row, row.status === "restoring" ? "restore" : "backup");
    if (runs.some((run) => run.backupId === row.id && run.phase === "before")) job.detail = BEFORE;
    jobs.push(job);
  }
  const verifying = verifyingId();
  if (verifying) {
    const [row] = db.select().from(backups).where(inArray(backups.id, [verifying])).all();
    if (row) jobs.push(backupJob(row, "verify"));
  }

  for (const { container, server, update } of serviceRows()) {
    if (!isUpdating(update)) continue;
    const { project, service } = container;
    const waits = active.some((row) => {
      return row.serverId === server.id && row.project === project && row.update?.service === service;
    });
    if (waits) continue;
    const before = runs.some((run) => run.serverId === server.id && !run.backupId && run.phase === "before");
    jobs.push({
      id: `update-${container.id}`,
      kind: "update",
      name: container.serviceName,
      serverId: server.id,
      serverName: server.name,
      detail: before ? BEFORE : null,
      startedAt: update?.changedAt?.getTime() ?? null,
      progress: null,
    });
  }

  const names = new Map(db.select().from(servers).all().map(({ id, name }) => [id, name]));
  for (const run of runs) {
    // Until then it is part of the update or backup.
    if (run.phase !== "after") continue;
    const { id, serverId, project, service, backupId } = run;
    jobs.push({
      id: `script-${id}`,
      kind: "script",
      name: backupId ? nameOf(run) : scopeName({ serverId, project, service }, service),
      serverId,
      serverName: names.get(serverId) ?? null,
      detail: `After its ${backupId ? "backup" : "update"}`,
      startedAt: null,
      progress: null,
    });
  }

  for (const agent of db.select().from(agents).all()) {
    if (!isAgentUpdating(agent)) continue;
    const serverName = names.get(agent.serverId) ?? agent.hostname ?? "server";
    jobs.push({
      id: `agent-${agent.id}`,
      kind: "agent",
      name: serverName,
      serverId: agent.serverId,
      serverName: null,
      detail: null,
      startedAt: agent.updateCheckedAt?.getTime() ?? null,
      progress: null,
    });
  }

  const { running, done, total } = checkProgress();
  if (running) {
    const progress = { done, total };
    const none = { serverId: null, serverName: null, detail: null, startedAt: null };
    jobs.push({ id: "check", kind: "check", name: "", ...none, progress });
  }
  return jobs;
}

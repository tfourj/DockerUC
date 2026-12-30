import { hkdfSync } from "node:crypto";
import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { agentHub } from "../agents/hub";
import { db } from "../db/client";
import { agents, backups, backupSchedules, containers, servers } from "../db/schema";
import { env } from "../env";
import { emitEvent } from "../events";
import { namesOf } from "../images/names";
import { isUpdating, serviceRows } from "../images/view";
import { createLogger } from "../logger";
import { serverTimeZone } from "../settings";
import { abandonRun, activeRun, beginRun, finishRun, releaseRun } from "../scripts/runner";
import { runBefore, selectedFiles, strandedRuns, type SelectedFiles } from "../scripts/runner";
import type { BackupImage, BackupKind, BackupSource } from "../../shared/backups";
import { isInside } from "../../shared/scripts";
import { keptBackups } from "./retention";
import { getStorage, storageClient } from "./storage";

const log = createLogger("backups");

/** Time limit of a backup or restore. Keep in sync with agent/cmd/dockeruc-agent/backup.go. */
const JOB_MS = 12 * 3600_000;
/** A backup asks for new links while it makes progress. Without that for so long, it counts as failed. */
const SILENT_MS = 2 * 3600_000;
const UPLOAD_LINK_SECONDS = 3600;
const DOWNLOAD_LINK_SECONDS = JOB_MS / 1000;

export type BackupRow = typeof backups.$inferSelect;
type AgentRow = typeof agents.$inferSelect;

/** What a backup covers: a Compose project, or one container without Compose. */
export type BackupScope = { serverId: string; project: string; service: string };
type BackupOptions = { stop: boolean; folders: boolean; update?: BackupRow["update"]; scheduled?: boolean };

type Hook = (backup: BackupRow, error: string | null) => void;
const backupHooks: Hook[] = [];
const restoreHooks: Hook[] = [];
/** Runs when a backup is done or failed. */
export const onBackup = (hook: Hook) => void backupHooks.push(hook);
/** Runs when a restore is done or failed. */
export const onRestore = (hook: Hook) => void restoreHooks.push(hook);

/** The backup or restore that runs on a server. There is only one at a time. */
export function activeBackup(serverId: string): BackupRow | undefined {
  const active = inArray(backups.status, ["running", "restoring"]);
  return db.select().from(backups).where(and(eq(backups.serverId, serverId), active)).get();
}

export const kindOf = ({ scheduled, update }: Pick<BackupRow, "scheduled" | "update">): BackupKind =>
  scheduled ? "daily" : update ? "update" : "manual";

export const scopeLabel = ({ project, service }: { project: string; service: string }) => project || service;

/** Derived from the secret, so the key is never stored next to the backup or in the database. */
export function backupKey(id: string): Buffer {
  return Buffer.from(hkdfSync("sha256", env.encryptionSecret, id, "dockeruc-backup-v1", 32));
}

const slug = (text: string) => text.replace(/[^a-zA-Z0-9._-]+/g, "-").slice(0, 60) || "backup";
export const objectPath = (backup: BackupRow, index: number) => `${backup.path}/${String(index).padStart(6, "0")}`;

/** Why a backup or restore cannot start on a server, or null. */
function blocked(serverId: string, agent: AgentRow | undefined): string | null {
  if (!getStorage()) return "no backup storage is set up";
  if (!agent?.canBackup) return "backups are not allowed on this server";
  if (!agentHub.isConnected(agent.id)) return "agent is not connected";
  if (activeBackup(serverId)) return "a backup or restore is already running on this server";
  if (serviceRows(serverId).some((row) => isUpdating(row.update))) return "an update is running on this server";
  if (activeRun(serverId)) return "a script is running on this server";
  return null;
}

const agentOf = (serverId: string) => db.select().from(agents).where(eq(agents.serverId, serverId)).get();

function scopeRows({ serverId, project, service }: BackupScope) {
  const rows = db.select().from(containers).where(eq(containers.serverId, serverId)).all();
  return rows.filter((row) => row.project === project && (project !== "" || row.service === service));
}

/** What to call a project, or the service of it that is named. Both go by their ids once the project is gone. */
export function scopeName(scope: BackupScope, service?: string): string {
  const rows = scopeRows(scope);
  const names = namesOf(rows.find((row) => row.service === service) ?? rows[0] ?? scope);
  if (service !== undefined) return rows.some((row) => row.service === service) ? names.serviceName : service;
  return names.projectName || names.serviceName;
}

/** Has the agent back up a project. Returns why that is not possible, or null once it was asked. */
export function startBackup(scope: BackupScope, options: BackupOptions): string | null {
  const { stop, folders, update = null, scheduled = false } = options;
  const agent = agentOf(scope.serverId);
  const error = blocked(scope.serverId, agent);
  if (error) return error;
  const kind = kindOf({ scheduled, update });
  const selected = selectedFiles(scope, kind);
  const refused = refusedFiles(selected, agent!.backupPaths);
  if (refused) return refused;
  const server = db.select().from(servers).where(eq(servers.id, scope.serverId)).get()!;
  const services = scopeRows(scope);
  if (!services.length) return "the project does not exist any more";
  const { serverId, project } = scope;
  const service = project ? "" : scope.service;
  const images: BackupImage[] = services.map((row) => {
    return { service: row.service, image: row.image, digest: row.digests[0] ?? "", version: row.version };
  });
  const id = crypto.randomUUID();
  const time = new Date().toISOString().slice(0, 19).replaceAll(":", "-");
  const path = `dockeruc/${slug(server.name)}/${slug(scopeLabel(scope))}/${time}-${id.slice(0, 8)}`;
  const about = { serverId, serverName: server.name, project, service, images };
  const row = db
    .insert(backups)
    .values({ ...about, ...selected, id, status: "running", path, stop, update, scheduled })
    .returning()
    .get();
  const send = () => {
    const files = { include: JSON.stringify(selected.include), exclude: JSON.stringify(selected.exclude) };
    const payload = { project, service, id, stop: String(stop), folders: String(folders), ...files };
    log.info("backup started", { server: server.name, project: scopeLabel(scope), kind });
    agentHub.send(agent!.id, "backup-project", { ttlMs: JOB_MS, payload });
  };
  const run = beginRun(scope, { on: "backup", kind, backupId: id });
  if (!run) send();
  else {
    void runBefore(run)
      .then((problem) => {
        if (problem) return failBackup(row, problem, false);
        // The steps before may have taken a while.
        db.update(backups).set({ activeAt: new Date() }).where(eq(backups.id, id)).run();
        send();
        releaseRun(run);
      })
      .catch((problem) => log.error("could not start a backup", { error: problem }));
  }
  return null;
}

/** Why an agent would refuse the files that scripts select. It checks this itself too. */
function refusedFiles({ include, exclude }: SelectedFiles, allowed: string[] | null): string | null {
  if (!include.length && !exclude.length) return null;
  if (!allowed) return "a script selects files, which needs a newer agent";
  const missing = include.find((path) => !allowed.some((folder) => isInside(path, folder)));
  return missing ? `a script adds ${missing}, which was not allowed on this server` : null;
}

/** Has the agent put back the data and versions of a backup. */
export function startRestore(backup: BackupRow): string | null {
  const { id, serverId, project, service, chunks, images } = backup;
  if (backup.status !== "done" || !chunks) return "this backup cannot be restored";
  if (!backup.sources.length) return "it holds no data, only the compose files";
  if (!serverId) return "the server of this backup was removed";
  const agent = agentOf(serverId);
  const error = blocked(serverId, agent);
  if (error) return error;
  db.update(backups)
    .set({ status: "restoring", restoreError: null, activeAt: new Date() })
    .where(eq(backups.id, id))
    .run();
  const payload = { project, service, id, chunks: String(chunks), images: JSON.stringify(images) };
  log.info("restore started", { server: backup.serverName, project: scopeLabel(backup), path: backup.path });
  agentHub.send(agent!.id, "restore-project", { ttlMs: JOB_MS, payload });
  return null;
}

const linksSchema = z.object({
  backupId: z.string().max(64),
  first: z.number().int().min(0).max(1_000_000),
  count: z.number().int().min(1).max(100),
});

/** Signs links for the backup an agent is working on: to write while it runs, to read during a restore. */
agentHub.onCall("backup-links", (agent, params) => {
  const { backupId, first, count } = linksSchema.parse(params);
  const backup = db.select().from(backups).where(eq(backups.id, backupId)).get();
  if (!backup || backup.serverId !== agent.serverId) throw new Error("the backup does not exist any more");
  const client = storageClient();
  const upload = backup.status === "running";
  if (!upload && backup.status !== "restoring") throw new Error("the backup is not running any more");
  const end = upload ? first + count : Math.min(first + count, backup.chunks);
  const links: string[] = [];
  for (let index = first; index < end; index++) {
    const expiresIn = upload ? UPLOAD_LINK_SECONDS : DOWNLOAD_LINK_SECONDS;
    links.push(client.presign(objectPath(backup, index), { method: upload ? "PUT" : "GET", expiresIn }));
  }
  // Every object that may exist is counted, so that a failed backup can be removed completely.
  const chunks = Math.max(backup.chunks, end);
  db.update(backups).set({ chunks, activeAt: new Date() }).where(eq(backups.id, backup.id)).run();
  return { key: backupKey(backup.id).toString("base64url"), links };
});

async function deleteObjects(backup: BackupRow, from: number, to: number) {
  const client = storageClient();
  for (let start = from; start < to; start += 20) {
    const indexes = Array.from({ length: Math.min(20, to - start) }, (_, i) => start + i);
    await Promise.all(
      indexes.map(async (index) => {
        try {
          await client.delete(objectPath(backup, index));
        } catch (error) {
          const { code } = error as { code?: string };
          if (code !== "NoSuchKey" && code !== "NoSuchBucket") throw error;
        }
      }),
    );
  }
}

/** Removes what a failed backup uploaded. When the storage is not reachable, maintenance tries again. */
async function purge(backup: BackupRow) {
  try {
    await deleteObjects(backup, 0, backup.chunks);
    db.update(backups).set({ chunks: 0 }).where(eq(backups.id, backup.id)).run();
  } catch (error) {
    log.warn("could not remove a failed backup", { path: backup.path, error });
  }
}

const deleting = new Set<string>();
export const isBeingDeleted = (id: string) => deleting.has(id);

/** Deletes a backup from the storage and the list. Throws when the storage refuses. */
export async function deleteBackup(backup: BackupRow) {
  deleting.add(backup.id);
  try {
    await deleteObjects(backup, 0, backup.chunks + backup.indexChunks);
    db.delete(backups).where(eq(backups.id, backup.id)).run();
    log.info("backup deleted", { path: backup.path });
  } finally {
    deleting.delete(backup.id);
  }
}

/** Daily backups that no rule of their schedule keeps. Without a schedule all of them stay. */
function surplusDaily({ serverId, project, service }: BackupRow, rows: BackupRow[]): BackupRow[] {
  const scope = and(
    eq(backupSchedules.serverId, serverId!),
    eq(backupSchedules.project, project),
    eq(backupSchedules.service, service),
  );
  const schedule = db.select().from(backupSchedules).where(scope).get();
  if (!schedule) return [];
  const [saved, empty] = [rows.filter((row) => row.chunks > 0), rows.filter((row) => !row.chunks)];
  const kept = keptBackups(saved, schedule, serverTimeZone());
  // Of those that found nothing to save, the last one says it all.
  return [...saved.filter((row) => !kept.has(row.id)), ...empty.slice(1)];
}

/** Each kind of backup has its own limit per project. Those made by hand stay until they are deleted. */
async function removeSurplus(backup: BackupRow) {
  const { serverId, project, service, scheduled, update } = backup;
  const storage = getStorage();
  if (!serverId || !storage) return;
  const same = and(eq(backups.serverId, serverId), eq(backups.project, project), eq(backups.service, service));
  const newestFirst = db.select().from(backups).where(same).orderBy(desc(backups.createdAt)).all();
  const done = newestFirst.filter((row) => row.status === "done");
  let old: BackupRow[] = [];
  if (scheduled) old = surplusDaily(backup, done.filter((row) => row.scheduled));
  else if (update) old = done.filter((row) => row.update && row.chunks > 0).slice(storage.keep);
  for (const row of old) {
    try {
      await deleteBackup(row);
    } catch (error) {
      log.warn("could not remove an old backup", { path: row.path, error });
    }
  }
}

type Failed = Pick<BackupRow, "serverId" | "serverName" | "project" | "service">;

export function notifyFailure({ serverId, serverName, project, service }: Failed, what: string, error: string) {
  const label = serverId ? scopeName({ serverId, project, service }) : scopeLabel({ project, service });
  emitEvent({
    type: "backup_failed",
    serverId,
    title: `Could not ${what} ${label} on ${serverName}`,
    message: `Could not ${what} ${label} on ${serverName}: ${error}`,
    data: { server: serverName, project: project && label, service: service && label, error },
  });
}

function failBackup(row: BackupRow, error: string, removeObjects: boolean) {
  const backup = db
    .update(backups)
    .set({ status: "failed", error, finishedAt: new Date() })
    .where(eq(backups.id, row.id))
    .returning()
    .get();
  log.warn("backup failed", { server: row.serverName, project: scopeLabel(row), error });
  if (removeObjects) void purge(backup);
  // Before an update, the failed update is what gets reported.
  if (!backup.update) notifyFailure(backup, "back up", error);
  settle(backup, error);
}

/** Runs the scripts that wait for a backup, and then what else does. */
function settle(backup: BackupRow, error: string | null) {
  const next = () => {
    for (const hook of backupHooks) hook(backup, error);
  };
  if (backup.serverId) finishRun(backup.serverId, backup.id, error, next);
  else next();
}

function finishRestore(row: BackupRow, error: string | null) {
  const set = { status: "done" as const, restoreError: error, ...(error ? {} : { restoredAt: new Date() }) };
  const backup = db.update(backups).set(set).where(eq(backups.id, row.id)).returning().get();
  if (error) notifyFailure(backup, "restore", error);
  else log.info("backup restored", { server: row.serverName, project: scopeLabel(row) });
  for (const hook of restoreHooks) hook(backup, error);
}

const reportSchema = z.object({
  sources: z.array(z.object({ kind: z.enum(["volume", "folder"]), name: z.string() })).max(1000),
  skipped: z.array(z.string()).max(1000),
  // Agents before 0.3.2 do not save them.
  files: z.array(z.string()).max(1000).default([]),
  chunks: z.number().int().min(0),
  size: z.number().int().min(0),
  // Older agents do not save a list.
  indexChunks: z.number().int().min(0).max(1000).default(0),
});

function finishBackup(row: BackupRow, result: unknown) {
  const parsed = reportSchema.safeParse(result);
  if (!parsed.success) return failBackup(row, "the agent sent an invalid report", true);
  const { chunks, size, skipped, files, indexChunks } = parsed.data;
  const sources: BackupSource[] = parsed.data.sources;
  const backup = db
    .update(backups)
    .set({ status: "done", sources, skipped, files, chunks, indexChunks, size, finishedAt: new Date() })
    .where(eq(backups.id, row.id))
    .returning()
    .get();
  log.info("backup done", { server: row.serverName, project: scopeLabel(row), size });
  deleteObjects(backup, chunks + indexChunks, row.chunks).catch((error) => {
    log.warn("could not remove unused parts of a backup", { path: row.path, error });
  });
  void removeSurplus(backup);
  // Services without any data need no entry for each of their updates.
  if (backup.update && !chunks && !skipped.length) db.delete(backups).where(eq(backups.id, row.id)).run();
  settle(backup, null);
}

agentHub.onAck((command, ack) => {
  if (command.type !== "backup-project" && command.type !== "restore-project") return;
  const row = db.select().from(backups).where(eq(backups.id, command.payload?.id ?? "")).get();
  const error = ack.ok ? null : (ack.error ?? "unknown error");
  if (command.type === "restore-project") {
    if (row?.status === "restoring") finishRestore(row, error);
  } else if (row?.status === "running") {
    if (error) failBackup(row, error, true);
    else finishBackup(row, ack.result);
  }
});

/** Ends backups whose scripts were interrupted by a restart, or that are gone. */
function checkScripts() {
  for (const run of strandedRuns()) {
    if (!run.backupId) continue;
    const backup = db.select().from(backups).where(eq(backups.id, run.backupId)).get();
    if (backup?.status !== "running") void abandonRun(run);
    else if (run.phase === "before") failBackup(backup, "DockerUC was restarted", false);
  }
}

/** Whether steps before a backup still run, while the agent has nothing to do yet. */
function preparing({ id, serverId }: BackupRow): boolean {
  const run = serverId ? activeRun(serverId) : undefined;
  return run?.backupId === id && run.phase === "before";
}

/** Gives up on agents that went silent, and removes what failed backups left behind. */
export function checkBackups(now = Date.now()) {
  checkScripts();
  for (const row of db.select().from(backups).all()) {
    const silent = now - row.activeAt.getTime();
    if (preparing(row)) continue;
    if (row.status === "running" && silent > SILENT_MS) failBackup(row, "the agent did not answer", true);
    else if (row.status === "restoring" && silent > JOB_MS) finishRestore(row, "the agent did not answer");
    else if (row.status === "failed" && row.chunks > 0 && getStorage()) void purge(row);
  }
}

export function startBackupChecks() {
  checkBackups();
  setInterval(() => checkBackups(), 10 * 60_000);
}

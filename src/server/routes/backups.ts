import { desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { agentHub } from "../agents/hub";
import { backupKey, deleteBackup, scopeLabel, scopeName, startBackup, startRestore } from "../backups/jobs";
import { readFiles } from "../backups/files";
import { download } from "../backups/objects";
import { redactFile } from "../backups/redact";
import { getStorage, publicStorage, removeStorage, saveStorage, storageInput } from "../backups/storage";
import { dueSince, nextRun, runSchedule } from "../backups/schedules";
import { readTree } from "../backups/tree";
import { startVerify, verifyProgress } from "../backups/verify";
import { versionReader } from "../backups/versions";
import { db } from "../db/client";
import { agents, backups, backupSchedules, servers } from "../db/schema";
import { serverTimeZone } from "../settings";
import type { BackupKind } from "../../shared/backups";
import { compareNames } from "../../shared/sort";
import { errorMessage, parseBody } from "./util";

export const backupRoutes = new Hono();

backupRoutes.get("/", (c) => {
  const rows = db.select().from(backups).orderBy(desc(backups.createdAt)).all();
  const versionsOf = versionReader();
  const list = rows.map(({ path: _, ...row }) => {
    const { serverId, update } = row;
    const scope = serverId ? { ...row, serverId } : null;
    const name = scope ? scopeName(scope) : scopeLabel(row);
    const updateName = update && (scope ? scopeName(scope, update.service) : update.service);
    const kind: BackupKind = row.scheduled ? "daily" : update ? "update" : "manual";
    return { ...row, kind, name, updateName, versions: versionsOf(row), verifying: verifyProgress(row.id) };
  });
  return c.json({ backups: list, storage: publicStorage() });
});

const scopeInput = z.object({
  serverId: z.string().max(64),
  project: z.string().max(255),
  service: z.string().max(255),
});

const startInput = scopeInput.extend({
  stop: z.boolean().default(false),
  folders: z.boolean().default(false),
});

backupRoutes.post("/", async (c) => {
  const body = await parseBody(c, startInput);
  if (body instanceof Response) return body;
  const { stop, folders, ...scope } = body;
  const error = startBackup(scope, { stop, folders });
  return error ? c.json({ error }, 409) : c.json({ ok: true });
});

backupRoutes.put("/storage", async (c) => {
  const body = await parseBody(c, storageInput);
  if (body instanceof Response) return body;
  const error = await saveStorage(body);
  return error ? c.json({ error }, 400) : c.json({ storage: publicStorage() });
});

/** Forgets the storage. What is stored there stays. */
backupRoutes.delete("/storage", (c) => {
  removeStorage();
  return c.json({ ok: true });
});

const count = (max: number) => z.number().int().min(0).max(max);

const scheduleInput = z
  .object({
    enabled: z.boolean(),
    time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Enter a time like 03:00"),
    stop: z.boolean(),
    folders: z.boolean(),
    keepLast: count(100),
    keepDaily: count(366),
    keepWeekly: count(520),
    keepMonthly: count(120),
  })
  .refine((input) => input.keepLast + input.keepDaily + input.keepWeekly + input.keepMonthly > 0, {
    message: "Keep at least one backup",
  });

const newSchedules = z.object({ scopes: z.array(scopeInput).min(1).max(500), settings: scheduleInput });

const findSchedule = (id: string) => db.select().from(backupSchedules).where(eq(backupSchedules.id, id)).get();

backupRoutes.get("/schedules", (c) => {
  const rows = db.select().from(backupSchedules).all();
  const names = new Map(db.select().from(servers).all().map(({ id, name }) => [id, name]));
  const schedules = rows.map((row) => {
    const waiting = dueSince(row) === null ? null : (row.error ?? "it starts in a moment");
    return { ...row, name: scopeName(row), serverName: names.get(row.serverId)!, nextRunAt: nextRun(row), waiting };
  });
  schedules.sort((a, b) => compareNames(a.serverName, b.serverName) || compareNames(a.name, b.name));
  const timezone = serverTimeZone() ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  return c.json({ schedules, timezone });
});

/** Adds the same schedule to several projects. Those that have one keep it. */
backupRoutes.post("/schedules", async (c) => {
  const body = await parseBody(c, newSchedules);
  if (body instanceof Response) return body;
  const known = new Set(db.select().from(servers).all().map(({ id }) => id));
  if (body.scopes.some(({ serverId }) => !known.has(serverId))) return c.json({ error: "not found" }, 404);
  const rows = body.scopes.map(({ serverId, project, service }) => {
    return { serverId, project, service: project ? "" : service, ...body.settings };
  });
  db.insert(backupSchedules).values(rows).onConflictDoNothing().run();
  return c.json({ ok: true });
});

backupRoutes.put("/schedules/:id", async (c) => {
  const body = await parseBody(c, scheduleInput);
  if (body instanceof Response) return body;
  const schedule = findSchedule(c.req.param("id"));
  if (!schedule) return c.json({ error: "not found" }, 404);
  // A new time starts with its next run, not with one that would have been earlier today.
  const moved = body.time !== schedule.time || body.enabled !== schedule.enabled;
  const fresh = moved ? { handledAt: new Date(), error: null, notified: false } : {};
  db.update(backupSchedules).set({ ...body, ...fresh }).where(eq(backupSchedules.id, schedule.id)).run();
  return c.json({ ok: true });
});

backupRoutes.post("/schedules/:id/run", (c) => {
  const schedule = findSchedule(c.req.param("id"));
  if (!schedule) return c.json({ error: "not found" }, 404);
  const error = runSchedule(schedule);
  return error ? c.json({ error }, 409) : c.json({ ok: true });
});

/** Stops the daily backups of a project. Those that exist stay. */
backupRoutes.delete("/schedules/:id", (c) => {
  db.delete(backupSchedules).where(eq(backupSchedules.id, c.req.param("id"))).run();
  return c.json({ ok: true });
});

const findBackup = (id: string) => db.select().from(backups).where(eq(backups.id, id)).get();

backupRoutes.post("/:id/restore", (c) => {
  const backup = findBackup(c.req.param("id"));
  if (!backup) return c.json({ error: "not found" }, 404);
  const error = startRestore(backup);
  return error ? c.json({ error }, 409) : c.json({ ok: true });
});

backupRoutes.post("/:id/verify", (c) => {
  const backup = findBackup(c.req.param("id"));
  if (!backup) return c.json({ error: "not found" }, 404);
  const error = startVerify(backup);
  return error ? c.json({ error }, 409) : c.json({ ok: true });
});

/** The compose files in a backup. They hold passwords, so they are only read when asked for. */
/** Secrets never leave the server here. The originals are only given by cli.ts. */
backupRoutes.get("/:id/files", async (c) => {
  const backup = findBackup(c.req.param("id"));
  if (!backup) return c.json({ error: "not found" }, 404);
  if (!backup.files.length || !backup.chunks) return c.json({ error: "no compose files were saved" }, 404);
  if (!getStorage()) return c.json({ error: "no backup storage is set up" }, 409);
  c.header("Cache-Control", "no-store");
  try {
    const files = await readFiles(backupKey(backup.id), backup.chunks, (index) => download(backup, index));
    return c.json({ files: files.map(redactFile) });
  } catch (error) {
    return c.json({ error: `The compose files could not be read: ${errorMessage(error)}` }, 502);
  }
});

/** Names and sizes of the saved files in one folder. Their content is never shown. */
backupRoutes.get("/:id/tree", async (c) => {
  const backup = findBackup(c.req.param("id"));
  if (!backup) return c.json({ error: "not found" }, 404);
  if (backup.status === "running" || !backup.indexChunks) return c.json({ error: "it has no list of its files" }, 404);
  if (!getStorage()) return c.json({ error: "no backup storage is set up" }, 409);
  c.header("Cache-Control", "no-store");
  try {
    return c.json(await readTree(backup, c.req.query("path") ?? ""));
  } catch (error) {
    return c.json({ error: `The list of files could not be read: ${errorMessage(error)}` }, 502);
  }
});

backupRoutes.delete("/:id", async (c) => {
  const backup = findBackup(c.req.param("id"));
  if (!backup) return c.json({ error: "not found" }, 404);
  const agent = backup.serverId && db.select().from(agents).where(eq(agents.serverId, backup.serverId)).get();
  const active = backup.status === "running" || backup.status === "restoring";
  if (active && agent && agentHub.isConnected(agent.id)) return c.json({ error: "the backup is in use" }, 409);
  try {
    await deleteBackup(backup);
  } catch (error) {
    return c.json({ error: `The storage did not delete it: ${errorMessage(error)}` }, 502);
  }
  return c.json({ ok: true });
});

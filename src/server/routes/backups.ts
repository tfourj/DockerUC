import { desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { agentHub } from "../agents/hub";
import { backupKey, deleteBackup, scopeLabel, scopeName, startBackup, startRestore } from "../backups/jobs";
import { readFiles } from "../backups/files";
import { download } from "../backups/objects";
import { redactFile } from "../backups/redact";
import { getStorage, publicStorage, removeStorage, saveStorage, storageInput } from "../backups/storage";
import { startVerify, verifyProgress } from "../backups/verify";
import { db } from "../db/client";
import { agents, backups } from "../db/schema";
import { errorMessage, parseBody } from "./util";

export const backupRoutes = new Hono();

backupRoutes.get("/", (c) => {
  const rows = db.select().from(backups).orderBy(desc(backups.createdAt)).all();
  const list = rows.map(({ path: _, ...row }) => {
    const { serverId, update } = row;
    const scope = serverId ? { ...row, serverId } : null;
    const name = scope ? scopeName(scope) : scopeLabel(row);
    const updateName = update && (scope ? scopeName(scope, update.service) : update.service);
    return { ...row, name, updateName, verifying: verifyProgress(row.id) };
  });
  return c.json({ backups: list, storage: publicStorage() });
});

const startInput = z.object({
  serverId: z.string().max(64),
  project: z.string().max(255),
  service: z.string().max(255),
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

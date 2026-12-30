import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { eq } from "drizzle-orm";
import { db } from "../db/client";
import { backups } from "../db/schema";
import { createLogger } from "../logger";
import { backupKey, isBeingDeleted, notifyFailure, type BackupRow } from "./jobs";
import { download, openObject, StorageError } from "./objects";
import { getStorage } from "./storage";

const log = createLogger("backups");

/** Reads all objects of a backup as a restore would. Returns the size of the data in them. */
export async function readBackup(key: Buffer, count: number, read: (index: number) => Promise<Buffer>) {
  let size = 0;
  async function* objects() {
    for (let index = 0; index < count; index++) yield openObject(key, await read(index), index, index === count - 1);
  }
  await pipeline(objects(), createGunzip(), async (data: AsyncIterable<Buffer>) => {
    for await (const part of data) size += part.length;
  });
  return size;
}

/** The backup being verified, one at a time since all of it is downloaded. */
let current: { id: string; done: number; total: number } | null = null;

export const verifyingId = () => current?.id ?? null;

export function verifyProgress(id: string) {
  return current?.id === id ? { done: current.done, total: current.total } : null;
}

async function verify(backup: BackupRow, progress: { done: number }) {
  let set: Partial<BackupRow>;
  try {
    const unpackedSize = await readBackup(backupKey(backup.id), backup.chunks, async (index) => {
      const data = await download(backup, index);
      progress.done++;
      return data;
    });
    set = { verifyResult: "ok", verifyError: null, unpackedSize };
    log.info("backup verified", { path: backup.path });
  } catch (error) {
    const verifyError = error instanceof Error ? error.message : String(error);
    set = { verifyResult: error instanceof StorageError ? "unknown" : "damaged", verifyError };
    log.warn("backup not verified", { path: backup.path, error: verifyError });
  }
  if (isBeingDeleted(backup.id)) return;
  const row = db
    .update(backups)
    .set({ ...set, verifiedAt: new Date() })
    .where(eq(backups.id, backup.id))
    .returning()
    .get();
  if (row?.verifyResult === "damaged") notifyFailure(row, "verify", row.verifyError!);
}

/** Checks that a backup can be read completely, without touching the server it belongs to. Returns why not. */
export function startVerify(backup: BackupRow): string | null {
  if (backup.status === "running" || !backup.chunks) return "this backup cannot be verified";
  if (backup.status === "failed") return "this backup failed";
  if (!getStorage()) return "no backup storage is set up";
  if (current) return "another backup is being verified";
  current = { id: backup.id, done: 0, total: backup.chunks };
  verify(backup, current)
    .catch((error) => log.error("could not verify a backup", { error }))
    .finally(() => (current = null));
  return null;
}

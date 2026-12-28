import { createDecipheriv } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { eq } from "drizzle-orm";
import { db } from "../db/client";
import { backups } from "../db/schema";
import { createLogger } from "../logger";
import { backupKey, isBeingDeleted, notifyFailure, objectPath, type BackupRow } from "./jobs";
import { getStorage, storageClient } from "./storage";

const log = createLogger("backups");

const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const READ_ATTEMPTS = 3;
const RETRY_WAIT_MS = 1000;

/** The storage did not answer, which says nothing about the backup. */
class StorageError extends Error {}

/** Opens one object. Its place is part of the encryption. Keep in sync with agent/internal/backup/chunks.go. */
function open(key: Buffer, data: Buffer, index: number, last: boolean): Buffer {
  const place = Buffer.alloc(9);
  place.writeBigUInt64BE(BigInt(index));
  place[8] = last ? 1 : 0;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAAD(place).setAuthTag(data.subarray(-TAG_BYTES));
    return Buffer.concat([decipher.update(data.subarray(NONCE_BYTES, -TAG_BYTES)), decipher.final()]);
  } catch {
    throw new Error("it is damaged or was encrypted with another key");
  }
}

/** Reads all objects of a backup as a restore would. Returns the size of the data in them. */
export async function readBackup(key: Buffer, count: number, read: (index: number) => Promise<Buffer>) {
  let size = 0;
  async function* objects() {
    for (let index = 0; index < count; index++) yield open(key, await read(index), index, index === count - 1);
  }
  await pipeline(objects(), createGunzip(), async (data: AsyncIterable<Buffer>) => {
    for await (const part of data) size += part.length;
  });
  return size;
}

async function download(path: string): Promise<Buffer> {
  for (let attempt = 1; ; attempt++) {
    try {
      return Buffer.from(await storageClient().file(path).arrayBuffer());
    } catch (error) {
      const { code, message } = error as { code?: string; message: string };
      if (code === "NoSuchKey") throw new Error("a part of it is missing in the storage");
      if (attempt === READ_ATTEMPTS) throw new StorageError(`the storage could not be read: ${code ?? message}`);
      await Bun.sleep(RETRY_WAIT_MS * attempt);
    }
  }
}

/** The backup being verified, one at a time since all of it is downloaded. */
let current: { id: string; done: number; total: number } | null = null;

export function verifyProgress(id: string) {
  return current?.id === id ? { done: current.done, total: current.total } : null;
}

async function verify(backup: BackupRow, progress: { done: number }) {
  let set: Partial<BackupRow>;
  try {
    const unpackedSize = await readBackup(backupKey(backup.id), backup.chunks, async (index) => {
      const data = await download(objectPath(backup, index));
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

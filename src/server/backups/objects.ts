import { createDecipheriv } from "node:crypto";
import { objectPath, type BackupRow } from "./jobs";
import { storageClient } from "./storage";

const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const READ_ATTEMPTS = 3;
const RETRY_WAIT_MS = 1000;

/** The storage did not answer, which says nothing about the backup. */
export class StorageError extends Error {}

/** Opens one object. Its place is part of the encryption. Keep in sync with agent/internal/backup/chunks.go. */
export function openObject(key: Buffer, data: Buffer, index: number, last: boolean): Buffer {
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

/** Downloads one object of a backup. */
export async function download(backup: BackupRow, index: number): Promise<Buffer> {
  for (let attempt = 1; ; attempt++) {
    try {
      return Buffer.from(await storageClient().file(objectPath(backup, index)).arrayBuffer());
    } catch (error) {
      const { code, message } = error as { code?: string; message: string };
      if (code === "NoSuchKey") throw new Error("a part of it is missing in the storage");
      if (attempt === READ_ATTEMPTS) throw new StorageError(`the storage could not be read: ${code ?? message}`);
      await Bun.sleep(RETRY_WAIT_MS * attempt);
    }
  }
}

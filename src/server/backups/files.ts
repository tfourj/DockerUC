import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { z } from "zod";
import type { BackupFile } from "../../shared/backups";
import { openObject } from "./objects";

/** Entries at the start of a backup. Keep in sync with agent/internal/docker/backup.go. */
const FILES_ENTRY = "compose.json";
const BLOCK = 512;
const MAX_BYTES = 128 << 20;

const filesSchema = z.array(z.object({ path: z.string(), data: z.string() }));

/** Finds an entry among the first two of a tar archive. Null when it has none, undefined when more has to be read. */
function findEntry(tar: Buffer): Buffer | null | undefined {
  let at = 0;
  for (let entry = 0; entry < 2; entry++) {
    if (tar.length < at + BLOCK) return undefined;
    const field = (from: number, to: number) => {
      return tar.toString("utf8", at + from, at + to).split("\0", 1)[0]!.trim();
    };
    const name = field(0, 100);
    const size = parseInt(field(124, 136), 8) || 0;
    const start = at + BLOCK;
    if (name === FILES_ENTRY) return tar.length < start + size ? undefined : tar.subarray(start, start + size);
    at = start + Math.ceil(size / BLOCK) * BLOCK;
  }
  return null;
}

/** Reads the compose files of a backup. They come first, so only its first objects are downloaded. */
export async function readFiles(key: Buffer, count: number, read: (index: number) => Promise<Buffer>) {
  let found: Buffer | null | undefined;
  async function* objects() {
    for (let index = 0; index < count && found === undefined; index++) {
      yield openObject(key, await read(index), index, index === count - 1);
    }
  }
  try {
    await pipeline(objects(), createGunzip(), async (data: AsyncIterable<Buffer>) => {
      const parts: Buffer[] = [];
      let size = 0;
      for await (const part of data) {
        parts.push(part);
        size += part.length;
        if (size > MAX_BYTES) throw new Error("the compose files are too large");
        found = findEntry(Buffer.concat(parts));
        if (found !== undefined) return;
      }
    });
  } catch (error) {
    // Leaving the archive early is not an error.
    if (found === undefined) throw error;
  }
  if (!found) return [];
  const files = filesSchema.parse(JSON.parse(found.toString("utf8")));
  return files.map(({ path, data }): BackupFile => ({ path, content: Buffer.from(data, "base64").toString("utf8") }));
}

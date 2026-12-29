import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { createGunzip } from "node:zlib";
import type { BackupTree, TreeEntry } from "../../shared/backups";
import { compareNames } from "../../shared/sort";
import { backupKey, type BackupRow } from "./jobs";
import { download, openObject } from "./objects";

/** More entries than this in one folder are only counted. */
const MAX_ENTRIES = 2000;
/** Opening the next folder should not download the list again. */
const CACHE_MS = 5 * 60_000;

/** One line of the list. Keep in sync with agent/internal/docker/listing.go. */
type Line = [path: string, type: TreeEntry["type"], size: number, modified: number];

/** Collects what is directly in a folder. Folders add up everything below them. */
export async function treeOf(lines: AsyncIterable<string>, folder: string): Promise<BackupTree> {
  const prefix = folder && `${folder}/`;
  const found = new Map<string, TreeEntry>();
  let incomplete = false;
  for await (const text of lines) {
    if (!text) continue;
    const line = JSON.parse(text) as Line | null;
    if (!line) {
      incomplete = true;
      continue;
    }
    const [path, type, size, modified] = line;
    if (!path.startsWith(prefix) || path.length === prefix.length) continue;
    const end = path.indexOf("/", prefix.length);
    const name = path.slice(prefix.length, end < 0 ? undefined : end);
    const entry = found.get(name) ?? { name, type: "folder", size: 0, files: 0, modifiedAt: null };
    if (end < 0) Object.assign(entry, { type, modifiedAt: modified * 1000 });
    entry.size += size;
    if (end >= 0 && type === "file") entry.files++;
    found.set(name, entry);
  }
  const entries = [...found.values()].sort((a, b) => {
    return Number(b.type === "folder") - Number(a.type === "folder") || compareNames(a.name, b.name);
  });
  return { entries: entries.slice(0, MAX_ENTRIES), hidden: Math.max(0, entries.length - MAX_ENTRIES), incomplete };
}

async function* linesOf(data: AsyncIterable<Buffer>) {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const part of data) {
    const lines = (rest + decoder.decode(part, { stream: true })).split("\n");
    rest = lines.pop()!;
    yield* lines;
  }
  yield rest;
}

/** The list that was read last, still compressed. */
let cache: { id: string; objects: Promise<Buffer[]>; timer: ReturnType<typeof setTimeout> } | null = null;

async function readObjects(backup: BackupRow): Promise<Buffer[]> {
  const { id, chunks, indexChunks } = backup;
  const objects: Buffer[] = [];
  for (let index = chunks; index < chunks + indexChunks; index++) {
    const data = await download(backup, index);
    objects.push(openObject(backupKey(id), data, index, index === chunks + indexChunks - 1));
  }
  return objects;
}

function forget() {
  if (cache) clearTimeout(cache.timer);
  cache = null;
}

async function listOf(backup: BackupRow): Promise<Buffer[]> {
  if (cache?.id === backup.id) return cache.objects;
  forget();
  const objects = readObjects(backup);
  cache = { id: backup.id, objects, timer: setTimeout(forget, CACHE_MS) };
  cache.timer.unref();
  // A failed download is tried again next time.
  objects.catch(() => cache?.objects === objects && forget());
  return objects;
}

/** What a backup holds in a folder, from the list the agent saved with it. */
export async function readTree(backup: BackupRow, folder: string): Promise<BackupTree> {
  const objects = await listOf(backup);
  let tree: BackupTree | undefined;
  await pipeline(Readable.from(objects), createGunzip(), async (data: AsyncIterable<Buffer>) => {
    tree = await treeOf(linesOf(data), folder);
  });
  return tree!;
}

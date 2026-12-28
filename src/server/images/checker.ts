import { eq, inArray } from "drizzle-orm";
import { db } from "../db/client";
import { containers, images } from "../db/schema";
import { emitEvent } from "../events";
import { createLogger } from "../logger";
import { registryAuth } from "../registry/auth";
import { RegistryClient } from "../registry/client";
import { getSettings } from "../settings";
import { imageVersion, newestTag, parseTag, type TagPolicy } from "../../shared/images";
import { notifyUpdates } from "./notify";
import { imageRows, usedImageKeys, type ImageRow } from "./view";

const log = createLogger("images");

const CONCURRENCY = 4;
const TICK_MS = 60_000;
/** Reports from several agents often arrive together. */
const QUEUE_DELAY_MS = 2_000;
/** A failing image is reported once after this many failed checks in a row. */
const FAILURES_BEFORE_EVENT = 3;

const client = new RegistryClient(registryAuth);

type Remote = Pick<ImageRow, "digest" | "version" | "createdAt" | "newestTag">;

/** Version and build date behind a digest. Known from a server that already runs it, else read from the registry. */
async function describeDigest(row: ImageRow, digest: string, registry: RegistryClient) {
  const installed = db
    .select()
    .from(containers)
    .where(eq(containers.imageKey, row.key))
    .all()
    .find((c) => c.digests.includes(digest));
  if (installed) return { version: installed.version, createdAt: installed.imageCreatedAt };
  if (digest === row.digest && (row.version || row.createdAt)) return { version: row.version, createdAt: row.createdAt };
  try {
    const meta = await registry.meta(row, digest);
    return { version: imageVersion(row.repository, row.tag, meta), createdAt: meta.createdAt };
  } catch (error) {
    // The update is still known from the digest, only its version is missing.
    log.warn("could not read image version", { image: row.key, error: error instanceof Error ? error.message : error });
    return { version: null, createdAt: null };
  }
}

export async function lookUp(row: ImageRow, policy: TagPolicy, registry: RegistryClient = client): Promise<Remote> {
  const digest = await registry.digest(row, row.tag);
  const { version, createdAt } = await describeDigest(row, digest, registry);
  const followsTags = policy !== "digest" && parseTag(row.tag) !== null;
  const newest = followsTags ? newestTag(row.tag, await registry.tags(row), policy) : null;
  return { digest, version, createdAt, newestTag: newest };
}

async function checkImage(row: ImageRow) {
  const policy = row.policy ?? getSettings().tagPolicy;
  try {
    const remote = await lookUp(row, policy);
    db.update(images)
      .set({ ...remote, checkedAt: new Date(), error: null, failures: 0 })
      .where(eq(images.key, row.key))
      .run();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const failures = row.failures + 1;
    log.warn("image check failed", { image: row.key, error: message, failures });
    db.update(images)
      .set({ checkedAt: new Date(), error: message, failures })
      .where(eq(images.key, row.key))
      .run();
    if (failures === FAILURES_BEFORE_EVENT) {
      emitEvent({
        type: "image_check_failed",
        title: `Could not check ${row.key}`,
        message: `Could not check ${row.key}: ${message}`,
        data: { image: row.key, error: message },
      });
    }
  }
}

const progress = { total: 0, done: 0 };

export function checkProgress() {
  return { running: progress.done < progress.total, ...progress };
}

/** Runs follow each other, so an image is never looked up twice at once. */
let queue: Promise<void> = Promise.resolve();

/**
 * Looks the images up in their registries, then notifies about updates found. Ignored images are left out.
 * With `onlyNew`, images that were checked before are not looked up again.
 */
export function checkImages(keys: string[], opts: { onlyNew?: boolean } = {}): Promise<void> {
  progress.total += keys.length;
  queue = queue
    .then(async () => {
      const pending = [...keys];
      const worker = async () => {
        for (let key = pending.pop(); key !== undefined; key = pending.pop()) {
          // Read now: the settings may have changed while earlier images were looked up.
          const [row] = imageRows([key]);
          if (row && !row.ignored && !(opts.onlyNew && row.checkedAt)) await checkImage(row);
          progress.done++;
        }
      };
      await Promise.all(Array.from({ length: CONCURRENCY }, worker));
      notifyUpdates(keys);
    })
    .catch((error) => log.error("image check run failed", { error }))
    .finally(() => {
      if (progress.done >= progress.total) progress.total = progress.done = 0;
    });
  return queue;
}

const queued = new Set<string>();
let queueTimer: ReturnType<typeof setTimeout> | null = null;

/** Checks images from agent reports shortly after, together with those of other reports. */
export function queueImageChecks(keys: string[], opts: { onlyNew: true }) {
  for (const key of keys) queued.add(key);
  if (!queued.size || queueTimer) return;
  queueTimer = setTimeout(() => {
    queueTimer = null;
    const batch = [...queued];
    queued.clear();
    void checkImages(batch, opts);
  }, QUEUE_DELAY_MS);
}

/**
 * Images to look up now: none until the oldest check is due, then all that are at least half the interval old.
 * That keeps them on one schedule, so updates arrive in one notification.
 */
export function dueImages(rows: Pick<ImageRow, "key" | "checkedAt">[], intervalMs: number, now = Date.now()): string[] {
  const age = (row: Pick<ImageRow, "checkedAt">) => now - (row.checkedAt?.getTime() ?? 0);
  if (!rows.some((row) => age(row) >= intervalMs)) return [];
  return rows.filter((row) => age(row) >= intervalMs / 2).map((row) => row.key);
}

function tick() {
  if (checkProgress().running) return;
  const rows = imageRows(usedImageKeys()).filter((row) => !row.ignored);
  const due = dueImages(rows, getSettings().imageCheckMinutes * 60_000);
  if (due.length) void checkImages(due);
}

let timer: ReturnType<typeof setInterval> | null = null;

export function startImageChecks() {
  if (!timer) timer = setInterval(tick, TICK_MS);
}

/** Drops images no server uses any more, unless the user changed how they are checked. */
export function pruneImages() {
  const used = new Set(usedImageKeys());
  const unused = db
    .select()
    .from(images)
    .all()
    .filter((row) => !used.has(row.key) && !row.ignored && !row.policy && !row.skippedTarget)
    .map((row) => row.key);
  if (unused.length) db.delete(images).where(inArray(images.key, unused)).run();
}

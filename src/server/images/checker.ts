import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "../db/client";
import { containers, images } from "../db/schema";
import { emitEvent } from "../events";
import { createLogger } from "../logger";
import { registryAuth } from "../registry/auth";
import { RegistryClient } from "../registry/client";
import { getSettings } from "../settings";
import { imageVersion, newestTag, parseTag, versionTagsFor, type TagPolicy } from "../../shared/images";
import { notifyDueUpdates } from "./notify";
import { runAutoUpdates } from "./updates";
import { imageRows, usedImageKeys, type ImageRow } from "./view";

const log = createLogger("images");

const CONCURRENCY = 4;
const TICK_MS = 60_000;
/** Reports from several agents often arrive together. */
const QUEUE_DELAY_MS = 2_000;
/** Registries often fail for a short time, so a failed check is tried again before it is reported. */
const RETRY_MS = [15 * 60_000, 3600_000, 3 * 3600_000];

const client = new RegistryClient(registryAuth);

/** Digest a tag of an image points at now. */
export const tagDigest = (row: ImageRow, tag: string) => client.digest(row, tag);

/** Version tags compared with "latest" when the image does not state its version. */
const VERSION_TAG_LOOKUPS = 5;

type Remote = Pick<
  ImageRow,
  "digest" | "version" | "createdAt" | "digestSince" | "newestTag" | "newestSince" | "newestMajor" | "majorSince"
>;

const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));
const past = (date: Date | null) => (date && date.getTime() < Date.now() ? date : new Date());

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
    log.warn("could not read image version", { image: row.key, error: reason(error) });
    return { version: null, createdAt: null };
  }
}

/** Names the version behind "latest" by finding a version tag with the same digest. */
async function versionFromTags(row: ImageRow, digest: string, registry: RegistryClient) {
  try {
    for (const tag of versionTagsFor(row.tag, await registry.tags(row), VERSION_TAG_LOOKUPS)) {
      if ((await registry.digest(row, tag)) === digest) return tag;
    }
  } catch (error) {
    log.warn("could not compare version tags", { image: row.key, error: reason(error) });
  }
  return null;
}

/** Build date of a version tag. Without one its age counts from now. */
async function tagSince(row: ImageRow, tag: string, registry: RegistryClient) {
  try {
    return past((await registry.meta(row, await registry.digest(row, tag))).createdAt);
  } catch (error) {
    log.warn("could not read image date", { image: row.key, tag, error: reason(error) });
    return new Date();
  }
}

export async function lookUp(row: ImageRow, policy: TagPolicy, registry: RegistryClient = client): Promise<Remote> {
  const digest = await registry.digest(row, row.tag);
  const moved = digest !== row.digest;
  const { createdAt, ...described } = await describeDigest(row, digest, registry);
  let { version } = described;
  if (!version) version = moved ? await versionFromTags(row, digest, registry) : row.version;
  // A tag can move to an image built long ago, so what counts is when it was seen to move.
  const digestSince = moved ? past(row.digest ? null : createdAt) : row.digestSince;

  const followsTags = policy !== "digest" && parseTag(row.tag) !== null;
  const tags = followsTags ? await registry.tags(row) : [];
  // A newer major version is looked for on its own, so it does not hide updates of the one in use.
  const newest = newestTag(row.tag, tags, policy === "major" ? "minor" : policy, row.prereleases);
  const highest = policy === "major" ? newestTag(row.tag, tags, policy, row.prereleases) : null;
  const newestMajor = highest === newest ? null : highest;
  const since = async (tag: string | null, known: string | null, knownSince: Date | null) => {
    if (!tag) return null;
    return (tag === known && knownSince) || (await tagSince(row, tag, registry));
  };
  const newestSince = await since(newest, row.newestTag, row.newestSince);
  const majorSince = await since(newestMajor, row.newestMajor, row.majorSince);
  return { digest, version, createdAt, digestSince, newestTag: newest, newestSince, newestMajor, majorSince };
}

/** Services whose image states no version show the one found for its digest. */
function nameInstalled(row: ImageRow, { digest, version }: Remote) {
  if (!digest || !version) return;
  const unnamed = and(eq(containers.imageKey, row.key), isNull(containers.version));
  for (const container of db.select().from(containers).where(unnamed).all()) {
    if (!container.digests.includes(digest)) continue;
    db.update(containers).set({ version }).where(eq(containers.id, container.id)).run();
  }
}

type FailedCheck = { key: string; error: string };

/** Returns the failure if it is the one that makes the image count as failing. */
async function checkImage(row: ImageRow): Promise<FailedCheck | null> {
  const policy = row.policy ?? getSettings().tagPolicy;
  try {
    const remote = await lookUp(row, policy);
    db.update(images)
      .set({ ...remote, checkedAt: new Date(), error: null, failures: 0 })
      .where(eq(images.key, row.key))
      .run();
    nameInstalled(row, remote);
    return null;
  } catch (error) {
    const message = reason(error);
    const failures = row.failures + 1;
    log.warn("image check failed", { image: row.key, error: message, failures });
    db.update(images)
      .set({ checkedAt: new Date(), error: message, failures })
      .where(eq(images.key, row.key))
      .run();
    return failures === getSettings().failedChecksBeforeAlert ? { key: row.key, error: message } : null;
  }
}

/** One notification for all images, since an unreachable registry fails for every image it has. */
export function notifyFailed(failed: FailedCheck[]) {
  const [first] = failed;
  if (!first) return;
  const single = failed.length === 1;
  const lines = failed.map(({ key, error }) => `${key}: ${error}`).sort();
  emitEvent({
    type: "image_check_failed",
    title: single ? `Could not check ${first.key}` : `Could not check ${failed.length} images`,
    message: single ? `Could not check ${lines[0]}` : lines.join("\n"),
    data: {
      image: failed.map((f) => f.key).join(", "),
      error: [...new Set(failed.map((f) => f.error))].join(", "),
      count: failed.length,
    },
  });
}

const progress = { total: 0, done: 0 };

export function checkProgress() {
  return { running: progress.done < progress.total, ...progress };
}

/** Runs follow each other, so an image is never looked up twice at once. */
let queue: Promise<void> = Promise.resolve();

/**
 * Looks the images up in their registries. Updates found are notified a little later. Ignored images are left out.
 * With `onlyNew`, images that were checked before are not looked up again.
 */
export function checkImages(keys: string[], opts: { onlyNew?: boolean } = {}): Promise<void> {
  progress.total += keys.length;
  queue = queue
    .then(async () => {
      const pending = [...keys];
      const failed: FailedCheck[] = [];
      const worker = async () => {
        for (let key = pending.pop(); key !== undefined; key = pending.pop()) {
          // Read now: the settings may have changed while earlier images were looked up.
          const [row] = imageRows([key]);
          const wanted = row && !row.ignored && !(opts.onlyNew && row.checkedAt);
          const failure = wanted ? await checkImage(row) : null;
          if (failure) failed.push(failure);
          progress.done++;
        }
      };
      await Promise.all(Array.from({ length: CONCURRENCY }, worker));
      notifyDueUpdates();
      notifyFailed(failed);
      runAutoUpdates();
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

/** When all images are looked up again. Null without images to check. */
export function nextCheck(rows: Pick<ImageRow, "checkedAt">[], intervalMs: number): Date | null {
  if (!rows.length) return null;
  return new Date(Math.min(...rows.map((row) => (row.checkedAt ? row.checkedAt.getTime() + intervalMs : Date.now()))));
}

export const nextImageCheck = () => nextCheck(checkedImages(), getSettings().imageCheckMinutes * 60_000);

/** Images whose last check failed and that are tried again ahead of schedule. */
export function dueRetries(
  rows: Pick<ImageRow, "key" | "checkedAt" | "failures">[],
  failuresBeforeAlert: number,
  now = Date.now(),
): string[] {
  return rows
    .filter(({ checkedAt, failures }) => {
      if (!checkedAt || failures === 0 || failures >= failuresBeforeAlert) return false;
      return now - checkedAt.getTime() >= RETRY_MS[Math.min(failures, RETRY_MS.length) - 1]!;
    })
    .map((row) => row.key);
}

const checkedImages = () => imageRows(usedImageKeys()).filter((row) => !row.ignored);

function tick() {
  runAutoUpdates();
  if (checkProgress().running) return;
  notifyDueUpdates();
  const rows = checkedImages();
  const { imageCheckMinutes, failedChecksBeforeAlert } = getSettings();
  const due = new Set([
    ...dueImages(rows, imageCheckMinutes * 60_000),
    ...dueRetries(rows, failedChecksBeforeAlert),
  ]);
  if (due.size) void checkImages([...due]);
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
    .filter((row) => !used.has(row.key) && !row.ignored && !row.policy && !row.skipped.length)
    .filter((row) => !row.prereleases && row.minAgeMinutes === null)
    .map((row) => row.key);
  if (unused.length) db.delete(images).where(inArray(images.key, unused)).run();
}

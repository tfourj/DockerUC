import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "../db/client";
import { checkRuns, containers, images } from "../db/schema";
import { emitEvent } from "../events";
import { createLogger } from "../logger";
import { registryAuth } from "../registry/auth";
import { RegistryClient, RegistryError } from "../registry/client";
import { getSettings } from "../settings";
import { imageVersion, newerTags, parseTag, stayedLongEnough, versionTagsFor } from "../../shared/images";
import type { CheckFailure, CheckReason } from "../../shared/checks";
import type { NewerTag, PastBuild } from "../../shared/images";
import { compareNames } from "../../shared/sort";
import { notifyDueUpdates } from "./notify";
import { imageNeeds, type Need } from "./service-settings";
import { runAutoUpdates } from "./updates";
import { imageRows, knownVersion, usedImageKeys, type ImageRow } from "./view";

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

/** Newer versions read per major version, to find one that is old enough. */
const MAX_NEWER = 5;
/** Past builds remembered per image. */
const MAX_BUILDS = 50;

type Remote = Pick<
  ImageRow,
  "digest" | "version" | "createdAt" | "digestSince" | "digestSeenAt" | "builds" | "newer"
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

const isOld = (since: number, { minAgeMinutes }: Need) => Date.now() - since >= minAgeMinutes * 60_000;

/** The builds before `digest`. A tag that went back to an earlier build took back those that came after it. */
export function pastBuilds(row: ImageRow, digest: string): PastBuild[] {
  if (!row.digest || row.digest === digest) return row.builds;
  const back = row.builds.findIndex((build) => build.digest === digest);
  if (back >= 0) return row.builds.slice(back + 1);
  if (!row.digestSince) return row.builds;
  const since = row.digestSince.getTime();
  const last = {
    digest: row.digest,
    version: row.version,
    createdAt: row.createdAt?.getTime() ?? null,
    since,
    seenAt: row.digestSeenAt?.getTime() ?? since,
  };
  return [last, ...row.builds].slice(0, MAX_BUILDS);
}

/** Marks builds the registry deleted. Only asks for those that could be installed. */
async function markGone(row: ImageRow, builds: PastBuild[], needs: Need[], registry: RegistryClient) {
  const checked = [...builds];
  for (const [i, build] of builds.entries()) {
    if (!needs.some(({ minAgeMinutes }) => stayedLongEnough(build, minAgeMinutes))) continue;
    try {
      await registry.digest(row, build.digest);
      checked[i] = { ...build, gone: false };
    } catch (error) {
      if (!(error instanceof RegistryError && error.status === 404)) continue;
      checked[i] = { ...build, gone: true };
      continue;
    }
    if (needs.every((need) => isOld(build.since, need) && stayedLongEnough(build, need.minAgeMinutes))) break;
  }
  return checked;
}

/** Newer version tags, from the newest down to the first that is old enough. */
async function findNewer(row: ImageRow, needs: Need[], registry: RegistryClient): Promise<NewerTag[]> {
  const followsTags = parseTag(row.tag) !== null && needs.some(({ policy }) => policy !== "digest");
  if (!followsTags) return [];
  const tags = await registry.tags(row);
  const known = new Map(row.newer.map(({ tag, since }) => [tag, since]));
  const newer = new Map<string, number>();
  for (const need of needs) {
    for (const found of Object.values(newerTags(row.tag, tags, need.policy, need.prereleases))) {
      for (const tag of found.slice(0, MAX_NEWER)) {
        const since = newer.get(tag) ?? known.get(tag) ?? (await tagSince(row, tag, registry)).getTime();
        newer.set(tag, since);
        if (isOld(since, need)) break;
      }
    }
  }
  return [...newer].map(([tag, since]) => ({ tag, since }));
}

/** Reads what the registry has. `needs` tells which newer versions its services want to know. */
export async function lookUp(row: ImageRow, needs: Need[], registry: RegistryClient = client): Promise<Remote> {
  const digest = await registry.digest(row, row.tag);
  const moved = digest !== row.digest;
  const { createdAt, ...described } = await describeDigest(row, digest, registry);
  let { version } = described;
  if (!version) version = moved ? await versionFromTags(row, digest, registry) : row.version;
  // A tag can move to an image built long ago, so what counts is when it was seen to move, the first time.
  const before = row.builds.find((build) => build.digest === digest);
  const movedAt = before ? new Date(before.since) : past(row.digest ? null : createdAt);
  const digestSince = moved ? movedAt : row.digestSince;
  const builds = await markGone(row, pastBuilds(row, digest), needs, registry);
  const newer = await findNewer(row, needs, registry);
  return { digest, version, createdAt, digestSince, digestSeenAt: new Date(), builds, newer };
}

/** Services whose image states no version show the one found for its digest. */
function nameInstalled(row: ImageRow) {
  const unnamed = and(eq(containers.imageKey, row.key), isNull(containers.version));
  for (const container of db.select().from(containers).where(unnamed).all()) {
    const version = knownVersion(row, container.digests);
    if (version) db.update(containers).set({ version }).where(eq(containers.id, container.id)).run();
  }
}

type CheckResult = {
  error?: string;
  /** The failure that makes the image count as failing. */
  alert?: boolean;
  /** The registry has a build or version that was not known before. */
  changed?: boolean;
};

async function checkImage(row: ImageRow, needs: Need[]): Promise<CheckResult> {
  try {
    const remote = await lookUp(row, needs);
    db.update(images)
      .set({ ...remote, checkedAt: new Date(), error: null, failures: 0 })
      .where(eq(images.key, row.key))
      .run();
    nameInstalled({ ...row, ...remote });
    const known = new Set(row.newer.map(({ tag }) => tag));
    const moved = remote.digest !== row.digest || remote.newer.some(({ tag }) => !known.has(tag));
    const changed = row.digest !== null && moved;
    const { digest, version } = remote;
    log.debug("image checked", { image: row.key, digest, version });
    if (changed) {
      const versions = remote.newer.map(({ tag }) => tag).filter((tag) => !known.has(tag));
      log.info("newer image found", { image: row.key, digest, version, newVersions: versions });
    }
    return { changed };
  } catch (error) {
    const message = reason(error);
    const failures = row.failures + 1;
    log.warn("image check failed", { image: row.key, error: message, failures });
    db.update(images)
      .set({ checkedAt: new Date(), error: message, failures })
      .where(eq(images.key, row.key))
      .run();
    return { error: message, alert: failures === getSettings().failedChecksBeforeAlert };
  }
}

/** One notification for all images, since an unreachable registry fails for every image it has. */
export function notifyFailed(failed: CheckFailure[]) {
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
 * With `onlyNew`, images that were checked before are not looked up again. The result is kept for the Checks page.
 */
export function checkImages(keys: string[], why: CheckReason, opts: { onlyNew?: boolean } = {}): Promise<void> {
  progress.total += keys.length;
  queue = queue
    .then(async () => {
      const pending = [...keys];
      const startedAt = new Date();
      const failures: CheckFailure[] = [];
      const failed: CheckFailure[] = [];
      let checked = 0;
      let changed = 0;
      const worker = async () => {
        for (let key = pending.pop(); key !== undefined; key = pending.pop()) {
          // Read now: the settings may have changed while earlier images were looked up.
          const [row] = imageRows([key]);
          const needs = imageNeeds(key).get(key);
          const wanted = row && needs && !(opts.onlyNew && row.checkedAt);
          if (wanted) {
            const result = await checkImage(row, needs);
            checked++;
            if (result.changed) changed++;
            if (result.error) failures.push({ key, error: result.error });
            if (result.error && result.alert) failed.push({ key, error: result.error });
          }
          progress.done++;
        }
      };
      await Promise.all(Array.from({ length: CONCURRENCY }, worker));
      if (checked) {
        failures.sort((a, b) => compareNames(a.key, b.key));
        const result = { images: checked, changed, failures };
        const finishedAt = new Date();
        db.insert(checkRuns).values({ reason: why, startedAt, finishedAt, ...result }).run();
        const durationMs = finishedAt.getTime() - startedAt.getTime();
        log.info("image check done", { reason: why, images: checked, changed, failed: failures.length, durationMs });
      }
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

/** Changes settings, and looks up the images that now need something they were not looked up for. */
export function changeSettings<T>(change: () => T): T {
  const before = imageNeeds();
  const result = change();
  const isNew = (key: string) => (need: Need) =>
    !before.get(key)?.some(({ policy, prereleases }) => policy === need.policy && prereleases === need.prereleases);
  const keys = [...imageNeeds()].filter(([key, needs]) => needs.some(isNew(key))).map(([key]) => key);
  if (keys.length) void checkImages(keys, "settings");
  return result;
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
    void checkImages(batch, "image", opts);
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

/** Images that are looked up, which are those that at least one service does not ignore. */
export const checkedImages = () => imageRows([...imageNeeds().keys()]);

function tick() {
  runAutoUpdates();
  if (checkProgress().running) return;
  notifyDueUpdates();
  const rows = checkedImages();
  const { imageCheckMinutes, failedChecksBeforeAlert } = getSettings();
  const due = dueImages(rows, imageCheckMinutes * 60_000);
  const all = new Set([...due, ...dueRetries(rows, failedChecksBeforeAlert)]);
  if (all.size) void checkImages([...all], due.length ? "schedule" : "retry");
}

let timer: ReturnType<typeof setInterval> | null = null;

export function startImageChecks() {
  if (!timer) timer = setInterval(tick, TICK_MS);
}

/** Drops images no server uses any more. */
export function pruneImages() {
  const used = new Set(usedImageKeys());
  const unused = db
    .select()
    .from(images)
    .all()
    .filter((row) => !used.has(row.key))
    .map((row) => row.key);
  if (unused.length) db.delete(images).where(inArray(images.key, unused)).run();
}

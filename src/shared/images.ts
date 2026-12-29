import { z } from "zod";

/** Image references, versions and the decision whether an image has an update. Used by the server and the UI. */

// --- References ---

export type ImageRef = {
  /** Registry host, "docker.io" for Docker Hub. */
  registry: string;
  /** Full repository, with "library/" for official Docker Hub images. */
  repository: string;
  tag: string | null;
  digest: string | null;
};

const DIGEST = /^sha256:[a-f0-9]{64}$/;
const HOST = /^(?:[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?|\[[a-f0-9:]+\])(?::\d{1,5})?$/i;
const REPOSITORY = /^[a-z0-9]+(?:[._-]+[a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)*$/;
const TAG = /^\w[\w.-]{0,127}$/;

/** Parses an image name as written in a compose file. Returns null for image ids and anything invalid. */
export function parseImageRef(name: string): ImageRef | null {
  let rest = name.trim();
  let digest: string | null = null;
  const at = rest.indexOf("@");
  if (at >= 0) {
    digest = rest.slice(at + 1);
    rest = rest.slice(0, at);
    if (!DIGEST.test(digest)) return null;
  }
  let tag: string | null = null;
  const colon = rest.lastIndexOf(":");
  if (colon > rest.lastIndexOf("/")) {
    tag = rest.slice(colon + 1);
    rest = rest.slice(0, colon);
    if (!TAG.test(tag)) return null;
  }
  if (rest === "sha256" || /^[a-f0-9]{64}$/.test(rest)) return null;

  let registry = "docker.io";
  const slash = rest.indexOf("/");
  const first = slash > 0 ? rest.slice(0, slash) : "";
  if (first && (/[.:]/.test(first) || first === "localhost")) {
    registry = normalizeRegistry(first);
    rest = rest.slice(slash + 1);
  }
  if (registry === "docker.io" && !rest.includes("/")) rest = `library/${rest}`;
  if (!HOST.test(registry) || !REPOSITORY.test(rest)) return null;
  return { registry, repository: rest, tag: tag ?? (digest ? null : "latest"), digest };
}

export function isRegistryHost(value: string): boolean {
  return HOST.test(value);
}

/** Docker Hub is known under several hosts. */
export function normalizeRegistry(host: string): string {
  const value = host.trim().toLowerCase();
  return ["index.docker.io", "registry-1.docker.io", "registry.hub.docker.com"].includes(value) ? "docker.io" : value;
}

/** Id of an image check: the same tag on several servers is looked up once. Null without a tag to follow. */
export function imageKey(ref: ImageRef): string | null {
  return ref.tag ? `${ref.registry}/${ref.repository}:${ref.tag}` : null;
}

/** Name without the Docker Hub prefixes, for example "nginx" or "ghcr.io/owner/app". */
export function shortName(ref: Pick<ImageRef, "registry" | "repository">): string {
  if (ref.registry !== "docker.io") return `${ref.registry}/${ref.repository}`;
  return ref.repository.replace(/^library\//, "");
}

export function shortDigest(digest: string | null | undefined): string {
  return digest ? digest.replace(/^sha256:/, "").slice(0, 12) : "";
}

/** Web page of an image at its registry, if it has a known one. */
export function registryUrl(ref: Pick<ImageRef, "registry" | "repository">): string | null {
  const { registry, repository } = ref;
  if (registry === "docker.io") {
    const official = repository.startsWith("library/");
    return official ? `https://hub.docker.com/_/${repository.slice(8)}` : `https://hub.docker.com/r/${repository}`;
  }
  if (registry === "quay.io") return `https://quay.io/repository/${repository}`;
  if (registry === "ghcr.io" || registry === "gcr.io") return `https://${registry}/${repository}`;
  return null;
}

// --- Tag versions ---

export type TagVersion = {
  prefix: string;
  /** Numeric parts, for example [1, 25, 3]. */
  parts: number[];
  /** Pre-release part, for example { name: "rc", parts: [1] }. Null for a stable version. */
  pre: { name: string; parts: number[] } | null;
  /** Variant without the pre-release part, for example "-alpine3.20". */
  suffix: string;
  /** Prefix, number of parts and suffix without its numbers. Only tags of the same shape are compared. */
  shape: string;
};

const PRE_NAMES = "alpha|beta|rc|pre|prerelease|preview|nightly|canary|snapshot|unstable";
const PRE_SUFFIX = new RegExp(`[-+_.](${PRE_NAMES})[-.]?(\\d*(?:\\.\\d+)*)(?=$|[-+_.])`, "i");
const PRE_VERSION = new RegExp(`(?<![a-z])(${PRE_NAMES})(?![a-z])`, "i");

/** True for versions like "1.29.0-rc.0", "nightly" or "1.2.0rc1". */
export function isPrerelease(version: string | null): boolean {
  return version !== null && PRE_VERSION.test(version);
}

const numbersIn = (text: string) => (text.match(/\d+/g) ?? []).map(Number);

/** "1.25.3-alpine3.20", "v2.1", "16". Null for tags that are not versions, like "latest" or a commit. */
export function parseTag(tag: string): TagVersion | null {
  const match = /^((?:[a-z]+[-_])*(?:[a-z]+)?)(\d+(?:\.\d+){0,3})([-+_].+)?$/i.exec(tag);
  if (!match) return null;
  const [, prefix = "", numbers = "", rest = ""] = match;
  if (/^(sha|git|commit|pr|build)[-_]?$/i.test(prefix) || /^[-_][a-f0-9]{7,40}$/.test(rest)) return null;
  const parts = numbers.split(".").map(Number);
  if (parts.some((part) => !Number.isSafeInteger(part))) return null;
  const found = PRE_SUFFIX.exec(rest);
  const pre = found && { name: found[1]!.toLowerCase(), parts: numbersIn(found[2]!) };
  const suffix = found ? rest.replace(found[0], "") : rest;
  return { prefix, parts, pre, suffix, shape: `${prefix}|${parts.length}|${suffix.replace(/\d+/g, "#")}` };
}

function compareParts(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

/** A stable version comes after its pre-releases, and "rc" after "beta". */
function comparePre(a: TagVersion["pre"], b: TagVersion["pre"]): number {
  if (!a || !b) return Number(!a) - Number(!b);
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  return compareParts(a.parts, b.parts);
}

/** Orders two tags of the same shape by version, then by the numbers in their suffix. */
export function compareTags(a: TagVersion, b: TagVersion): number {
  const byVersion = compareParts(a.parts, b.parts) || comparePre(a.pre, b.pre);
  return byVersion || compareParts(numbersIn(a.suffix), numbersIn(b.suffix));
}

/** Which newer version tags count: any, only the same major, only the same minor, or none (rebuilds only). */
export const TAG_POLICIES = ["major", "minor", "patch", "digest"] as const;
export type TagPolicy = (typeof TAG_POLICIES)[number];

/** A newer version tag, and when it was built if that is known. */
export type NewerTag = { tag: string; since: number | null };

/** A build the tag pointed at before. Times are in milliseconds. */
export type PastBuild = {
  digest: string;
  version: string | null;
  createdAt: number | null;
  /** When the tag was seen to move to it, and when it was last seen there. */
  since: number;
  seenAt: number;
  /** The registry does not have it any more. */
  gone?: boolean;
};

/** Which newer version tags are suggested. New builds of the tag in use always count. */
export const TAG_POLICY_LABELS: Record<TagPolicy, string> = {
  major: "Any newer version",
  minor: "Same major version",
  patch: "Same minor version",
  digest: "None",
};

function allowedBy(policy: TagPolicy, from: TagVersion, to: TagVersion): boolean {
  if (policy === "digest") return false;
  if (policy === "major") return true;
  if (from.parts[0] !== to.parts[0]) return false;
  return policy === "minor" || from.parts[1] === to.parts[1];
}

/**
 * The newest tag of the same shape that the policy allows, or null when `current` is the newest.
 * Pre-releases count only when asked for, or when `current` is one itself.
 */
export function newestTag(current: string, tags: string[], policy: TagPolicy, prereleases = false): string | null {
  return versionsAfter(current, tags, policy, prereleases)[0] ?? null;
}

/** All newer tags that the policy allows, newest first. */
function versionsAfter(current: string, tags: string[], policy: TagPolicy, prereleases: boolean): string[] {
  const from = parseTag(current);
  if (!from) return [];
  const newer = tags.flatMap((tag) => {
    const version = parseTag(tag);
    if (!version || version.shape !== from.shape || !allowedBy(policy, from, version)) return [];
    if (version.pre && !prereleases && !from.pre) return [];
    // Some images mix versions with dates or build numbers, for example "2.4" and "20240101".
    if (from.parts[0]! < 1000 && version.parts[0]! >= 1000) return [];
    return compareTags(version, from) > 0 ? [{ tag, version }] : [];
  });
  return newer.sort((a, b) => compareTags(b.version, a.version)).map(({ tag }) => tag);
}

/** Newer tags of the same major version, and of later ones, which must not hide the first. Newest first. */
export function newerTags(current: string, tags: string[], policy: TagPolicy, prereleases = false) {
  const minors = versionsAfter(current, tags, policy === "major" ? "minor" : policy, prereleases);
  const all = policy === "major" ? versionsAfter(current, tags, policy, prereleases) : [];
  return { minors, majors: all.filter((tag) => !minors.includes(tag)) };
}

const CHANNEL = /(?<![a-z0-9])(latest|stable)(?![a-z0-9])/i;

/** Tags like "latest" move with releases, and are expected to point at a stable one. */
export function expectsStable(tag: string): boolean {
  const version = parseTag(tag);
  return version ? !version.pre : CHANNEL.test(tag);
}

/** The newest full version tags that "latest" or "latest-alpine" could be the same image as, newest first. */
export function versionTagsFor(channel: string, tags: string[], limit: number): string[] {
  if (parseTag(channel) || !CHANNEL.test(channel)) return [];
  const at = channel.search(CHANNEL);
  const prefix = channel.slice(0, at);
  const suffix = channel.slice(at).replace(CHANNEL, "");
  return tags
    .map((tag) => ({ tag, version: parseTag(tag) }))
    .filter((t): t is { tag: string; version: TagVersion } => {
      const { version } = t;
      if (!version || version.parts.length < 2 || version.parts[0]! >= 1000) return false;
      return version.prefix.replace(/v$/i, "") === prefix && version.suffix === suffix;
    })
    // "1.29.0" says more than "1.29", which is the same image.
    .sort((a, b) => compareTags(b.version, a.version) || b.version.parts.length - a.version.parts.length)
    .slice(0, limit)
    .map((t) => t.tag);
}

export type UpdateLevel = "major" | "minor" | "patch" | "rebuild";

function updateLevel(from: string, to: string): UpdateLevel {
  const a = parseTag(from);
  const b = parseTag(to);
  if (!a || !b) return "rebuild";
  if (a.parts[0] !== b.parts[0]) return "major";
  if (a.parts[1] !== b.parts[1]) return "minor";
  return "patch";
}

// --- Versions inside an image ---

/** Labels the agent reports and the registry check reads. */
export const VERSION_LABEL = "org.opencontainers.image.version";
const REF_NAME_LABEL = "org.opencontainers.image.ref.name";

/** Official images without a version label keep the version in an environment variable of the image. */
const ENV_NAMES: Record<string, string> = { postgres: "PG_VERSION", mongo: "MONGO_VERSION" };

export function versionEnvName(repository: string): string {
  const name = repository.split("/").at(-1) ?? "";
  return ENV_NAMES[name] ?? `${name.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_VERSION`;
}

export type ImageMeta = { labels: Record<string, string>; env: Record<string, string> };

/** Version of an image from its label, its environment, or a version tag. Null when nothing states it. */
export function imageVersion(repository: string, tag: string | null, meta: ImageMeta): string | null {
  const name = repository.split("/").at(-1);
  // Images built on Ubuntu inherit Ubuntu's own version label.
  const inherited = meta.labels[REF_NAME_LABEL] === "ubuntu" && name !== "ubuntu";
  const label = meta.labels[VERSION_LABEL]?.trim();
  if (label && !inherited && /\d/.test(label)) return label.slice(0, 100);
  const env = /^(?:\d+:)?v?(\d+(?:\.\d+)*)/.exec(meta.env[versionEnvName(repository)]?.trim() ?? "");
  if (env) return env[1]!;
  return tag && parseTag(tag) ? tag : null;
}

// --- Agent inventory ---

const text = (max: number) => z.string().max(max);
const strings = z.record(text(200), text(500)).default({});

export const inventoryItemSchema = z.object({
  /** Compose project, empty for containers started without Compose. */
  project: text(255),
  /** Compose service, or the container name without Compose. */
  service: text(255).min(1),
  /** Name of the resource in Coolify. Agents before 0.3.1 do not send it. */
  resourceName: text(255).optional(),
  container: text(255),
  /** Number of containers of the service. */
  replicas: z.number().int().min(1).max(10_000),
  state: text(32),
  image: text(512),
  imageId: text(128),
  digests: z.array(text(128)).max(32),
  labels: strings,
  env: strings,
  createdAt: text(64),
});

export const inventorySchema = z.object({
  dockerVersion: text(64),
  /** Why Docker could not be read. The items of the last good report are kept. */
  error: text(500).default(""),
  items: z.array(inventoryItemSchema).max(5000),
});

export type InventoryItem = z.infer<typeof inventoryItemSchema>;
export type Inventory = z.infer<typeof inventorySchema>;

// --- Update decision ---

export type InstalledImage = {
  image: string;
  tag: string | null;
  digests: string[];
  version: string | null;
  imageCreatedAt?: Date | null;
};

export type RemoteImage = {
  digest: string | null;
  version: string | null;
  /** Builds the tag pointed at before, newest first. */
  builds: PastBuild[];
  /** Newer version tags of the same major version, and of later ones, newest first. */
  minors: NewerTag[];
  majors: NewerTag[];
  /** Too many checks in a row failed. A single failure keeps the last known state. */
  failing: boolean;
  checkedAt: Date | string | null;
  ignored: boolean;
  /** Targets of updates the user chose to skip. */
  skipped: string[];
  /** Report pre-releases too. */
  prereleases: boolean;
  /** Since when the tag points at `digest`. Null when not known. */
  digestSince: Date | null;
  /** Minutes a release has to be out before it is reported. */
  minAgeMinutes: number;
  /** Name builds without a version by their short digest. */
  showDigest?: boolean;
};

/** waiting: not old enough yet. prerelease: the tag moved to a pre-release. */
export type OfferStatus = "update" | "waiting" | "prerelease" | "skipped";

/** Something newer than what runs: another build of the same tag, or a newer version tag. */
export type Offer = {
  status: OfferStatus;
  level: UpdateLevel;
  current: string | null;
  latest: string | null;
  /** Identifies the update, so it is notified and skipped once. */
  target: string;
  /** When a waiting update is old enough. */
  readyAt: Date | null;
};

/**
 * suggestion: the tag in use is up to date, but a newer version tag exists. pinned: only a digest is given.
 * local: built on the server. unknown: not checked yet. error: the registry could not be read several times in a row.
 */
export type ImageStatus =
  | OfferStatus
  | "suggestion"
  | "current"
  | "ignored"
  | "pinned"
  | "local"
  | "unknown"
  | "error";

const MINUTE = 60_000;

/** Units a minimum age can be given in, in minutes. */
export const AGE_UNITS = { minutes: 1, hours: 60, days: 1440 } as const;
export type AgeUnit = keyof typeof AGE_UNITS;
export const MAX_AGE_MINUTES = 90 * AGE_UNITS.days;

/** The largest unit that gives a whole number. */
export function ageUnit(minutes: number): AgeUnit {
  if (minutes % AGE_UNITS.days === 0) return "days";
  return minutes % AGE_UNITS.hours === 0 ? "hours" : "minutes";
}

/** "1 day", "12 hours" or "None". */
export function ageLabel(minutes: number): string {
  if (!minutes) return "None";
  const unit = ageUnit(minutes);
  const amount = minutes / AGE_UNITS[unit];
  return `${amount} ${amount === 1 ? unit.slice(0, -1) : unit}`;
}

/** The offer that matters most and the resulting status. `offers` has all of them. */
export type Evaluation = Omit<Offer, "status" | "level" | "target"> & {
  status: ImageStatus;
  level: UpdateLevel | null;
  target: string | null;
  offers: Offer[];
};

export const tagTarget = (tag: string) => `tag:${tag}`;

/** Another version tag is only suggested. An update is a new build of the tag in use. */
export const isSuggestion = ({ level }: Pick<Offer, "level">) => level !== "rebuild";

/**
 * Whether the tag stayed on a build long enough to fall back to it. A broken or malicious build is usually replaced
 * soon, and must not be installed once it is old enough. Counts only until the last check that still saw it.
 */
export function stayedLongEnough({ since, seenAt }: PastBuild, minAgeMinutes: number): boolean {
  return seenAt - since >= (minAgeMinutes * MINUTE) / 2;
}

/** How a build is shown: its version, else the digest if wanted, else the tag it was pulled by. */
export function buildName(
  { version, tag, digest }: { version: string | null; tag: string | null; digest?: string },
  showDigest = false,
): string | null {
  return version ?? ((showDigest && shortDigest(digest)) || tag);
}

const installedName = ({ version, tag, digests }: InstalledImage, showDigest?: boolean) =>
  buildName({ version, tag, digest: digests[0] }, showDigest);

type Candidate = Omit<Offer, "status" | "readyAt"> & { since: number | null; prerelease?: boolean };

/**
 * The newest candidate that is old enough, so that frequent releases do not put off updates forever. The newest one
 * that still waits is listed after it, or when all wait, after the one that is ready first. Skipping one also leaves
 * out those before it. Candidates come newest first.
 */
function pickOffers(candidates: Candidate[], { skipped, minAgeMinutes }: RemoteImage, now: number): Offer[] {
  const ready: Offer[] = [];
  const waiting: (Offer & { readyAt: Date })[] = [];
  const unwanted: Offer[] = [];
  for (const { since, prerelease, ...offer } of candidates) {
    if (skipped.includes(offer.target)) {
      unwanted.push({ ...offer, status: "skipped", readyAt: null });
      break;
    }
    const readyAt = new Date((since ?? 0) + minAgeMinutes * MINUTE);
    if (prerelease) unwanted.push({ ...offer, status: "prerelease", readyAt: null });
    else if (readyAt.getTime() > now) waiting.push({ ...offer, status: "waiting", readyAt });
    else {
      ready.push({ ...offer, status: "update", readyAt: null });
      break;
    }
  }
  const [first] = waiting.toSorted((a, b) => a.readyAt.getTime() - b.readyAt.getTime());
  const listed = waiting.filter((offer) => offer === waiting[0] || (offer === first && !ready.length));
  return [...ready, ...listed.sort((a, b) => a.readyAt.getTime() - b.readyAt.getTime()), ...unwanted];
}

/** Builds of the tag that came after the installed one, newest first. */
function buildsAfter(installed: InstalledImage, remote: RemoteImage): Candidate[] {
  const { digest, version, digestSince, builds, minAgeMinutes } = remote;
  if (!digest || installed.digests.includes(digest)) return [];
  const own = builds.findIndex((build) => installed.digests.includes(build.digest));
  // An installed build that was never seen here can be newer than the past ones. Then only the build dates tell.
  const builtAt = installed.imageCreatedAt?.getTime() ?? 0;
  const isLater = ({ createdAt }: PastBuild) => builtAt > 0 && createdAt !== null && createdAt > builtAt;
  const past = own < 0 ? builds.filter(isLater) : builds.slice(0, own);
  // Someone already running a pre-release gets the next one too.
  const stableOnly = !remote.prereleases && expectsStable(installed.tag!) && !isPrerelease(installed.version);
  const usable = past.filter((build) => {
    return !build.gone && stayedLongEnough(build, minAgeMinutes) && !(stableOnly && isPrerelease(build.version));
  });
  const current = installedName(installed, remote.showDigest);
  const candidate = (target: string, version: string | null, since: number | null): Candidate => {
    const latest = buildName({ version, tag: null, digest: target }, remote.showDigest);
    return { level: "rebuild", current, latest, target, since, prerelease: stableOnly && isPrerelease(version) };
  };
  return [
    candidate(digest, version, digestSince?.getTime() ?? null),
    ...usable.map((build) => candidate(build.digest, build.version, build.since)),
  ];
}

/** New builds of the tag in use come first, then newer versions of the same major version, then a new major. */
function findOffers(installed: InstalledImage, remote: RemoteImage, now: number): Offer[] {
  const tag = installed.tag!;
  const versions = (tags: NewerTag[]): Candidate[] =>
    tags.map(({ tag: latest, since }) => {
      return { level: updateLevel(tag, latest), current: tag, latest, target: tagTarget(latest), since };
    });
  return [buildsAfter(installed, remote), versions(remote.minors), versions(remote.majors)].flatMap((candidates) =>
    pickOffers(candidates, remote, now),
  );
}

const OFFER_ORDER: OfferStatus[] = ["update", "waiting", "prerelease", "skipped"];

export function evaluateImage(
  installed: InstalledImage,
  remote: RemoteImage | null,
  now = Date.now(),
): Evaluation {
  const current = installedName(installed, remote?.showDigest);
  const result = (status: ImageStatus, extra: Partial<Evaluation> = {}): Evaluation => ({
    status,
    level: null,
    current,
    latest: null,
    target: null,
    readyAt: null,
    offers: [],
    ...extra,
  });

  if (!installed.tag) return result(installed.image.includes("@") ? "pinned" : "local");
  if (installed.digests.length === 0) return result("local");
  if (remote?.ignored) return result("ignored");
  if (!remote?.checkedAt) return result("unknown");

  const offers = findOffers(installed, remote, now);
  const best = (among: Offer[]) =>
    OFFER_ORDER.map((status) => among.find((offer) => offer.status === status)).find(Boolean);
  const own = best(offers.filter((offer) => !isSuggestion(offer)));
  if (own && own.status !== "skipped") return result(own.status, { ...own, offers });
  // A newer version must not hide that builds of the own one cannot be checked.
  if (remote.failing) return result("error", { offers });
  const newer = offers.find((offer) => isSuggestion(offer) && offer.status === "update");
  if (newer) return result("suggestion", { ...newer, status: "suggestion", current, offers });
  const other = best(offers);
  if (other) return result(other.status, { ...other, offers });
  if (!remote.digest) return result("unknown");
  return result("current", { latest: remote.version ?? current });
}

/**
 * Newer builds of the tag a container already uses, which can be installed without changing a compose file. The one
 * to install comes first. Not ready means it is not old enough yet.
 */
export function newerBuilds(installed: InstalledImage, offers: Offer[]) {
  if (installed.image.includes("@")) return [];
  return offers
    .filter(({ level, status }) => level === "rebuild" && (status === "update" || status === "waiting"))
    .map(({ status, target, latest }) => ({ digest: target, latest, ready: status === "update" }));
}

/** How an update reads in lists and messages: "1.27 → 1.29", or a new build when the version is the same. */
export function describeUpdate(update: Pick<Evaluation, "current" | "latest">): string {
  const { current, latest } = update;
  if (latest && latest !== current) return `${current ?? "unknown"} → ${latest}`;
  return current ? `${current}, new build` : "new build";
}

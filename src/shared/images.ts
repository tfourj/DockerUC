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
  suffix: string;
  /** Prefix, number of parts and suffix without its numbers. Only tags of the same shape are compared. */
  shape: string;
};

/** "1.25.3-alpine3.20", "v2.1", "16". Null for tags that are not versions, like "latest" or a commit. */
export function parseTag(tag: string): TagVersion | null {
  const match = /^((?:[a-z]+[-_])*(?:[a-z]+)?)(\d+(?:\.\d+){0,3})([-+_].+)?$/i.exec(tag);
  if (!match) return null;
  const [, prefix = "", numbers = "", suffix = ""] = match;
  if (/^(sha|git|commit|pr|build)[-_]?$/i.test(prefix) || /^[-_][a-f0-9]{7,40}$/.test(suffix)) return null;
  const parts = numbers.split(".").map(Number);
  if (parts.some((part) => !Number.isSafeInteger(part))) return null;
  return { prefix, parts, suffix, shape: `${prefix}|${parts.length}|${suffix.replace(/\d+/g, "#")}` };
}

function compareParts(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

const suffixParts = (tag: TagVersion) => (tag.suffix.match(/\d+/g) ?? []).map(Number);

/** Orders two tags of the same shape by version, then by the numbers in their suffix. */
export function compareTags(a: TagVersion, b: TagVersion): number {
  return compareParts(a.parts, b.parts) || compareParts(suffixParts(a), suffixParts(b));
}

/** Which newer version tags count: any, only the same major, only the same minor, or none (rebuilds only). */
export const TAG_POLICIES = ["major", "minor", "patch", "digest"] as const;
export type TagPolicy = (typeof TAG_POLICIES)[number];

export const TAG_POLICY_LABELS: Record<TagPolicy, string> = {
  major: "Any newer version",
  minor: "Same major version",
  patch: "Same minor version",
  digest: "Only rebuilds of the same tag",
};

function allowedBy(policy: TagPolicy, from: TagVersion, to: TagVersion): boolean {
  if (policy === "digest") return false;
  if (policy === "major") return true;
  if (from.parts[0] !== to.parts[0]) return false;
  return policy === "minor" || from.parts[1] === to.parts[1];
}

/** The newest tag of the same shape that the policy allows, or null when `current` is the newest. */
export function newestTag(current: string, tags: string[], policy: TagPolicy): string | null {
  const from = parseTag(current);
  if (!from) return null;
  let best = from;
  let bestTag: string | null = null;
  for (const tag of tags) {
    const candidate = parseTag(tag);
    if (!candidate || candidate.shape !== from.shape || !allowedBy(policy, from, candidate)) continue;
    // Some images mix versions with dates or build numbers, for example "2.4" and "20240101".
    if (from.parts[0]! < 1000 && candidate.parts[0]! >= 1000) continue;
    if (compareTags(candidate, best) > 0) {
      best = candidate;
      bestTag = tag;
    }
  }
  return bestTag;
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
};

export type RemoteImage = {
  digest: string | null;
  version: string | null;
  newestTag: string | null;
  error: string | null;
  checkedAt: Date | string | null;
  ignored: boolean;
  /** An update the user chose to skip. */
  skippedTarget: string | null;
};

/**
 * update: something newer exists. pinned: only a digest is given. local: built on the server.
 * unknown: not checked yet. error: the registry could not be read.
 */
export type ImageStatus = "update" | "current" | "skipped" | "ignored" | "pinned" | "local" | "unknown" | "error";

export type Evaluation = {
  status: ImageStatus;
  level: UpdateLevel | null;
  current: string | null;
  latest: string | null;
  /** Identifies the update, so it is notified and skipped once. */
  target: string | null;
};

export function evaluateImage(installed: InstalledImage, remote: RemoteImage | null): Evaluation {
  const current = installed.version ?? installed.tag;
  const result = (status: ImageStatus, extra: Partial<Evaluation> = {}): Evaluation => ({
    status,
    level: null,
    current,
    latest: null,
    target: null,
    ...extra,
  });

  if (!installed.tag) return result(installed.image.includes("@") ? "pinned" : "local");
  if (installed.digests.length === 0) return result("local");
  if (remote?.ignored) return result("ignored");
  if (!remote?.checkedAt) return result("unknown");

  const found = (extra: Partial<Evaluation>) =>
    result(extra.target === remote.skippedTarget ? "skipped" : "update", extra);
  if (remote.newestTag) {
    const { newestTag: latest } = remote;
    const level = updateLevel(installed.tag, latest);
    return found({ level, current: installed.tag, latest, target: `tag:${latest}` });
  }
  if (remote.digest && !installed.digests.includes(remote.digest)) {
    return found({ level: "rebuild", latest: remote.version, target: remote.digest });
  }
  if (remote.error) return result("error");
  return result("current", { latest: remote.version ?? current });
}

/** How an update reads in lists and messages: "1.27 → 1.29", or a new build when the version is the same. */
export function describeUpdate(update: Pick<Evaluation, "current" | "latest">): string {
  const { current, latest } = update;
  if (latest && latest !== current) return `${current ?? "unknown"} → ${latest}`;
  return current ? `${current}, new build` : "new build";
}

import { sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { TagPolicy } from "../../shared/images";

const now = sql`(unixepoch() * 1000)`;
const ts = () => integer({ mode: "timestamp_ms" });
const bool = () => integer({ mode: "boolean" });
const uuid = () => text().primaryKey().$defaultFn(() => crypto.randomUUID());

// Better Auth core tables (model names: user, session, account, verification)

export const user = sqliteTable("user", {
  id: text().primaryKey(),
  name: text().notNull(),
  email: text().notNull().unique(),
  emailVerified: bool().notNull().default(false),
  image: text(),
  twoFactorEnabled: bool().notNull().default(false),
  createdAt: ts().notNull().default(now),
  updatedAt: ts().notNull().default(now),
});

export const session = sqliteTable("session", {
  id: text().primaryKey(),
  expiresAt: ts().notNull(),
  token: text().notNull().unique(),
  createdAt: ts().notNull().default(now),
  updatedAt: ts().notNull().default(now),
  ipAddress: text(),
  userAgent: text(),
  // Updated on API requests, unlike updatedAt which only moves when the session is renewed.
  lastActiveAt: ts(),
  lastIp: text(),
  userId: text()
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
});

export const account = sqliteTable("account", {
  id: text().primaryKey(),
  accountId: text().notNull(),
  providerId: text().notNull(),
  userId: text()
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  accessToken: text(),
  refreshToken: text(),
  idToken: text(),
  accessTokenExpiresAt: ts(),
  refreshTokenExpiresAt: ts(),
  scope: text(),
  password: text(),
  createdAt: ts().notNull().default(now),
  updatedAt: ts().notNull().default(now),
});

export const verification = sqliteTable("verification", {
  id: text().primaryKey(),
  identifier: text().notNull(),
  value: text().notNull(),
  expiresAt: ts().notNull(),
  createdAt: ts().notNull().default(now),
  updatedAt: ts().notNull().default(now),
});

// Better Auth two-factor plugin. The secret and backup codes are encrypted with BETTER_AUTH_SECRET.
export const twoFactor = sqliteTable(
  "two_factor",
  {
    id: text().primaryKey(),
    userId: text()
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    secret: text().notNull(),
    backupCodes: text().notNull(),
    verified: bool().notNull().default(true),
    failedVerificationCount: integer().notNull().default(0),
    lockedUntil: ts(),
  },
  (t) => [index("two_factor_user_idx").on(t.userId)],
);

// App tables

/** Install-wide key/value pairs. Secrets are stored encrypted. */
export const settings = sqliteTable("settings", {
  key: text().primaryKey(),
  value: text().notNull(),
  updatedAt: ts().notNull().default(now),
});

export const events = sqliteTable(
  "events",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    type: text().notNull(),
    severity: text().notNull().default("info"),
    serverId: text(),
    title: text().notNull(),
    message: text().notNull(),
    data: text({ mode: "json" }).$type<Record<string, unknown>>(),
    createdAt: ts().notNull().default(now),
  },
  (t) => [index("events_created_idx").on(t.createdAt), index("events_type_idx").on(t.type)],
);

/** A machine running Docker and dockeruc-agent. */
export const servers = sqliteTable("servers", {
  id: uuid(),
  name: text().notNull(),
  description: text(),
  online: bool().notNull().default(false),
  lastSeenAt: ts(),
  dockerVersion: text(),
  /** Why the agent cannot read Docker, null when it can. */
  dockerError: text(),
  /** Last successful inventory. */
  reportedAt: ts(),
  /** Patterns of services that are left out, see src/shared/exclude.ts. */
  excludedImages: text({ mode: "json" }).$type<string[]>().notNull().default([]),
  excludedContainers: text({ mode: "json" }).$type<string[]>().notNull().default([]),
  /** Replace containers when a newer build of their image is ready, unless a service overrides it. */
  autoUpdate: bool().notNull().default(false),
  createdAt: ts().notNull().default(now),
  updatedAt: ts().notNull().default(now),
});

export const agents = sqliteTable("agents", {
  id: uuid(),
  serverId: text()
    .notNull()
    .unique()
    .references(() => servers.id, { onDelete: "cascade" }),
  /** Ed25519 key the agent signs its hello with. */
  publicKey: text().notNull().unique(),
  /** binary: systemd service that updates itself. docker: container, updated by pulling its image. */
  mode: text().$type<"binary" | "docker">().notNull().default("binary"),
  version: text(),
  os: text(),
  arch: text(),
  hostname: text(),
  connected: bool().notNull().default(false),
  lastSeenAt: ts(),
  enrolledAt: ts().notNull().default(now),
  autoUpdate: bool().notNull().default(true),
  updateStatus: text(),
  latestVersion: text(),
  lastUpdateError: text(),
  updateCheckedAt: ts(),
  /** Container updates were allowed on the machine. The server cannot change this. */
  canUpdate: bool().notNull().default(false),
});

export const enrollmentTokens = sqliteTable("enrollment_tokens", {
  id: uuid(),
  serverId: text()
    .notNull()
    .references(() => servers.id, { onDelete: "cascade" }),
  tokenHash: text().notNull().unique(),
  expiresAt: ts().notNull(),
  usedAt: ts(),
  createdAt: ts().notNull().default(now),
});

export const commands = sqliteTable(
  "commands",
  {
    id: uuid(),
    agentId: text()
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    type: text().notNull(),
    payload: text({ mode: "json" }).$type<Record<string, string>>(),
    status: text().notNull().default("pending"),
    attempts: integer().notNull().default(0),
    createdAt: ts().notNull().default(now),
    sentAt: ts(),
    ackedAt: ts(),
    expiresAt: ts().notNull(),
    error: text(),
  },
  (t) => [index("commands_agent_status_idx").on(t.agentId, t.status)],
);

/** A Compose service, or a container started without Compose, as last reported by its server. */
export const containers = sqliteTable(
  "containers",
  {
    id: uuid(),
    serverId: text()
      .notNull()
      .references(() => servers.id, { onDelete: "cascade" }),
    /** Compose project, empty without Compose. */
    project: text().notNull(),
    service: text().notNull(),
    container: text().notNull(),
    replicas: integer().notNull().default(1),
    state: text().notNull(),
    /** Image as written in the compose file. */
    image: text().notNull(),
    /** Id in `images`, null when there is no tag to follow. */
    imageKey: text(),
    tag: text(),
    imageId: text().notNull(),
    digests: text({ mode: "json" }).$type<string[]>().notNull(),
    version: text(),
    sourceUrl: text(),
    imageCreatedAt: ts(),
    /** Update already notified, so each is sent once. */
    notifiedTarget: text(),
    updatedAt: ts().notNull().default(now),
  },
  (t) => [
    uniqueIndex("containers_service_idx").on(t.serverId, t.project, t.service),
    index("containers_image_idx").on(t.imageKey),
  ],
);

/** Automatic updates of a service and how its last one went. Kept when the service is gone for a while. */
export const serviceUpdates = sqliteTable(
  "service_updates",
  {
    serverId: text()
      .notNull()
      .references(() => servers.id, { onDelete: "cascade" }),
    project: text().notNull(),
    service: text().notNull(),
    /** Null uses the server's setting. */
    autoUpdate: bool(),
    /** rolled_back: the new build did not work, so it is not tried again automatically. Null when all is well. */
    status: text().$type<"updating" | "failed" | "rolled_back">(),
    /** Digest of the build being installed or that failed. */
    target: text(),
    error: text(),
    /** Failure already notified, so each is sent once. */
    notifiedTarget: text(),
    changedAt: ts(),
  },
  (t) => [primaryKey({ columns: [t.serverId, t.project, t.service] })],
);

/** What the registry offers for an image tag, shared by every server that uses it. */
export const images = sqliteTable("images", {
  /** registry/repository:tag */
  key: text().primaryKey(),
  registry: text().notNull(),
  repository: text().notNull(),
  tag: text().notNull(),
  /** Digest the tag points at now. */
  digest: text(),
  version: text(),
  createdAt: ts(),
  /** Newer version tag allowed by the policy, null when the tag is the newest. */
  newestTag: text(),
  /** When the tag was seen to move to `digest`, or its build date at the first check. */
  digestSince: ts(),
  /** Build date of `newestTag`. */
  newestSince: ts(),
  checkedAt: ts(),
  error: text(),
  failures: integer().notNull().default(0),
  /** Null uses the default from the settings. */
  policy: text().$type<TagPolicy>(),
  ignored: bool().notNull().default(false),
  skippedTarget: text(),
  prereleases: bool().notNull().default(false),
  /** Null uses the default from the settings. */
  minAgeDays: integer(),
});

/** Sign-in for private registries. */
export const registries = sqliteTable("registries", {
  id: uuid(),
  host: text().notNull().unique(),
  username: text(),
  /** Encrypted password or access token, never sent to the browser. */
  passwordEnc: text(),
  /** Use plain HTTP, for registries on the local network. */
  insecure: bool().notNull().default(false),
  createdAt: ts().notNull().default(now),
  updatedAt: ts().notNull().default(now),
});

export const channels = sqliteTable("channels", {
  id: uuid(),
  name: text().notNull(),
  type: text().notNull(),
  /** Encrypted provider config, never sent to the browser in full. */
  configEnc: text().notNull(),
  enabled: bool().notNull().default(true),
  events: text({ mode: "json" }).$type<string[]>().notNull(),
  /** Only events of these servers, null for all. */
  serverIds: text({ mode: "json" }).$type<string[] | null>(),
  titleTemplate: text(),
  bodyTemplate: text(),
  createdAt: ts().notNull().default(now),
  updatedAt: ts().notNull().default(now),
});

export const deliveries = sqliteTable(
  "deliveries",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    eventId: integer()
      .notNull()
      .references(() => events.id, { onDelete: "cascade" }),
    channelId: text()
      .notNull()
      .references(() => channels.id, { onDelete: "cascade" }),
    status: text().notNull().default("pending"),
    attempts: integer().notNull().default(0),
    nextAttemptAt: ts(),
    lastError: text(),
    deliveredAt: ts(),
    createdAt: ts().notNull().default(now),
  },
  (t) => [index("deliveries_status_idx").on(t.status, t.nextAttemptAt), index("deliveries_event_idx").on(t.eventId)],
);

export const deliveryAttempts = sqliteTable("delivery_attempts", {
  id: integer().primaryKey({ autoIncrement: true }),
  deliveryId: integer()
    .notNull()
    .references(() => deliveries.id, { onDelete: "cascade" }),
  attempt: integer().notNull(),
  ok: bool().notNull(),
  error: text(),
  durationMs: integer(),
  createdAt: ts().notNull().default(now),
});

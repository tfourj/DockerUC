import { sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { BackupImage, BackupMode, BackupSource, BackupStatus, VerifyResult } from "../../shared/backups";
import type { CheckFailure, CheckReason } from "../../shared/checks";
import type { ScriptService, ScriptStep, ScriptVars } from "../../shared/scripts";
import type { NewerTag, PastBuild, TagPolicy } from "../../shared/images";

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
  /** Back up a project before one of its services is updated, unless the service overrides it. */
  backupMode: text().$type<BackupMode>().notNull().default("off"),
  /** Include mounted folders in these backups, not only volumes. */
  backupFolders: bool().notNull().default(false),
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
  /** It was reported as disconnected, so its return is news. */
  disconnectNotified: bool().notNull().default(false),
  lastSeenAt: ts(),
  enrolledAt: ts().notNull().default(now),
  autoUpdate: bool().notNull().default(true),
  updateStatus: text(),
  latestVersion: text(),
  lastUpdateError: text(),
  updateCheckedAt: ts(),
  /** Container updates were allowed on the machine. The server cannot change this. */
  canUpdate: bool().notNull().default(false),
  /** Containers can be started and stopped, which needs an agent newer than 0.2.0 that may update them. */
  canControl: bool().notNull().default(false),
  /** Backups were allowed on the machine. The server cannot change this. */
  canBackup: bool().notNull().default(false),
  /** Folders that scripts may add to backups, as allowed on the machine. Null for agents that cannot select files. */
  backupPaths: text({ mode: "json" }).$type<string[]>(),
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
    /** Name of the resource in Coolify, whose projects are random ids. */
    resourceName: text(),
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
    updatedAt: ts().notNull().default(now),
  },
  (t) => [
    uniqueIndex("containers_service_idx").on(t.serverId, t.project, t.service),
    index("containers_image_idx").on(t.imageKey),
  ],
);

/** How a service is checked and updated. Null uses the setting of the server or of DockerUC. */
const serviceSettings = () => ({
  autoUpdate: bool(),
  backupMode: text().$type<BackupMode>(),
  policy: text().$type<TagPolicy>(),
  minAgeMinutes: integer(),
  prereleases: bool().notNull().default(false),
  ignored: bool().notNull().default(false),
  showDigest: bool(),
});

/** Services in a group use its settings instead of their own. */
export const settingsGroups = sqliteTable("settings_groups", {
  id: uuid(),
  name: text().notNull().unique(),
  ...serviceSettings(),
  createdAt: ts().notNull().default(now),
});

/** Settings of a service and how its last update went. Kept when the service is gone for a while. */
export const serviceUpdates = sqliteTable(
  "service_updates",
  {
    serverId: text()
      .notNull()
      .references(() => servers.id, { onDelete: "cascade" }),
    project: text().notNull(),
    service: text().notNull(),
    ...serviceSettings(),
    /** While it is in a group, its own settings above are not used. */
    groupId: text().references(() => settingsGroups.id, { onDelete: "set null" }),
    /** Targets of updates the user chose to skip. Never shared, as they belong to one image. */
    skipped: text({ mode: "json" }).$type<string[]>().notNull().default([]),
    /** rolled_back: the new build did not work, so it is not tried again automatically. Null when all is well. */
    status: text().$type<"updating" | "failed" | "rolled_back">(),
    /** Digest of the build being installed or that failed. */
    target: text(),
    error: text(),
    /** Available updates already notified, so each is sent once, even if the service was gone for a while. */
    notified: text({ mode: "json" }).$type<string[]>().notNull().default([]),
    /** Failure already notified, so each is sent once. */
    notifiedTarget: text(),
    changedAt: ts(),
  },
  (t) => [primaryKey({ columns: [t.serverId, t.project, t.service] })],
);

/** A backup of a Compose project, or of one container without Compose. */
export const backups = sqliteTable(
  "backups",
  {
    id: uuid(),
    /** Null once the server was removed. */
    serverId: text().references(() => servers.id, { onDelete: "set null" }),
    serverName: text().notNull(),
    project: text().notNull(),
    /** Only set without Compose. */
    service: text().notNull(),
    status: text().$type<BackupStatus>().notNull(),
    /** Folder in the storage. */
    path: text().notNull(),
    /** Objects in that folder. While it runs, as many as could be there. */
    chunks: integer().notNull().default(0),
    /** Objects after those that hold the list of its files. None from agents that do not send it. */
    indexChunks: integer().notNull().default(0),
    /** Stored size in bytes. */
    size: integer().notNull().default(0),
    /** The containers were stopped meanwhile. */
    stop: bool().notNull(),
    sources: text({ mode: "json" }).$type<BackupSource[]>().notNull().default([]),
    /** Mounts with data that were left out. */
    skipped: text({ mode: "json" }).$type<string[]>().notNull().default([]),
    /** Paths of the compose files and .env files in it. */
    files: text({ mode: "json" }).$type<string[]>().notNull().default([]),
    /** Builds the services ran, which a restore brings back. */
    images: text({ mode: "json" }).$type<BackupImage[]>().notNull(),
    /** The update that waits for this backup. */
    update: text({ mode: "json" }).$type<{ service: string; image: string; digest: string; tag?: string } | null>(),
    /** Folders and patterns that scripts added or left out. */
    include: text({ mode: "json" }).$type<string[]>().notNull().default([]),
    exclude: text({ mode: "json" }).$type<string[]>().notNull().default([]),
    /** Made by the daily schedule of its project. */
    scheduled: bool().notNull().default(false),
    error: text(),
    createdAt: ts().notNull().default(now),
    /** Last sign of progress. */
    activeAt: ts().notNull().default(now),
    finishedAt: ts(),
    restoredAt: ts(),
    restoreError: text(),
    /** Last time it was read completely. Unknown when the storage did not answer. */
    verifiedAt: ts(),
    verifyResult: text().$type<VerifyResult>(),
    verifyError: text(),
    /** Size of the data in it, known once it was verified. */
    unpackedSize: integer(),
  },
  (t) => [index("backups_server_idx").on(t.serverId, t.project)],
);

/** Daily backups of a Compose project, or of one container without Compose. */
export const backupSchedules = sqliteTable(
  "backup_schedules",
  {
    id: uuid(),
    serverId: text()
      .notNull()
      .references(() => servers.id, { onDelete: "cascade" }),
    project: text().notNull(),
    /** Only set without Compose. */
    service: text().notNull(),
    enabled: bool().notNull().default(true),
    /** Time of day as HH:MM, in the timezone of the settings. */
    time: text().notNull(),
    stop: bool().notNull(),
    folders: bool().notNull(),
    keepLast: integer().notNull(),
    keepDaily: integer().notNull(),
    keepWeekly: integer().notNull(),
    keepMonthly: integer().notNull(),
    /** Runs planned up to this time are done or no longer wanted. */
    handledAt: ts().notNull().default(now),
    /** Why the run that is due could not start yet. */
    error: text(),
    /** That was notified, so it is sent once. */
    notified: bool().notNull().default(false),
    createdAt: ts().notNull().default(now),
  },
  (t) => [uniqueIndex("backup_schedules_scope_idx").on(t.serverId, t.project, t.service)],
);

/** Steps that run around the updates or backups of a project, see src/shared/scripts.ts. */
export const scripts = sqliteTable(
  "scripts",
  {
    id: uuid(),
    serverId: text()
      .notNull()
      .references(() => servers.id, { onDelete: "cascade" }),
    project: text().notNull(),
    /** Only set without Compose. */
    service: text().notNull(),
    name: text().notNull(),
    enabled: bool().notNull().default(true),
    /** JSON as it was written. */
    content: text().notNull(),
    lastRunAt: ts(),
    /** Why the last run failed, null when it worked. */
    lastError: text(),
    createdAt: ts().notNull().default(now),
  },
  (t) => [index("scripts_scope_idx").on(t.serverId, t.project)],
);

/** An update or backup with scripts that is not over yet. Kept here, so that a restart leaves nothing stopped. */
export const scriptRuns = sqliteTable("script_runs", {
  id: uuid(),
  serverId: text()
    .notNull()
    .references(() => servers.id, { onDelete: "cascade" }),
  project: text().notNull(),
  service: text().notNull(),
  /** Null for an update. */
  backupId: text(),
  /** main: the agent works on the update or backup. */
  phase: text().$type<"before" | "main" | "after">().notNull(),
  /** The scripts as they were at the start. */
  plan: text({ mode: "json" }).$type<ScriptPlan[]>().notNull(),
  /** Services that a script stopped and that have to run again. */
  stopped: text({ mode: "json" }).$type<ScriptService[]>().notNull().default([]),
  startedAt: ts().notNull().default(now),
});

export type ScriptPlan = { id: string; vars: ScriptVars } & Record<"before" | "after" | "failed", ScriptStep[]>;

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
  /** Newer version tags that the settings of its services allow, down to one that is old enough. */
  newer: text({ mode: "json" }).$type<NewerTag[]>().notNull().default([]),
  /** When the tag was seen to move to `digest`, or its build date at the first check. */
  digestSince: ts(),
  /** Last check that found the tag at `digest`. */
  digestSeenAt: ts(),
  /** Builds the tag pointed at before, newest first. */
  builds: text({ mode: "json" }).$type<PastBuild[]>().notNull().default([]),
  checkedAt: ts(),
  error: text(),
  failures: integer().notNull().default(0),
});

/** Result of looking up images together. */
export const checkRuns = sqliteTable(
  "check_runs",
  {
    id: integer().primaryKey({ autoIncrement: true }),
    reason: text().$type<CheckReason>().notNull(),
    startedAt: ts().notNull(),
    finishedAt: ts().notNull(),
    /** Images looked up, and those with a new build or version. */
    images: integer().notNull(),
    changed: integer().notNull(),
    failures: text({ mode: "json" }).$type<CheckFailure[]>().notNull().default([]),
  },
  (t) => [index("check_runs_finished_idx").on(t.finishedAt)],
);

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

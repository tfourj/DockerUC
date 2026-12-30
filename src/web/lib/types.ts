import type { BackupImage, BackupKind, BackupMode, BackupSource, BackupStatus } from "@shared/backups";
import type { BackupVersion } from "@shared/backups";
import type { Retention, VerifyResult } from "@shared/backups";
import type { CheckFailure, CheckReason } from "@shared/checks";
import type { ChannelType } from "@shared/channels";
import type { EventType, Severity } from "@shared/events";
import type { ImageStatus, Offer, TagPolicy, UpdateLevel } from "@shared/images";
import type { LogLevel } from "@shared/log-buffer";
import type { TimePreferences } from "@shared/time";

export type Agent = {
  id: string;
  serverId: string;
  mode: "binary" | "docker";
  version: string | null;
  os: string | null;
  arch: string | null;
  hostname: string | null;
  connected: boolean;
  lastSeenAt: string | null;
  enrolledAt: string;
  autoUpdate: boolean;
  updateStatus: string | null;
  latestVersion: string | null;
  lastUpdateError: string | null;
  updateAvailable: boolean;
  /** DockerUC version that has to be installed before this update. */
  needsServer: string | null;
  /** Container updates were allowed on the machine. */
  canUpdate: boolean;
  /** Backups were allowed on the machine. */
  canBackup: boolean;
  /** Folders that scripts may add to backups. Null when the agent is too old for that. */
  backupPaths: string[] | null;
  keyFingerprint: string;
};

export type ServerItem = {
  id: string;
  name: string;
  description: string | null;
  online: boolean;
  lastSeenAt: string | null;
  dockerVersion: string | null;
  /** Why the agent cannot read Docker, null when it can. */
  dockerError: string | null;
  reportedAt: string | null;
  excludedImages: string[];
  excludedContainers: string[];
  /** Newer builds are installed automatically, unless a service overrides it. */
  autoUpdate: boolean;
  /** Whether a project is backed up before an update, unless a service overrides it. */
  backupMode: BackupMode;
  backupFolders: boolean;
  createdAt: string;
  agent: Agent | null;
  counts: { projects: number; services: number; auto: number; updates: number; errors: number };
};

type InstallMethods = { command: string; compose: string };

export type Enrollment = InstallMethods & {
  expiresAt: string;
  uninstallCommand: string;
  /** The same with container updates allowed. */
  withUpdates: InstallMethods;
  withBackups: InstallMethods;
  withBoth: InstallMethods;
};

export type ImageOffer = Omit<Offer, "readyAt"> & { readyAt: string | null };

/** How a service is checked and updated. Null uses the setting of the server or of DockerUC. */
export type ServiceSettings = {
  autoUpdate: boolean | null;
  backupMode: BackupMode | null;
  policy: TagPolicy | null;
  minAgeMinutes: number | null;
  prereleases: boolean;
  ignored: boolean;
  showDigest: boolean | null;
};

export type InstallableBuild = { digest: string; latest: string | null; ready: boolean };

export type ImageItem = ServiceSettings & {
  id: string;
  serverId: string;
  serverName: string;
  project: string;
  service: string;
  /** Names to show. The two above are what Docker knows. */
  projectName: string;
  serviceName: string;
  container: string;
  replicas: number;
  state: string;
  image: string;
  imageKey: string | null;
  tag: string | null;
  digests: string[];
  version: string | null;
  sourceUrl: string | null;
  imageCreatedAt: string | null;
  status: ImageStatus;
  level: UpdateLevel | null;
  current: string | null;
  latest: string | null;
  target: string | null;
  /** Everything newer than what runs. The most important one is also in the fields above. */
  offers: ImageOffer[];
  /** When a waiting update is old enough. */
  readyAt: string | null;
  registryUrl: string | null;
  /** The build the tag points at now. */
  latestDigest: string | null;
  latestCreatedAt: string | null;
  checkedAt: string | null;
  checkError: string | null;
  /** The group whose settings it uses instead of its own. */
  group: { id: string; name: string } | null;
  /** The agent may replace containers. */
  canUpdate: boolean;
  /** Newer build of the same tag that can be installed. Not ready means it is not old enough yet. */
  build: InstallableBuild | null;
  /** That build, and the newest one if it still has to wait. */
  builds: InstallableBuild[];
  /** Tags of newer versions that can be installed. */
  versions: string[];
  /** For an agent: the DockerUC version that has to be installed first. */
  needsServer: string | null;
  /** Whether newer builds are installed automatically. */
  auto: boolean;
  /** The agent may start and stop containers. */
  canControl: boolean;
  canBackup: boolean;
  /** Its project is backed up before each update. */
  backupFirst: boolean;
  /** Set while its project is backed up or restored. */
  busy: "running" | "restoring" | null;
  updating: boolean;
  updateError: string | null;
  /** Why its automatic update has not started yet, null when none is due. */
  queued: string | null;
};

export type SettingsGroup = ServiceSettings & { id: string; name: string };

export type GroupsResponse = { groups: SettingsGroup[] };

export type CheckProgress = { running: boolean; total: number; done: number };

export type ImagesResponse = {
  images: ImageItem[];
  check: CheckProgress;
  /** When all images are checked again. */
  nextCheckAt: string | null;
};

export type Backup = {
  id: string;
  /** Null once the server was removed. */
  serverId: string | null;
  serverName: string;
  project: string;
  service: string;
  /** Names to show for the project and for the service its update is for. */
  name: string;
  updateName: string | null;
  kind: BackupKind;
  status: BackupStatus;
  chunks: number;
  /** None without a list of the files in it. */
  indexChunks: number;
  size: number;
  stop: boolean;
  sources: BackupSource[];
  skipped: string[];
  /** Patterns of what scripts left out. */
  exclude: string[];
  /** Paths of the compose files in it. */
  files: string[];
  images: BackupImage[];
  /** The versions in it, next to those that run now. */
  versions: BackupVersion[];
  update: { service: string; image: string; digest: string } | null;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  restoredAt: string | null;
  restoreError: string | null;
  verifiedAt: string | null;
  verifyResult: VerifyResult | null;
  verifyError: string | null;
  unpackedSize: number | null;
  verifying: { done: number; total: number } | null;
};

export type BackupStorage = {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  keep: number;
};

export type BackupsResponse = { backups: Backup[]; storage: BackupStorage | null };

/** Steps that run around the updates or backups of a project. */
export type ScriptItem = {
  id: string;
  serverId: string;
  serverName: string;
  project: string;
  service: string;
  projectName: string;
  name: string;
  enabled: boolean;
  content: string;
  lastRunAt: string | null;
  lastError: string | null;
};

export type ScheduleSettings = Retention & {
  enabled: boolean;
  /** Time of day as HH:MM, in the timezone of the server. */
  time: string;
  stop: boolean;
  folders: boolean;
};

export type BackupSchedule = ScheduleSettings & {
  id: string;
  serverId: string;
  serverName: string;
  project: string;
  service: string;
  name: string;
  nextRunAt: string | null;
  /** Why the backup that is due has not started yet. */
  waiting: string | null;
};

export type SchedulesResponse = { schedules: BackupSchedule[]; timezone: string };

export type Registry = {
  id: string;
  host: string;
  username: string | null;
  hasPassword: boolean;
  insecure: boolean;
};

export type Delivery = {
  id: number;
  channelId: string;
  channelName: string;
  channelType: ChannelType;
  status: "pending" | "success" | "failed";
  attempts: number;
  lastError: string | null;
  deliveredAt: string | null;
  nextAttemptAt: string | null;
};

export type EventItem = {
  id: number;
  type: EventType;
  severity: Severity;
  serverId: string | null;
  serverName?: string | null;
  title: string;
  message: string;
  data: Record<string, unknown> | null;
  createdAt: string;
  deliveries?: Delivery[];
};

export type Channel = {
  id: string;
  name: string;
  type: ChannelType;
  enabled: boolean;
  events: EventType[];
  serverIds: string[] | null;
  titleTemplate: string | null;
  bodyTemplate: string | null;
  config: Record<string, string | number>;
  secretsSet: Record<string, boolean>;
};

export type Overview = {
  servers: { id: string; name: string; online: boolean; hasAgent: boolean; dockerError: string | null }[];
  updates: ImageItem[];
  /** Services whose updates are not old enough yet, and when the first one is. */
  waiting: { count: number; readyAt: string | null };
  failed: ImageItem[];
  counts: { services: number; projects: number; eventsToday: number };
  history: { day: number; updates: number }[];
  recentEvents: EventItem[];
};

export type AppSettings = {
  agentUpdateCheckMinutes: number;
  imageCheckMinutes: number;
  tagPolicy: TagPolicy;
  minAgeMinutes: number;
  failedChecksBeforeAlert: number;
  groupUpdates: boolean;
  coolifyNames: boolean;
  showDigests: boolean;
  eventRetentionDays: number;
  /** Null uses the level from the environment. */
  logLevel: LogLevel | null;
  time: TimePreferences;
  templates: Record<string, { title: string; body: string }>;
};

export type LatestRelease = { version: string; url: string; checkedAt: number } | null;

export type SystemInfo = {
  version: string;
  /** Short commit for builds that are not a stable release. */
  commit: string | null;
  baseUrl: string;
  agentRepo: string;
  /** Log level from the environment. */
  defaultLogLevel: LogLevel;
  timezone: string;
  latestAgent: LatestRelease;
  latestAgentError: string | null;
  agentReleaseCheckedAt: number | null;
};

export type SecurityStatus = { twoFactorEnabled: boolean; loginChannelIds: string[] };

export type SignedInDevice = {
  id: string;
  name: string;
  userAgent: string | null;
  ip: string | null;
  signedInAt: string;
  lastActiveAt: string;
  current: boolean;
};

export type LoginTestResult = { results: { id: string; name: string; ok: boolean; error: string | null }[] };

export type CheckRun = {
  id: number;
  reason: CheckReason;
  startedAt: string;
  finishedAt: string;
  images: number;
  /** Images with a new build or version. */
  changed: number;
  failures: CheckFailure[];
};

export type ChecksResponse = {
  check: CheckProgress;
  nextCheckAt: string | null;
  images: { key: string; checkedAt: string | null; error: string | null; failures: number }[];
  /** Services whose image is not looked up. */
  unchecked: Pick<ImageItem, "id" | "serverName" | "projectName" | "serviceName" | "image" | "status">[];
  runs: CheckRun[];
};

import type { ChannelType } from "@shared/channels";
import type { EventType, Severity } from "@shared/events";
import type { ImageStatus, TagPolicy, UpdateLevel } from "@shared/images";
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
  /** Container updates were allowed on the machine. */
  canUpdate: boolean;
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
  createdAt: string;
  agent: Agent | null;
  counts: { projects: number; services: number; updates: number; errors: number };
};

type InstallMethods = { command: string; compose: string };

export type Enrollment = InstallMethods & {
  expiresAt: string;
  uninstallCommand: string;
  /** The same with container updates allowed. */
  withUpdates: InstallMethods;
};

export type ImageItem = {
  id: string;
  serverId: string;
  serverName: string;
  project: string;
  service: string;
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
  /** When a waiting update is old enough. */
  readyAt: string | null;
  registryUrl: string | null;
  latestDigest: string | null;
  latestCreatedAt: string | null;
  checkedAt: string | null;
  checkError: string | null;
  policy: TagPolicy | null;
  ignored: boolean;
  skippedTarget: string | null;
  prereleases: boolean;
  /** Null uses the setting. */
  minAgeDays: number | null;
  /** The agent may replace containers. */
  canUpdate: boolean;
  /** Newer build of the same tag that can be installed. Not ready means it is not old enough yet. */
  build: { digest: string; latest: string | null; ready: boolean } | null;
  /** Whether newer builds are installed automatically. */
  auto: boolean;
  /** Null uses the server's setting. */
  autoUpdate: boolean | null;
  updating: boolean;
  updateError: string | null;
};

export type CheckProgress = { running: boolean; total: number; done: number };

export type ImagesResponse = { images: ImageItem[]; check: CheckProgress };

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
  failed: ImageItem[];
  counts: { services: number; projects: number; eventsToday: number };
  history: { day: number; updates: number }[];
  recentEvents: EventItem[];
};

export type AppSettings = {
  agentUpdateCheckMinutes: number;
  imageCheckMinutes: number;
  tagPolicy: TagPolicy;
  minAgeDays: number;
  failedChecksBeforeAlert: number;
  groupUpdates: boolean;
  eventRetentionDays: number;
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

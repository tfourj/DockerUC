import type { BackupKind } from "./backups";

export type JobKind = "update" | "backup" | "restore" | "verify" | "check" | "script" | "agent";

/** Something that is being worked on right now. */
export type Job = {
  id: string;
  kind: JobKind;
  /** What it is about, for example a service or project. Empty for a check of images. */
  name: string;
  serverId: string | null;
  serverName: string | null;
  detail: string | null;
  /** Null when it is not known. */
  startedAt: number | null;
  progress: { done: number; total: number } | null;
  /** Which list of backups it is in. */
  backupKind?: BackupKind;
};

export type JobsResponse = {
  jobs: Job[];
  /** Automatic updates that wait for their turn. */
  queued: number;
  /** Time of the server, to tell how long jobs have been running. */
  now: number;
};

/** Whether a project is backed up before an update: not at all, while it runs, or with its containers stopped. */
export const BACKUP_MODES = ["off", "live", "stop"] as const;
export type BackupMode = (typeof BACKUP_MODES)[number];

export const BACKUP_MODE_LABELS: Record<BackupMode, string> = {
  off: "Off",
  live: "While running",
  stop: "Stop containers",
};

export type BackupStatus = "running" | "done" | "failed" | "restoring";

export type VerifyResult = "ok" | "damaged" | "unknown";

/** A volume, or a folder of the machine that is mounted into a container. */
export type BackupSource = { kind: "volume" | "folder"; name: string };

/** A compose file without its secrets, or the .env next to it. Null when the content is not shown. */
export type BackupFile = { path: string; content: string | null };

/** The build a service ran when its project was backed up. */
export type BackupImage = {
  service: string;
  image: string;
  /** Empty for images built on the server. */
  digest: string;
  /** Not saved by older versions of DockerUC, and null when the image does not state one. */
  version?: string | null;
};

/** The version of a service in a backup, next to the one it runs now. */
export type BackupVersion = {
  service: string;
  /** Name to show for the service. */
  name: string;
  then: string;
  /** Null when the service is gone. */
  now: string | null;
  /** What a restore does. It is refused when the service uses another image by now. */
  change: "same" | "changed" | "gone" | "refused";
};

/** Why a backup was made. Each kind has its own rules for how long it is kept. */
export const BACKUP_KINDS = ["daily", "update", "manual"] as const;
export type BackupKind = (typeof BACKUP_KINDS)[number];

/** How many daily backups of a project are kept. A backup stays when one of the rules wants it. */
export type Retention = { keepLast: number; keepDaily: number; keepWeekly: number; keepMonthly: number };

export const DEFAULT_RETENTION: Retention = { keepLast: 5, keepDaily: 30, keepWeekly: 8, keepMonthly: 5 };

/** Anything below the root of a saved file list. */
export type TreeEntry = {
  name: string;
  type: "folder" | "file" | "link" | "other";
  /** Of a folder, everything in it. */
  size: number;
  /** Files in a folder, at any depth. */
  files: number;
  modifiedAt: number | null;
};

export type BackupTree = {
  entries: TreeEntry[];
  /** Entries of this folder that were left out because there are too many. */
  hidden: number;
  /** The backup holds more files than its list. */
  incomplete: boolean;
};

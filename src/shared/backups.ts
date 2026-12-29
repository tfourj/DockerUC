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
export type BackupImage = { service: string; image: string; digest: string };

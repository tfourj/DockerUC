import { BACKUP_MODE_LABELS } from "@shared/backups";
import type { ImageStatus, UpdateLevel } from "@shared/images";
import { ageLabel, shortDigest, TAG_POLICY_LABELS } from "@shared/images";
import type { Tone } from "@/components/common";
import type { ImageItem, ServiceSettings } from "@/lib/types";

export const STATUS_LABELS: Record<ImageStatus, string> = {
  update: "Update",
  suggestion: "Suggestion",
  waiting: "Waiting",
  prerelease: "Pre-release",
  current: "Up to date",
  skipped: "Skipped",
  ignored: "Ignored",
  pinned: "Pinned",
  local: "Local build",
  unknown: "Not checked",
  error: "Check failed",
};

export const STATUS_TONES: Record<ImageStatus, Tone> = {
  update: "info",
  suggestion: "muted",
  waiting: "muted",
  prerelease: "muted",
  current: "success",
  skipped: "muted",
  ignored: "muted",
  pinned: "muted",
  local: "muted",
  unknown: "muted",
  error: "error",
};

export const LEVEL_LABELS: Record<UpdateLevel, string> = {
  major: "Major",
  minor: "Minor",
  patch: "Patch",
  rebuild: "New build",
};

/** Version offered by the registry. A new build without another version is named by its digest. */
export function latestLabel(offer: Pick<ImageItem, "current" | "latest" | "level" | "target">): string {
  if (offer.level !== "rebuild") return offer.latest ?? "-";
  return offer.latest && offer.latest !== offer.current ? offer.latest : shortDigest(offer.target);
}

/** The settings that differ from the defaults, as "Minimum age: 12 hours". */
export function describeSettings(settings: ServiceSettings): string[] {
  const { ignored, policy, minAgeMinutes, prereleases, autoUpdate, backupMode, showDigest } = settings;
  const changes = [
    ignored && "Updates ignored",
    policy && `Update suggestions: ${TAG_POLICY_LABELS[policy]}`,
    minAgeMinutes !== null && `Minimum age: ${ageLabel(minAgeMinutes)}`,
    prereleases && "Pre-releases included",
    autoUpdate !== null && `Auto-update: ${autoUpdate ? "On" : "Off"}`,
    showDigest !== null && `Show digest: ${showDigest ? "On" : "Off"}`,
    backupMode && `Back up first: ${BACKUP_MODE_LABELS[backupMode]}`,
  ];
  return changes.filter((change) => typeof change === "string");
}

/** What is not at its default for a service, including its group and what was skipped. */
export function changedSettings(image: ImageItem): string[] {
  const skipped = image.offers.filter((offer) => offer.status === "skipped");
  return [
    ...(image.group ? [`Group: ${image.group.name}`] : []),
    ...describeSettings(image),
    ...(skipped.length ? [`Skipped: ${skipped.map(latestLabel).join(", ")}`] : []),
  ];
}

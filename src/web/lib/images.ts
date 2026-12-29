import { BACKUP_MODE_LABELS } from "@shared/backups";
import type { ImageStatus, UpdateLevel } from "@shared/images";
import { ageLabel, shortDigest, TAG_POLICY_LABELS } from "@shared/images";
import type { Tone } from "@/components/common";
import type { ImageItem } from "@/lib/types";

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

/** The settings of an image that differ from the defaults, as "Minimum age: 12 hours". */
export function changedSettings(image: ImageItem): string[] {
  const skipped = image.offers.filter((offer) => offer.status === "skipped");
  const changes = [
    image.ignored && "Updates ignored",
    skipped.length > 0 && `Skipped: ${skipped.map(latestLabel).join(", ")}`,
    image.policy && `Update suggestions: ${TAG_POLICY_LABELS[image.policy]}`,
    image.minAgeMinutes !== null && `Minimum age: ${ageLabel(image.minAgeMinutes)}`,
    image.prereleases && "Pre-releases included",
    image.autoUpdate !== null && `Auto-update: ${image.autoUpdate ? "On" : "Off"}`,
    image.backupMode && `Back up first: ${BACKUP_MODE_LABELS[image.backupMode]}`,
  ];
  return changes.filter((change) => typeof change === "string");
}

import type { ImageStatus, UpdateLevel } from "@shared/images";
import { shortDigest } from "@shared/images";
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

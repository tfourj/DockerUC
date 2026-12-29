/** What started a check run. */
export const CHECK_REASONS = ["schedule", "retry", "manual", "image", "settings", "release"] as const;
export type CheckReason = (typeof CHECK_REASONS)[number];

export const CHECK_REASON_LABELS: Record<CheckReason, string> = {
  schedule: "Scheduled",
  retry: "Retry after a failure",
  manual: "Started by hand",
  image: "New or changed image",
  settings: "Changed settings",
  release: "Agent release",
};

export type CheckFailure = { key: string; error: string };

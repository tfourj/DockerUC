import type { Retention } from "../../shared/backups";
import { zonedParts } from "./clock";

const DAY = 86_400_000;

type Dated = { id: string; createdAt: Date };

/** Names the day, week and month a backup belongs to. Weeks start on Monday. */
function periodsOf(date: Date, timeZone: string | undefined) {
  const { year, month, day } = zonedParts(date, timeZone);
  const midnight = Date.UTC(year, month - 1, day);
  const sinceMonday = (new Date(midnight).getUTCDay() + 6) % 7;
  return { day: String(midnight), week: String(midnight - sinceMonday * DAY), month: `${year}-${month}` };
}

/**
 * The backups that at least one rule keeps, like `restic forget`. The rules for days, weeks and months keep the newest
 * backup of each period and only count periods that have one, so a pause does not remove old backups.
 */
export function keptBackups(backups: Dated[], retention: Retention, timeZone?: string): Set<string> {
  const newestFirst = [...backups].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const kept = new Set(newestFirst.slice(0, retention.keepLast).map(({ id }) => id));
  const limits = { day: retention.keepDaily, week: retention.keepWeekly, month: retention.keepMonthly };
  for (const period of ["day", "week", "month"] as const) {
    const seen = new Set<string>();
    for (const { id, createdAt } of newestFirst) {
      if (seen.size === limits[period]) break;
      const name = periodsOf(createdAt, timeZone)[period];
      if (!seen.has(name)) kept.add(id);
      seen.add(name);
    }
  }
  return kept;
}

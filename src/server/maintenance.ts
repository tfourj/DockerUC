import { and, eq, lt } from "drizzle-orm";
import { db } from "./db/client";
import { backups, checkRuns, commands, enrollmentTokens, events } from "./db/schema";
import { pruneImages } from "./images/checker";
import { getSettings } from "./settings";

const DAY = 86_400_000;

/** Drops old events, check runs, commands and tokens. Deliveries go with their events. */
export function pruneHistory(now = Date.now()) {
  const { eventRetentionDays } = getSettings();
  db.delete(events).where(lt(events.createdAt, new Date(now - eventRetentionDays * DAY))).run();
  db.delete(checkRuns).where(lt(checkRuns.finishedAt, new Date(now - eventRetentionDays * DAY))).run();
  db.delete(commands).where(lt(commands.expiresAt, new Date(now - DAY))).run();
  db.delete(enrollmentTokens).where(lt(enrollmentTokens.expiresAt, new Date(now - DAY))).run();
  const old = lt(backups.createdAt, new Date(now - eventRetentionDays * DAY));
  // What they left in the storage is removed first.
  db.delete(backups).where(and(eq(backups.status, "failed"), eq(backups.chunks, 0), old)).run();
  pruneImages();
}

export function startMaintenance() {
  pruneHistory();
  setInterval(() => pruneHistory(), 6 * 3600_000);
}

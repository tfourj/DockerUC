import { eq } from "drizzle-orm";
import { db } from "../db/client";
import { backupSchedules, servers } from "../db/schema";
import { createLogger } from "../logger";
import { serverTimeZone } from "../settings";
import { dailyTimes } from "./clock";
import { notifyFailure, scopeLabel, startBackup } from "./jobs";

const log = createLogger("backups");

const TICK_MS = 60_000;
/** A backup that is due keeps waiting for its server. After this long, that is reported once. */
const REPORT_AFTER_MS = 6 * 3600_000;

export type ScheduleRow = typeof backupSchedules.$inferSelect;

/** When a backup was due that has not started yet, or null. */
export function dueSince({ enabled, time, handledAt }: ScheduleRow, now = Date.now()): number | null {
  const { last } = dailyTimes(time, serverTimeZone(), now);
  return enabled && last > handledAt.getTime() ? last : null;
}

export function nextRun({ enabled, time }: ScheduleRow, now = Date.now()): Date | null {
  return enabled ? new Date(dailyTimes(time, serverTimeZone(), now).next) : null;
}

const update = (id: string, set: Partial<ScheduleRow>) =>
  db.update(backupSchedules).set(set).where(eq(backupSchedules.id, id)).run();

/** Starts the backup of a schedule. Returns why that is not possible, or null once the agent was asked. */
export function runSchedule(schedule: ScheduleRow, now = Date.now()): string | null {
  const { id, stop, folders } = schedule;
  const error = startBackup(schedule, { stop, folders, scheduled: true });
  if (!error) update(id, { handledAt: new Date(now), error: null, notified: false });
  return error;
}

/** Starts what is due. Each server makes one backup at a time, so the others wait for the next round. */
export function runSchedules(now = Date.now()) {
  const due = db
    .select()
    .from(backupSchedules)
    .all()
    .flatMap((schedule) => {
      const since = dueSince(schedule, now);
      return since === null ? [] : [{ schedule, since }];
    })
    .sort((a, b) => a.since - b.since);
  for (const { schedule, since } of due) {
    const error = runSchedule(schedule, now);
    if (!error) continue;
    const late = now - since >= REPORT_AFTER_MS;
    if (error !== schedule.error) update(schedule.id, { error });
    if (!late || schedule.notified) continue;
    update(schedule.id, { notified: true });
    const { serverId } = schedule;
    const { name } = db.select().from(servers).where(eq(servers.id, serverId)).get()!;
    log.warn("daily backup could not start", { server: name, project: scopeLabel(schedule), error });
    notifyFailure({ ...schedule, serverName: name }, "back up", error);
  }
}

export function startSchedules() {
  runSchedules();
  setInterval(() => {
    try {
      runSchedules();
    } catch (error) {
      log.error("could not run the daily backups", { error });
    }
  }, TICK_MS);
}

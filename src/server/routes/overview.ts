import { and, count, desc, eq, gte } from "drizzle-orm";
import { Hono } from "hono";
import { db } from "../db/client";
import { agents, events, servers } from "../db/schema";
import { listImages } from "../images/view";
import { compareNames } from "../../shared/sort";

export const overviewRoutes = new Hono();

const DAY = 86_400_000;

/** Images updated per day for the last `days` days, oldest first, as UTC day starts. */
export function updatesPerDay(days: number, now = Date.now()) {
  const start = Math.floor(now / DAY) * DAY - (days - 1) * DAY;
  const rows = db
    .select({ createdAt: events.createdAt, data: events.data })
    .from(events)
    .where(and(eq(events.type, "image_updated"), gte(events.createdAt, new Date(start))))
    .all();
  const buckets = Array.from({ length: days }, (_, i) => ({ day: start + i * DAY, updates: 0 }));
  for (const row of rows) {
    const bucket = buckets[Math.floor((row.createdAt.getTime() - start) / DAY)];
    // The same update on several servers is one event.
    if (bucket) bucket.updates += Number(row.data?.count) || 1;
  }
  return buckets;
}

overviewRoutes.get("/", (c) => {
  const images = listImages();
  const waiting = images.filter((i) => i.status === "waiting");
  const readyTimes = waiting.flatMap(({ readyAt }) => (readyAt ? [readyAt.getTime()] : []));
  const rows = db.select().from(servers).all().sort((a, b) => compareNames(a.name, b.name));
  const paired = new Set(db.select({ id: agents.serverId }).from(agents).all().map((agent) => agent.id));
  const since = new Date(Date.now() - DAY);
  const eventsToday = db.select({ n: count() }).from(events).where(gte(events.createdAt, since)).get()?.n ?? 0;
  return c.json({
    servers: rows.map(({ id, name, online, dockerError }) => {
      return { id, name, online, dockerError, hasAgent: paired.has(id) };
    }),
    updates: images.filter((i) => i.status === "update"),
    /** Services whose updates are not old enough yet, and when the first one is. */
    waiting: { count: waiting.length, readyAt: readyTimes.length ? new Date(Math.min(...readyTimes)) : null },
    failed: images.filter((i) => i.status === "error"),
    counts: {
      services: images.length,
      projects: new Set(images.filter((i) => i.project).map((i) => `${i.serverId}/${i.project}`)).size,
      eventsToday,
    },
    history: updatesPerDay(30),
    recentEvents: db.select().from(events).orderBy(desc(events.createdAt), desc(events.id)).limit(8).all(),
  });
});

import { Hono } from "hono";
import { LOG_LEVELS, logBuffer, type LogLevel } from "../log-buffer";

const isLevel = (value: string | undefined): value is LogLevel => Boolean(value && value in LOG_LEVELS);
const positive = (value: string | undefined) => Math.max(0, Math.floor(Number(value)) || 0);

/**
 * A page of the recent server log lines, newest first, filtered by level, scope and text. Lines after `until` are
 * left out, so that pages stay the same while new lines arrive. Without `page`, all matching lines are returned.
 */
export const logRoutes = new Hono().get("/", (c) => {
  const level = c.req.query("level");
  const matches = logBuffer
    .query({
      until: positive(c.req.query("until")) || undefined,
      minLevel: isLevel(level) ? level : undefined,
      scope: c.req.query("scope") || undefined,
      q: c.req.query("q")?.slice(0, 200) || undefined,
      limit: Infinity,
    })
    .reverse();
  const asked = positive(c.req.query("page"));
  const pageSize = asked ? Math.min(100, positive(c.req.query("pageSize")) || 50) : Math.max(1, matches.length);
  const pages = Math.max(1, Math.ceil(matches.length / pageSize));
  const page = Math.min(asked || 1, pages);
  return c.json({
    entries: matches.slice((page - 1) * pageSize, page * pageSize),
    total: matches.length,
    page,
    pages,
    lastId: logBuffer.lastId,
    scopes: logBuffer.scopes(),
  });
});

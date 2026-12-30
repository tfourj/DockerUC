import type { MiddlewareHandler } from "hono";
import { createLogger } from "../logger";

const log = createLogger("http");

/** Logs requests that failed on the server's side. The query is left out. */
export const logFailures: MiddlewareHandler = async (c, next) => {
  await next();
  const { status } = c.res;
  if (status < 500) return;
  const request = { method: c.req.method, path: c.req.path, status };
  if (c.error) return log.error("request failed", { ...request, error: c.error });
  const body = (await c.res.clone().json().catch(() => null)) as { error?: string } | null;
  log.warn("request failed", { ...request, error: body?.error });
};

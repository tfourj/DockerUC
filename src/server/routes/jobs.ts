import { Hono } from "hono";
import { queuedUpdates } from "../images/updates";
import { runningJobs } from "../running-jobs";
import type { JobsResponse } from "../../shared/jobs";

/** What is running now, for the indicator on every page. */
export const jobRoutes = new Hono().get("/", (c) => {
  return c.json({ jobs: runningJobs(), queued: queuedUpdates().size, now: Date.now() } satisfies JobsResponse);
});

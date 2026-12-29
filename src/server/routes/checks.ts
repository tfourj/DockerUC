import { desc } from "drizzle-orm";
import { Hono } from "hono";
import { db } from "../db/client";
import { checkRuns } from "../db/schema";
import { checkedImages, checkProgress, nextImageCheck } from "../images/checker";
import { listImages } from "../images/view";

/** Results of image checks. */
export const checkRoutes = new Hono();

const RUNS_SHOWN = 30;
/** Services whose image is not looked up. */
const UNCHECKED = ["ignored", "pinned", "local"] as const;

checkRoutes.get("/", (c) => {
  const images = checkedImages().map(({ key, checkedAt, error, failures }) => ({ key, checkedAt, error, failures }));
  const unchecked = listImages()
    .filter(({ status }) => UNCHECKED.some((value) => value === status))
    .map(({ id, serverName, projectName, serviceName, image, status }) => {
      return { id, serverName, projectName, serviceName, image, status };
    });
  const runs = db.select().from(checkRuns).orderBy(desc(checkRuns.finishedAt)).limit(RUNS_SHOWN).all();
  return c.json({ check: checkProgress(), nextCheckAt: nextImageCheck(), images, unchecked, runs });
});

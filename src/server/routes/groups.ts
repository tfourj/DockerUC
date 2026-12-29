import { eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { db } from "../db/client";
import { settingsGroups } from "../db/schema";
import { changeSettings } from "../images/checker";
import { serviceSettingsSchema } from "../images/service-settings";
import { saveServiceUpdate } from "../images/updates";
import { serviceRows } from "../images/view";
import { compareNames } from "../../shared/sort";
import { parseBody } from "./util";

/** Groups of services that share their settings. */
export const groupRoutes = new Hono();

const groupInput = serviceSettingsSchema.partial().extend({
  name: z.string().trim().min(1).max(60),
  /** Ids of all services in it. */
  services: z.array(z.string().max(64)).max(5000),
});

export const findGroup = (id: string) => db.select().from(settingsGroups).where(eq(settingsGroups.id, id)).get();

const nameTaken = (name: string, exceptId?: string) => {
  const same = sql`lower(${settingsGroups.name}) = lower(${name})`;
  const row = db.select().from(settingsGroups).where(same).get();
  return !!row && row.id !== exceptId;
};

/** Services that are gone for now keep their group. */
function saveMembers(groupId: string, services: string[]) {
  const members = new Set(services);
  for (const { container, group } of serviceRows()) {
    const inside = group?.id === groupId;
    if (members.has(container.id) !== inside) saveServiceUpdate(container, { groupId: inside ? null : groupId });
  }
}

groupRoutes.get("/", (c) => {
  const groups = db.select().from(settingsGroups).all();
  return c.json({ groups: groups.sort((a, b) => compareNames(a.name, b.name)) });
});

groupRoutes.post("/", async (c) => {
  const body = await parseBody(c, groupInput);
  if (body instanceof Response) return body;
  const { services, ...values } = body;
  if (nameTaken(values.name)) return c.json({ error: "a group with this name exists already" }, 409);
  const group = changeSettings(() =>
    db.transaction((tx) => {
      const created = tx.insert(settingsGroups).values(values).returning().get();
      saveMembers(created.id, services);
      return created;
    }),
  );
  return c.json({ group });
});

groupRoutes.put("/:id", async (c) => {
  const id = c.req.param("id");
  const body = await parseBody(c, groupInput);
  if (body instanceof Response) return body;
  if (!findGroup(id)) return c.json({ error: "not found" }, 404);
  const { services, ...values } = body;
  if (nameTaken(values.name, id)) return c.json({ error: "a group with this name exists already" }, 409);
  changeSettings(() =>
    db.transaction((tx) => {
      tx.update(settingsGroups).set(values).where(eq(settingsGroups.id, id)).run();
      saveMembers(id, services);
    }),
  );
  return c.json({ group: findGroup(id) });
});

/** Its services go back to their own settings. */
groupRoutes.delete("/:id", (c) => {
  const id = c.req.param("id");
  if (!findGroup(id)) return c.json({ error: "not found" }, 404);
  changeSettings(() => db.delete(settingsGroups).where(eq(settingsGroups.id, id)).run());
  return c.json({ ok: true });
});

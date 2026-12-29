import { and, desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { scopeName } from "../backups/jobs";
import { db } from "../db/client";
import { agents, backups, containers, scripts, servers } from "../db/schema";
import { cleanScript, parseScript, type PromptContext } from "../../shared/scripts";
import { compareNames } from "../../shared/sort";
import { parseBody } from "./util";

export const scriptRoutes = new Hono();

const input = z.object({
  name: z.string().trim().min(1).max(60),
  enabled: z.boolean(),
  serverId: z.string().max(64),
  project: z.string().max(255),
  service: z.string().max(255),
  content: z.string().max(50_000),
});

const findServer = (id: string) => db.select().from(servers).where(eq(servers.id, id)).get();
const findScript = (id: string) => db.select().from(scripts).where(eq(scripts.id, id)).get();

/** What to save, or why not. */
function valuesOf({ content, project, service, ...rest }: z.infer<typeof input>) {
  if (!findServer(rest.serverId)) return { error: "this server does not exist any more" };
  if (!project && !service) return { error: "Choose a project" };
  const { error } = parseScript(content);
  if (error) return { error };
  return { values: { ...rest, project, service: project ? "" : service, content: cleanScript(content) } };
}

scriptRoutes.get("/", (c) => {
  const names = new Map(db.select().from(servers).all().map(({ id, name }) => [id, name]));
  const list = db
    .select()
    .from(scripts)
    .all()
    .map((row) => ({ ...row, serverName: names.get(row.serverId)!, projectName: scopeName(row) }));
  list.sort((a, b) => {
    const [first, second] = [a, b].map((row) => [row.serverName, row.projectName, row.name]) as [string[], string[]];
    return first.reduce((order, text, index) => order || compareNames(text, second[index]!), 0);
  });
  return c.json({ scripts: list });
});

/** What a language model has to know about a project to write a script for it. Environment values are left out. */
scriptRoutes.get("/context", (c) => {
  const { serverId = "", project = "", service = "" } = c.req.query();
  const server = findServer(serverId);
  if (!server) return c.json({ error: "not found" }, 404);
  const agent = db.select().from(agents).where(eq(agents.serverId, serverId)).get();
  const rows = db.select().from(containers).where(eq(containers.serverId, serverId)).all();
  const saved = and(eq(backups.serverId, serverId), eq(backups.project, project), eq(backups.status, "done"));
  const last = db
    .select()
    .from(backups)
    .where(project ? saved : and(saved, eq(backups.service, service)))
    .orderBy(desc(backups.createdAt))
    .limit(1)
    .get();
  const context: PromptContext = {
    server: server.name,
    scope: { project, service: project ? "" : service },
    services: rows
      .map(({ project, service, image, state }) => ({ project, service, image, state }))
      .sort((a, b) => compareNames(a.project, b.project) || compareNames(a.service, b.service)),
    sources: [...(last?.sources.map(({ kind, name }) => `${kind} ${name}`) ?? []), ...(last?.skipped ?? [])],
    files: last?.files ?? [],
    allowed: agent?.backupPaths ?? null,
    agentMode: agent?.mode ?? null,
    canControl: agent?.canControl ?? false,
  };
  return c.json(context);
});

scriptRoutes.post("/", async (c) => {
  const body = await parseBody(c, input);
  if (body instanceof Response) return body;
  const { values, error } = valuesOf(body);
  if (!values) return c.json({ error }, 400);
  return c.json({ script: db.insert(scripts).values(values).returning().get() });
});

scriptRoutes.put("/:id", async (c) => {
  const body = await parseBody(c, input);
  if (body instanceof Response) return body;
  const script = findScript(c.req.param("id"));
  if (!script) return c.json({ error: "not found" }, 404);
  const { values, error } = valuesOf(body);
  if (!values) return c.json({ error }, 400);
  const changed = values.content !== script.content;
  db.update(scripts)
    .set({ ...values, ...(changed ? { lastError: null } : {}) })
    .where(eq(scripts.id, script.id))
    .run();
  return c.json({ ok: true });
});

scriptRoutes.delete("/:id", (c) => {
  db.delete(scripts).where(eq(scripts.id, c.req.param("id"))).run();
  return c.json({ ok: true });
});

import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createEnrollmentToken } from "../src/server/agents/enroll";
import { checkBackups, startBackup } from "../src/server/backups/jobs";
import { generateSigningKey } from "../src/server/crypto/signing";
import { db } from "../src/server/db/client";
import { backups, commands, events, images, scriptRuns, scripts, servers, settings } from "../src/server/db/schema";
import { saveInventory } from "../src/server/images/inventory";
import { checkUpdateScripts, startUpdate } from "../src/server/images/updates";
import { listImages, serviceRows } from "../src/server/images/view";
import { scriptRoutes } from "../src/server/routes/scripts";
import { describeScript, parseScript, resolveTarget, SCRIPT_REFERENCE } from "../src/shared/scripts";
import { scriptPrompt, scriptWarnings } from "../src/shared/scripts";
import type { PromptContext } from "../src/shared/scripts";
import { FakeAgent, info } from "./fake-agent";

const digest = (char: string) => `sha256:${char.repeat(64)}`;
const [OLD, NEW] = [digest("a"), digest("b")];
const SERVICES = ["app", "db", "worker"];

const STORAGE = { endpoint: "http://localhost:1", region: "", bucket: "b", accessKeyId: "id", keep: 2 };

let serverId: string;
let agent: FakeAgent;

const services = () => [
  ...SERVICES.map((service) => ({ project: "web", service })),
  { project: "", service: "proxy" },
  { project: "mail", service: "app" },
];

const report = (stopped: string[] = []) =>
  saveInventory(serverId, {
    dockerVersion: "29",
    error: "",
    items: services().map(({ project, service }) => ({
      project,
      service,
      container: `${project}-${service}-1`,
      replicas: 1,
      state: stopped.includes(service) ? "exited" : "running",
      image: `${service}:1`,
      imageId: OLD,
      digests: [OLD],
      labels: {},
      env: {},
      createdAt: "2026-01-01T00:00:00Z",
    })),
  });

const row = (service: string) => {
  return serviceRows(serverId).find(({ container }) => container.project === "web" && container.service === service)!;
};
const view = (service: string) => listImages(serverId).find((i) => i.project === "web" && i.service === service)!;
const eventsOf = (type: string) => db.select().from(events).where(eq(events.type, type)).all();
const runs = () => db.select().from(scriptRuns).all();

function connect(permissions: object = {}) {
  const key = generateSigningKey();
  const token = createEnrollmentToken(serverId).token.split(".")[0];
  new FakeAgent(key, crypto.randomUUID()).hello().send({ type: "enroll", token, info });
  const allowed = { canUpdate: true, canControl: true, canBackup: true, backupPaths: ["/srv"] };
  agent = new FakeAgent(key).hello().send({ type: "status", info: { ...info, ...allowed, ...permissions } });
  agent.receive();
}

const add = (content: object, project = "web", service = "") =>
  db.insert(scripts).values({ serverId, project, service, name: "test", content: JSON.stringify(content) }).run();

const settle = () => Bun.sleep(5);

/** Checks the command the agent has to get next, and answers it. */
async function step(expected: string, answer: { error?: string; result?: object } = {}) {
  for (let i = 0; i < 100 && !agent.frames.length; i++) await Bun.sleep(5);
  const { id, command, payload } = agent.receive();
  const { project, service, action } = payload;
  expect([command, action, project, service].filter(Boolean).join(" ")).toBe(expected);
  agent.send({ type: "ack", id, ok: !answer.error, ...answer });
  await settle();
  return payload as Record<string, string>;
}

beforeEach(() => {
  for (const table of [backups, events, images, servers]) db.delete(table).run();
  serverId = db.insert(servers).values({ name: "nas" }).returning().get().id;
  connect();
  report();
  db.update(images).set({ checkedAt: new Date(), digestSince: new Date(0), digest: NEW }).run();
  db.insert(settings).values({ key: "backup_storage", value: JSON.stringify(STORAGE) }).onConflictDoNothing().run();
});
afterAll(() => {
  db.delete(settings).where(eq(settings.key, "backup_storage")).run();
  for (const table of [backups, events, images, servers]) db.delete(table).run();
});

describe("updates", () => {
  test("steps run around an update, and what was stopped starts again", async () => {
    add({
      on: "update",
      services: ["db"],
      before: [{ stop: "worker" }],
      after: [{ restart: "app" }, { notify: "{service} on {server} has a new build" }],
      failed: [{ notify: "failed" }],
    });
    expect(startUpdate(row("db"))).toBeNull();
    expect(view("db").updating).toBe(true);
    expect(startUpdate(row("app"))).toContain("running");
    await step("control-container stop web worker");
    await step("update-container web db");
    expect(startUpdate(row("app"))).toBe("a script is running on this server");
    await step("control-container restart web app");
    await step("control-container start web worker");
    expect(agent.frames).toHaveLength(0);
    expect(runs()).toHaveLength(0);
    expect(eventsOf("script_message").map((event) => event.message)).toEqual(["db on nas has a new build"]);
    expect(db.select().from(scripts).get()).toMatchObject({ lastError: null, lastRunAt: expect.any(Date) });
  });

  test("@others leaves out the updated service, and stopped services stay stopped", async () => {
    report(["worker"]);
    add({ on: "update", before: [{ stop: "@others" }] });
    startUpdate(row("db"));
    await step("control-container stop web app");
    await step("control-container stop web worker");
    await step("update-container web db");
    await step("control-container start web app");
    expect(agent.frames).toHaveLength(0);
  });

  test("a failed step before prevents the update", async () => {
    add({ on: "update", before: [{ stop: "worker" }, { stop: "app" }], after: [{ restart: "@all" }] });
    startUpdate(row("db"));
    await step("control-container stop web worker");
    await step("control-container stop web app", { error: "no such container" });
    await step("control-container start web worker");
    await step("control-container start web app");
    expect(agent.frames).toHaveLength(0);
    expect(view("db").updating).toBe(false);
    expect(db.select().from(scripts).get()!.lastError).toBe("could not stop web/app: no such container");
    expect(eventsOf("container_update_failed")[0]!.message).toContain("could not stop web/app");
  });

  test("a failed update runs the steps for that", async () => {
    add({ on: "update", after: [{ restart: "app" }], failed: [{ notify: "{service}: {error}" }] });
    startUpdate(row("db"));
    await step("update-container web db", { error: "no space left" });
    expect(agent.frames).toHaveLength(0);
    expect(eventsOf("script_message")[0]!.message).toBe("db: no space left");
  });

  test("a failed step after an update is reported", async () => {
    add({ on: "update", after: [{ restart: "gone" }] });
    startUpdate(row("db"));
    await step("update-container web db");
    expect(eventsOf("script_failed")[0]!.message).toBe("test on nas: could not restart gone: it does not exist");
  });

  test("other projects, services and disabled scripts do not matter", async () => {
    const steps = { before: [{ stop: "worker" }] };
    add({ on: "update", services: ["app"], ...steps });
    add({ on: "update", ...steps }, "mail");
    add({ on: "update", ...steps }, "", "proxy");
    add({ on: "backup", ...steps });
    add({ on: "update", ...steps });
    const last = eq(scripts.content, JSON.stringify({ on: "update", ...steps }));
    db.update(scripts).set({ enabled: false }).where(last).run();
    startUpdate(row("db"));
    await step("update-container web db");
    expect(agent.frames).toHaveLength(0);
  });

  test("a restart of DockerUC leaves nothing stopped", async () => {
    const run = { serverId, project: "web", service: "db", plan: [], stopped: [{ project: "web", service: "worker" }] };
    db.insert(scriptRuns).values({ ...run, phase: "before" }).run();
    checkUpdateScripts();
    await step("control-container start web worker");
    expect(runs()).toHaveLength(0);
    expect(eventsOf("container_update_failed")[0]!.message).toContain("DockerUC was restarted");

    // An agent that is away does it once it is back.
    agent.end();
    db.insert(scriptRuns).values({ ...run, phase: "after" }).run();
    checkUpdateScripts();
    await settle();
    const waiting = db.select().from(commands).where(eq(commands.status, "pending")).all();
    expect(waiting.map(({ payload }) => payload)).toContainEqual(expect.objectContaining({ action: "start" }));
    expect(runs()).toHaveLength(0);
  });
});

describe("backups", () => {
  const scope = () => ({ serverId, project: "web", service: "" });
  const done = { sources: [{ kind: "volume", name: "web_data" }], skipped: [], chunks: 0, size: 0 };
  const manual = { stop: false, folders: false };

  test("scripts add and leave out files", async () => {
    add({ on: "backup", include: ["/srv/certs"], exclude: ["*.log"], before: [{ stop: "app" }] });
    add({ on: "backup", kinds: ["daily"], include: ["/srv/more"], exclude: ["cache"] });
    expect(startBackup(scope(), manual)).toBeNull();
    await step("control-container stop web app");
    const payload = await step("backup-project web", { result: done });
    expect([payload.include, payload.exclude]).toEqual(['["/srv/certs"]', '["*.log"]']);
    await step("control-container start web app");
    expect(db.select().from(backups).get()).toMatchObject({ status: "done", exclude: ["*.log"] });
    expect(db.select().from(scripts).all().map(({ lastRunAt }) => !!lastRunAt)).toEqual([true, false]);
  });

  test("a script that only selects files needs no steps", async () => {
    add({ on: "backup", exclude: ["*.log"] });
    expect(startBackup(scope(), manual)).toBeNull();
    expect(runs()).toHaveLength(0);
    await step("backup-project web", { result: done });
    expect(db.select().from(scripts).get()!.lastRunAt).not.toBeNull();
  });

  test("folders have to be allowed on the machine", () => {
    add({ on: "backup", include: ["/srv2/certs"] });
    expect(startBackup(scope(), manual)).toBe("a script adds /srv2/certs, which was not allowed on this server");
    connect({ backupPaths: undefined });
    expect(startBackup(scope(), manual)).toContain("needs a newer agent");
  });

  test("an update waits for the scripts of its backup", async () => {
    db.update(servers).set({ backupMode: "live" }).run();
    add({ on: "backup", kinds: ["update"], after: [{ restart: "worker" }] });
    add({ on: "update", before: [{ stop: "app" }] });
    startUpdate(row("db"));
    await step("backup-project web", { result: done });
    await step("control-container restart web worker");
    await step("control-container stop web app");
    await step("update-container web db");
    await step("control-container start web app");
    expect(agent.frames).toHaveLength(0);
  });

  test("a backup that is still being prepared is not given up on", async () => {
    add({ on: "backup", before: [{ stop: "app" }] });
    startBackup(scope(), manual);
    checkBackups(Date.now() + 3 * 3600_000);
    expect(db.select().from(backups).get()!.status).toBe("running");
    await step("control-container stop web app", { error: "timeout" });
    expect(db.select().from(backups).get()).toMatchObject({
      status: "failed",
      error: expect.stringContaining("timeout"),
    });
  });
});

describe("format", () => {
  test("the examples of the reference are valid", () => {
    const examples = SCRIPT_REFERENCE.match(/^\{\n[\s\S]*?^\}/gm)!;
    expect(examples).toHaveLength(2);
    for (const example of examples) expect(parseScript(example).error).toBeUndefined();
    expect(describeScript(parseScript(examples[0]!).script!)).toEqual([
      "Before an update of db: stop worker",
      "After an update of db: wait 10 seconds, restart all other services",
      "When an update of db fails: send “{service} on {server} was not updated: {error}”",
      "What it stops before is started again at the end",
    ]);
  });

  test("mistakes are explained", () => {
    const errorOf = (script: object) => parseScript(JSON.stringify(script)).error;
    expect(parseScript("nope").error).toContain("not valid JSON");
    expect(parseScript('Here it is:\n```json\n{"on":"update"}\n```').error).toBeUndefined();
    expect(errorOf({ on: "update", after: [{ run: "rm -rf /" }] })).toContain("after.0: Each step is one of");
    expect(errorOf({ on: "update", after: [{ stop: "a", start: "b" }] })).toContain("after.0");
    const notify = { on: "update", after: [{ notify: "{secret}" }] };
    expect(errorOf(notify)).toBe("after.0.notify: {secret} is not a variable");
    expect(errorOf({ on: "update", after: [{ wait: 9999 }] })).toContain("after.0.wait: ");
    expect(errorOf({ on: "update", include: ["/srv"] })).toContain("include");
    expect(errorOf({ on: "backup", include: ["srv"] })).toContain("full path");
    expect(errorOf({ on: "backup", include: ["/srv/../etc"] })).toContain("full path");
  });

  test("names that do not exist and missing permissions are pointed out", () => {
    const context: PromptContext = {
      server: "nas",
      scope: { project: "web", service: "" },
      services: services().map((service) => ({ ...service, image: "a", state: "running" })),
      sources: [],
      files: [],
      allowed: ["/srv/a"],
      agentMode: "binary",
      canControl: true,
    };
    const warnings = (script: object, change: Partial<PromptContext> = {}) =>
      scriptWarnings(parseScript(JSON.stringify(script)).script!, { ...context, ...change });
    const update = { on: "update", services: ["db"], after: [{ restart: "app" }, { stop: "mail/@all" }] };
    expect(warnings(update)).toEqual([]);
    expect(warnings(update, { canControl: false })).toHaveLength(1);
    expect(warnings({ on: "update", services: ["dbx"], after: [{ stop: "gone" }] })).toHaveLength(2);
    const backup = { on: "backup", include: ["/srv/a/b", "/opt/c"] };
    expect(warnings(backup)).toEqual(["Run on the server first: dockeruc-agent allow-backup-paths /srv/a /opt/c"]);
    expect(warnings(backup, { agentMode: "docker" })[0]).toContain('DOCKERUC_BACKUP_PATHS: "/srv/a,/opt/c"');
    expect(warnings(backup, { allowed: null })[0]).toContain("newer agent");
  });

  test("targets", () => {
    const find = (target: string, scope = { project: "web", service: "" }) =>
      resolveTarget(target, services(), scope, "db").map(({ project, service }) => `${project}/${service}`);
    expect(find("app")).toEqual(["web/app"]);
    expect(find("@all")).toEqual(["web/app", "web/db", "web/worker"]);
    expect(find("@others")).toEqual(["web/app", "web/worker"]);
    expect(find("@self")).toEqual(["web/db"]);
    expect(find("mail/@all")).toEqual(["mail/app"]);
    expect(find("/proxy")).toEqual(["/proxy"]);
    expect(find("@all", { project: "", service: "proxy" })).toEqual(["/proxy"]);
  });
});

describe("api", () => {
  const send = (body: object, path = "/", method = "POST") => {
    const headers = { "Content-Type": "application/json" };
    return scriptRoutes.request(path, { method, headers, body: JSON.stringify(body) });
  };

  test("scripts are checked before they are saved", async () => {
    const values = { name: "a", enabled: true, serverId, project: "web", service: "" };
    expect((await send({ ...values, content: '{"on":"never"}' })).status).toBe(400);
    const saved = await send({ ...values, content: '```json\n{"on":"update"}\n```' });
    const { script } = (await saved.json()) as { script: { id: string; content: string } };
    expect(script.content).toBe('{"on":"update"}');
    expect((await send({ ...values, content: '{"on":"backup"}' }, `/${script.id}`, "PUT")).status).toBe(200);
    const { scripts: list } = (await (await scriptRoutes.request("/")).json()) as { scripts: object[] };
    expect(list).toMatchObject([{ content: '{"on":"backup"}', serverName: "nas", projectName: "web" }]);
    await scriptRoutes.request(`/${script.id}`, { method: "DELETE" });
    expect(db.select().from(scripts).all()).toHaveLength(0);
  });

  test("the prompt names everything a script can use", async () => {
    const response = await scriptRoutes.request(`/context?serverId=${serverId}&project=web`);
    const prompt = scriptPrompt((await response.json()) as PromptContext, "Restart the app");
    const parts = ["Restart the app", "- db (image db:1, running)", "- mail/app", "- /proxy", "- /srv", "{error}"];
    for (const text of parts) {
      expect(prompt).toContain(text);
    }
  });
});

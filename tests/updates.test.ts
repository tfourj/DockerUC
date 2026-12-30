import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { createEnrollmentToken } from "../src/server/agents/enroll";
import { generateSigningKey } from "../src/server/crypto/signing";
import { db } from "../src/server/db/client";
import { commands, events, images, scriptRuns, servers } from "../src/server/db/schema";
import { saveInventory } from "../src/server/images/inventory";
import { notifyUpdates } from "../src/server/images/notify";
import { mayAutoUpdate, queuedUpdates, runAutoUpdates } from "../src/server/images/updates";
import { saveServiceUpdate, startUpdate } from "../src/server/images/updates";
import { listImages, serviceRows } from "../src/server/images/view";
import { imageRoutes } from "../src/server/routes/images";
import { listServers } from "../src/server/routes/servers";
import type { InventoryItem } from "../src/shared/images";
import { FakeAgent, info } from "./fake-agent";

const digest = (char: string) => `sha256:${char.repeat(64)}`;
const [OLD, NEW, NEWER] = [digest("a"), digest("b"), digest("c")];
const KEY = "docker.io/library/nginx:1.29";
const DAY = 86_400_000;

let serverId: string;
let agent: FakeAgent;

const item = (partial: Partial<InventoryItem> = {}): InventoryItem => ({
  project: "web",
  service: "nginx",
  container: "web-nginx-1",
  replicas: 1,
  state: "running",
  image: "nginx:1.29",
  imageId: partial.digests?.[0] ?? OLD,
  digests: [OLD],
  labels: {},
  env: {},
  createdAt: "2026-01-01T00:00:00Z",
  ...partial,
});
const report = (...items: InventoryItem[]) => saveInventory(serverId, { dockerVersion: "29", error: "", items });
/** Pretends the registry was asked. */
const offer = (set: Partial<typeof images.$inferInsert>) =>
  db.update(images).set({ checkedAt: new Date(), digestSince: new Date(Date.now() - 3 * DAY), ...set }).run();
const newer = (...tags: string[]) => tags.map((tag) => ({ tag, since: 0 }));
/** Changes the settings of nginx. */
const own = (set: Parameters<typeof saveServiceUpdate>[1]) => saveServiceUpdate(row().container, set);
const auto = (enabled: boolean) => db.update(servers).set({ autoUpdate: enabled }).run();
const sent = () => db.select().from(commands).where(eq(commands.type, "update-container")).all();
const eventsOf = (type: string) =>
  db.select().from(events).where(eq(events.serverId, serverId)).all().filter((e) => e.type === type);
const row = () => serviceRows(serverId)[0]!;

function connect(canUpdate: boolean, canControl = canUpdate) {
  const key = generateSigningKey();
  const token = createEnrollmentToken(serverId).token.split(".")[0];
  // Pairing is limited per address.
  new FakeAgent(key, crypto.randomUUID()).hello().send({ type: "enroll", token, info });
  agent = new FakeAgent(key).hello().send({ type: "status", info: { ...info, canUpdate, canControl } });
  expect(agent.receive().type).toBe("welcome");
}

beforeEach(() => {
  db.delete(images).run();
  db.delete(servers).run();
  serverId = db.insert(servers).values({ name: "nas" }).returning().get().id;
  connect(true);
  report(item());
  offer({ digest: NEW });
});

describe("container updates", () => {
  test("automatic updates are off by default and name the exact build", () => {
    runAutoUpdates();
    expect(sent()).toHaveLength(0);
    auto(true);
    runAutoUpdates();
    runAutoUpdates();
    expect(sent()).toHaveLength(1);
    expect(agent.receive()).toMatchObject({
      command: "update-container",
      payload: { project: "web", service: "nginx", image: "nginx:1.29", digest: NEW },
    });
    expect(listImages(serverId)[0]).toMatchObject({ updating: true, auto: true, autoUpdate: null });
  });

  test("a service can opt out or in, also after it was gone", () => {
    auto(true);
    saveServiceUpdate(row().container, { autoUpdate: false });
    report();
    report(item());
    offer({ digest: NEW });
    runAutoUpdates();
    expect(sent()).toHaveLength(0);
    auto(false);
    saveServiceUpdate(row().container, { autoUpdate: true });
    runAutoUpdates();
    expect(sent()).toHaveLength(1);
  });

  test("waits for the minimum age, but can be started by hand", () => {
    auto(true);
    offer({ digest: NEW, digestSince: new Date() });
    runAutoUpdates();
    expect(sent()).toHaveLength(0);
    expect(startUpdate(row())).toBeNull();
    expect(startUpdate(row())).toBe("the update is already running");
    expect(sent()).toHaveLength(1);
  });

  test("never changes the tag, but installs its new build next to a newer version", () => {
    auto(true);
    offer({ digest: OLD, newer: newer("1.30") });
    runAutoUpdates();
    expect(sent()).toHaveLength(0);
    expect(startUpdate(row())).toContain("no newer build");
    offer({ digest: NEW });
    runAutoUpdates();
    expect(sent()[0]!.payload).toMatchObject({ image: "nginx:1.29", digest: NEW });
  });

  test("installs a newer version by hand", () => {
    const version = { tag: "2.0", digest: NEWER };
    offer({ digest: OLD, newer: newer("1.30", "2.0") });
    expect(listImages(serverId)[0]!.versions).toEqual(["1.30", "2.0"]);
    expect(startUpdate(row(), { ...version, tag: "3.0" })).toContain("not offered");
    expect(startUpdate(row(), version)).toBeNull();
    const command = agent.receive();
    expect(command.payload).toMatchObject({ image: "nginx:1.29", digest: NEWER, tag: "2.0" });
    agent.send({ type: "ack", id: command.id, ok: false, error: "it stopped", result: { rolledBack: true } });
    expect(listImages(serverId)[0]).toMatchObject({ updateError: "it stopped", updating: false });
    offer({ digest: NEW });
    auto(true);
    runAutoUpdates();
    expect(sent()[1]!.payload).toEqual({ project: "web", service: "nginx", image: "nginx:1.29", digest: NEW });
  });

  test("resetting an image brings back all defaults and nothing else", async () => {
    report(item(), item({ service: "other" }));
    saveServiceUpdate(row().container, { autoUpdate: false, backupMode: "stop", notified: [NEW] });
    saveServiceUpdate({ serverId, project: "web", service: "other" }, { autoUpdate: false });
    own({ skipped: [NEW], minAgeMinutes: 30, prereleases: true, policy: "patch", ignored: true });
    offer({ digest: NEW });
    const nginx = listImages(serverId).find((image) => image.service === "nginx")!;
    expect((await imageRoutes.request(`/${nginx.id}/reset`, { method: "POST" })).status).toBe(200);
    const [first, other] = listImages(serverId);
    const defaults = { minAgeMinutes: null, prereleases: false, policy: null, ignored: false, status: "update" };
    expect(first).toMatchObject({ ...defaults, autoUpdate: null, backupMode: null });
    expect(other).toMatchObject({ ...defaults, autoUpdate: false });
    expect(serviceRows(serverId).find((r) => r.container.service === "nginx")!.update!.notified).toEqual([NEW]);
    expect((await imageRoutes.request("/x/reset", { method: "POST" })).status).toBe(404);
  });

  describe("with a build before the newest one", () => {
    const LATEST = digest("d");
    const past = (char: string, days: number) => {
      const since = Date.now() - days * DAY;
      return { digest: digest(char), version: null, createdAt: since, since, seenAt: since + DAY * 0.9 };
    };
    beforeEach(() => {
      const builds = [past("c", 1.5), past("b", 2.5), past("a", 3.5)];
      offer({ digest: LATEST, digestSince: new Date(), builds });
    });

    test("installs the newest that is old enough, and the newest by hand", () => {
      auto(true);
      runAutoUpdates();
      const command = agent.receive();
      expect(command.payload).toMatchObject({ digest: NEWER });
      // The agent installs it, although the tag is further already.
      report(item({ digests: [NEWER] }));
      agent.send({ type: "ack", id: command.id, ok: true });
      runAutoUpdates();
      expect(sent()).toHaveLength(1);
      expect(listImages(serverId)[0]).toMatchObject({ status: "waiting", target: LATEST });
      expect(startUpdate(row(), { digest: NEW })).toContain("not offered");
      expect(startUpdate(row(), { digest: LATEST })).toBeNull();
      expect(agent.receive().payload).toMatchObject({ digest: LATEST });
    });

    test("does not install one from before a rollback by itself", () => {
      auto(true);
      own({ status: "rolled_back", target: LATEST });
      runAutoUpdates();
      expect(sent()).toHaveLength(0);
      own({ status: "rolled_back", target: NEW });
      runAutoUpdates();
      expect(sent()).toHaveLength(1);
    });
  });

  test("changing the version needs an agent that can do it", () => {
    agent.end();
    connect(true, false);
    report(item());
    offer({ digest: OLD, newer: newer("1.30") });
    expect(listImages(serverId)[0]!.versions).toEqual([]);
    expect(startUpdate(row(), { tag: "1.30", digest: NEW })).toBe("this needs a newer agent");
  });

  test("leaves ignored, stopped and digest pinned services alone", () => {
    auto(true);
    own({ ignored: true });
    runAutoUpdates();
    own({ ignored: false });
    for (const other of [{ state: "exited" }, { image: `nginx:1.29@${OLD}` }]) {
      report(item(other));
      runAutoUpdates();
    }
    expect(sent()).toHaveLength(0);
  });

  test("needs the permission of the machine", () => {
    agent.end();
    connect(false);
    report(item());
    auto(true);
    runAutoUpdates();
    expect(startUpdate(row())).toBe("container updates are not allowed on this server");
    expect(sent()).toHaveLength(0);
    expect(listImages(serverId)[0]).toMatchObject({ build: null, auto: false });
  });

  test("a build that was rolled back is reported once and not tried again", () => {
    auto(true);
    runAutoUpdates();
    const command = agent.receive();
    agent.send({ type: "ack", id: command.id, ok: false, error: "it stopped", result: { rolledBack: true } });
    runAutoUpdates();
    expect(sent()).toHaveLength(1);
    expect(eventsOf("container_update_failed")).toHaveLength(1);
    expect(listImages(serverId)[0]).toMatchObject({ updating: false, updateError: "it stopped" });

    offer({ digest: NEWER });
    expect(listImages(serverId)[0]!.updateError).toBeNull();
    runAutoUpdates();
    expect(sent()).toHaveLength(2);
  });

  test("other failures are repeated later without another message", () => {
    auto(true);
    runAutoUpdates();
    agent.send({ type: "ack", id: agent.receive().id, ok: false, error: "could not pull" });
    const { update } = row();
    expect(mayAutoUpdate(update, NEW)).toBe(false);
    expect(mayAutoUpdate(update, NEW, Date.now() + 7 * 3600_000)).toBe(true);
    startUpdate(row());
    agent.send({ type: "ack", id: agent.receive().id, ok: false, error: "could not pull" });
    expect(eventsOf("container_update_failed")).toHaveLength(1);
  });

  test("updates one service at a time and not twice before the next report", () => {
    report(item(), item({ service: "other", container: "web-other-1" }));
    offer({ digest: NEW });
    auto(true);
    runAutoUpdates();
    expect(sent()).toHaveLength(1);
    agent.send({ type: "ack", id: agent.receive().id, ok: true, result: { updated: true } });
    expect(sent().map((c) => c.payload!.service).sort()).toEqual(["nginx", "other"]);
    agent.send({ type: "ack", id: agent.receive().id, ok: true, result: { updated: true } });
    expect(sent()).toHaveLength(2);
  });

  test("tells why due automatic updates have not started yet", async () => {
    report(item(), item({ service: "other", container: "web-other-1" }));
    offer({ digest: NEW });
    const reasons = () => serviceRows(serverId).map(({ container }) => queuedUpdates(serverId).get(container.id));
    expect(reasons()).toEqual([undefined, undefined]);
    auto(true);
    const [first] = serviceRows(serverId);
    const name = first!.container.serviceName;
    expect(reasons()).toEqual(["Starts within a minute", `Waiting for ${name} to update first`]);

    const run = { serverId, project: "web", service: "nginx", phase: "after" as const, plan: [] };
    db.insert(scriptRuns).values(run).run();
    expect(reasons()).toEqual(Array(2).fill("Waiting for a script to finish"));
    db.delete(scriptRuns).run();

    runAutoUpdates();
    expect(reasons()).toEqual([undefined, `Waiting for ${name} to finish updating`]);
    const response = await imageRoutes.request("/");
    const { images: listed } = (await response.json()) as { images: { queued: string | null }[] };
    expect(listed.filter(({ queued }) => queued)).toHaveLength(1);
  });

  test("servers count the services that update automatically", () => {
    const counts = () => listServers().find(({ id }) => id === serverId)!.counts;
    report(item(), item({ service: "other", container: "web-other-1" }));
    expect(counts()).toMatchObject({ services: 2, auto: 0 });
    auto(true);
    expect(counts().auto).toBe(2);
    own({ autoUpdate: false });
    expect(counts().auto).toBe(1);
  });

  test("updates stay queued while the agent is not connected", () => {
    auto(true);
    agent.end();
    expect([...queuedUpdates(serverId).values()]).toEqual(["Waiting for the agent to connect"]);
    offer({ digest: NEW, digestSince: new Date() });
    expect(queuedUpdates(serverId).size).toBe(0);
  });

  test("available updates are only notified when they are not installed automatically", () => {
    auto(true);
    notifyUpdates();
    expect(eventsOf("update_available")).toHaveLength(0);
    auto(false);
    notifyUpdates();
    expect(eventsOf("update_available")).toHaveLength(1);
  });
});

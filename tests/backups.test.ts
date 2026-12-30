import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createCipheriv, randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import { eq } from "drizzle-orm";
import { createEnrollmentToken } from "../src/server/agents/enroll";
import { dailyTimes } from "../src/server/backups/clock";
import { checkBackups } from "../src/server/backups/jobs";
import { runSchedules } from "../src/server/backups/schedules";
import { saveStorage } from "../src/server/backups/storage";
import { readBackup, verifyProgress } from "../src/server/backups/verify";
import { generateSigningKey } from "../src/server/crypto/signing";
import { db } from "../src/server/db/client";
import { agents, backups, backupSchedules, commands, containers, events, scriptRuns } from "../src/server/db/schema";
import { images, servers, settings } from "../src/server/db/schema";
import { saveInventory } from "../src/server/images/inventory";
import { runAutoUpdates, saveServiceUpdate, startUpdate } from "../src/server/images/updates";
import { listImages, serviceRows } from "../src/server/images/view";
import { backupRoutes } from "../src/server/routes/backups";
import { runningJobs } from "../src/server/running-jobs";
import { imageRoutes } from "../src/server/routes/images";
import type { BackupTree, BackupVersion } from "../src/shared/backups";
import { FakeAgent, info } from "./fake-agent";

const digest = (char: string) => `sha256:${char.repeat(64)}`;
const [OLD, NEW] = [digest("a"), digest("b")];

/** A storage that accepts everything. */
const objects = new Map<string, Buffer>();
let storage: ReturnType<typeof Bun.serve>;
let refuse = false;
let serverId: string;
let agent: FakeAgent;

const report = () =>
  saveInventory(serverId, {
    dockerVersion: "29",
    error: "",
    items: ["app", "db"].map((service) => ({
      project: "web",
      service,
      container: `web-${service}-1`,
      replicas: 1,
      state: "running",
      image: `${service}:1`,
      imageId: OLD,
      digests: [OLD],
      labels: {},
      env: {},
      createdAt: "2026-01-01T00:00:00Z",
    })),
  });
const row = () => serviceRows(serverId).find((r) => r.container.service === "app")!;
const view = () => listImages(serverId).find((i) => i.service === "app")!;
const list = () => db.select().from(backups).all();
const sent = (type: string) => db.select().from(commands).where(eq(commands.type, type)).all();
const eventsOf = (type: string) => db.select().from(events).where(eq(events.type, type)).all();
const mode = (backupMode: "off" | "live" | "stop") => db.update(servers).set({ backupMode }).run();
const post = (body: unknown = {}, method = "POST") => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

function connect(permissions: object) {
  const key = generateSigningKey();
  const token = createEnrollmentToken(serverId).token.split(".")[0];
  new FakeAgent(key, crypto.randomUUID()).hello().send({ type: "enroll", token, info });
  agent = new FakeAgent(key).hello().send({ type: "status", info: { ...info, ...permissions } });
  agent.receive();
}

function links(backupId: string, first = 0, count = 2) {
  agent.send({ type: "call", id: "1", method: "backup-links", params: { backupId, first, count } });
  return agent.receive() as { error?: string; payload?: { key: string; links: string[] } };
}

const done = { sources: [{ kind: "volume", name: "web_data" }], skipped: [], chunks: 1, size: 100 };

/** Plays the agent for one backup and returns its id. */
function finish(result: object = done) {
  const { id, command, payload } = agent.receive();
  expect(command).toBe("backup-project");
  links(payload.id);
  agent.send({ type: "ack", id, ok: true, result });
  return payload.id as string;
}

beforeAll(async () => {
  storage = Bun.serve({
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (refuse) return new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 });
      if (request.method === "PUT") objects.set(pathname, Buffer.from(await request.arrayBuffer()));
      else if (request.method === "DELETE") {
        objects.delete(pathname);
        return new Response(null, { status: 204 });
      }
      const content = objects.get(pathname);
      if (!content) return new Response("<Error><Code>NoSuchKey</Code></Error>", { status: 404 });
      return new Response(new Uint8Array(content));
    },
  });
});
afterAll(async () => {
  await storage.stop(true);
  db.delete(settings).where(eq(settings.key, "backup_storage")).run();
  db.delete(backups).run();
});

beforeEach(async () => {
  refuse = false;
  objects.clear();
  db.delete(backups).run();
  db.delete(events).run();
  db.delete(images).run();
  db.delete(servers).run();
  serverId = db.insert(servers).values({ name: "nas" }).returning().get().id;
  connect({ canUpdate: true, canControl: true, canBackup: true });
  report();
  const since = new Date(Date.now() - 3 * 86_400_000);
  db.update(images).set({ checkedAt: new Date(), digestSince: since, digest: NEW }).run();
  const endpoint = `http://localhost:${storage.port}`;
  const values = { endpoint, region: "", bucket: "backups", accessKeyId: "id", keep: 2 };
  expect(await saveStorage({ ...values, secretAccessKey: "very-secret" })).toBeNull();
});

describe("backups", () => {
  test("the storage is tested and its secret stays on the server", async () => {
    const { storage: shown } = (await (await backupRoutes.request("/")).json()) as { storage: { endpoint: string } };
    expect(JSON.stringify(shown)).not.toContain("secret");
    const same = { region: "", bucket: "backups", accessKeyId: "id", keep: 3 };
    expect(await saveStorage({ ...same, endpoint: shown.endpoint })).toBeNull();
    expect(await saveStorage({ ...same, endpoint: "http://localhost:1" })).toBe("Enter the secret access key");
    refuse = true;
    expect(await saveStorage({ ...same, endpoint: shown.endpoint })).toContain("cannot be used");
  });

  test("an update waits for the backup of its project", () => {
    expect(view().backupFirst).toBe(false);
    mode("live");
    expect(view().backupFirst).toBe(true);
    saveServiceUpdate(row().container, { backupMode: "off" });
    expect(view().backupFirst).toBe(false);
    saveServiceUpdate(row().container, { backupMode: null });
    expect(startUpdate(row())).toBeNull();
    expect(sent("update-container")).toHaveLength(0);
    expect(view()).toMatchObject({ updating: true, busy: "running" });
    expect(startUpdate(serviceRows(serverId).find((r) => r.container.service === "db")!)).toContain("backup");
    finish();
    expect(agent.receive()).toMatchObject({ command: "update-container", payload: { service: "app", digest: NEW } });
    expect(list()[0]).toMatchObject({ status: "done", chunks: 1, size: 100, project: "web", stop: false });
    expect(list()[0]!.images).toContainEqual({ service: "db", image: "db:1", digest: OLD, version: "1" });
  });

  test("running jobs follow an update from its backup to the end, and a restore", async () => {
    const running = () => runningJobs().map(({ kind, name, serverName, detail }) => [kind, name, serverName, detail]);
    expect(running()).toEqual([]);
    mode("live");
    startUpdate(row());
    expect(running()).toEqual([["backup", "web", "nas", "Before updating app"]]);
    const backupId = finish();
    expect(running()).toEqual([["update", "app", "nas", null]]);
    agent.send({ type: "ack", id: agent.receive().id, ok: true, result: {} });
    expect(running()).toEqual([]);
    await backupRoutes.request(`/${backupId}/restore`, post());
    expect(running()).toEqual([["restore", "web", "nas", null]]);
    agent.send({ type: "ack", id: agent.receive().id, ok: true });
    expect(running()).toEqual([]);
  });

  test("running jobs name agents that update and scripts that finish", () => {
    const status = { updateStatus: "updating", updateCheckedAt: new Date() };
    db.update(agents).set(status).where(eq(agents.serverId, serverId)).run();
    const run = { serverId, project: "web", service: "app", phase: "after" as const, plan: [] };
    db.insert(scriptRuns).values(run).run();
    expect(runningJobs()).toMatchObject([
      { kind: "script", name: "app", detail: "After its update" },
      { kind: "agent", name: "nas" },
    ]);
    // An agent that never answered does not stay in the list.
    db.update(agents).set({ updateCheckedAt: new Date(Date.now() - 3600_000) }).run();
    db.delete(scriptRuns).run();
    expect(runningJobs()).toEqual([]);
  });

  test("a newer version also waits for the backup", () => {
    db.update(images).set({ newer: [{ tag: "2", since: null }] }).run();
    mode("live");
    expect(startUpdate(row(), { tag: "2", digest: NEW })).toBeNull();
    finish();
    expect(agent.receive()).toMatchObject({
      command: "update-container",
      payload: { service: "app", image: "app:1", digest: NEW, tag: "2" },
    });
  });

  test("without a backup there is no update", async () => {
    mode("stop");
    db.update(servers).set({ autoUpdate: true }).run();
    runAutoUpdates();
    const { id, payload } = agent.receive();
    expect(payload).toMatchObject({ stop: "true", folders: "false" });
    agent.send({ type: "ack", id, ok: false, error: "the storage is full" });
    expect(sent("update-container")).toHaveLength(0);
    expect(eventsOf("container_update_failed")[0]!.message).toContain("the storage is full");
    expect(eventsOf("backup_failed")).toHaveLength(0);
    expect(view().updateError).toContain("the storage is full");
  });

  test("a server that does not allow backups is not updated without one", () => {
    agent.end();
    connect({ canUpdate: true });
    report();
    mode("live");
    db.update(servers).set({ autoUpdate: true }).run();
    expect(startUpdate(row())).toContain("not allowed");
    runAutoUpdates();
    runAutoUpdates();
    expect(sent("update-container")).toHaveLength(0);
    expect(eventsOf("container_update_failed").length).toBeGreaterThan(0);
    saveServiceUpdate(row().container, { backupMode: "off" });
    expect(startUpdate(row())).toBeNull();
    expect(sent("update-container")).toHaveLength(1);
  });

  test("links are only signed for the agent's own running backup", async () => {
    const start = { serverId, project: "web", service: "app" };
    expect((await backupRoutes.request("/", post(start))).status).toBe(200);
    expect((await backupRoutes.request("/", post(start))).status).toBe(409);
    const { id, payload } = agent.receive();
    const first = links(payload.id).payload!;
    expect(first.links[0]).toContain("X-Amz-Signature=");
    expect(first.links[0]).not.toContain("very-secret");
    expect(Buffer.from(first.key, "base64url")).toHaveLength(32);
    expect(links("other").error).toContain("does not exist");

    const own = agent;
    const other = db.insert(servers).values({ name: "other" }).returning().get();
    const before = serverId;
    serverId = other.id;
    connect({ canBackup: true });
    expect(links(payload.id).error).toContain("does not exist");
    [agent, serverId] = [own, before];

    agent.send({ type: "ack", id, ok: true, result: done });
    expect(links(payload.id).error).toContain("not running");
  });

  test("restoring sends the versions and pins them", async () => {
    await backupRoutes.request("/", post({ serverId, project: "web", service: "" }));
    const backupId = finish();
    expect((await backupRoutes.request(`/${backupId}/restore`, post())).status).toBe(200);
    const { id, command, payload } = agent.receive();
    expect(command).toBe("restore-project");
    expect(payload).toMatchObject({ project: "web", chunks: "1" });
    expect(JSON.parse(payload.images)).toHaveLength(2);
    // Only what exists is signed, for reading.
    expect(links(backupId, 0, 100).payload!.links).toHaveLength(1);
    expect(view().busy).toBe("restoring");
    expect((await backupRoutes.request(`/${backupId}`, { method: "DELETE" })).status).toBe(409);
    db.update(servers).set({ autoUpdate: true }).run();
    agent.send({ type: "ack", id, ok: true });
    runAutoUpdates();
    expect(sent("update-container")).toHaveLength(0);
    expect(view().updateError).toBeNull();
    expect(list()[0]).toMatchObject({ status: "done", restoreError: null });
    expect(list()[0]!.restoredAt).not.toBeNull();
  });

  test("tells the versions in a backup next to those that run now", async () => {
    type Listed = { backups: { versions: BackupVersion[] }[] };
    const versions = async () => {
      const { backups: listed } = (await (await backupRoutes.request("/")).json()) as Listed;
      return listed[0]!.versions.map(({ service, then, now, change }) => [service, then, now, change]);
    };
    const change = (service: string, set: Partial<typeof containers.$inferInsert>) =>
      db.update(containers).set(set).where(eq(containers.service, service)).run();
    change("app", { version: "1.2.0" });
    await backupRoutes.request("/", post({ serverId, project: "web", service: "" }));
    finish();
    expect(await versions()).toEqual([["app", "1.2.0", "1.2.0", "same"], ["db", "1", "1", "same"]]);

    change("app", { version: "1.3.0", digests: [NEW] });
    change("db", { digests: [NEW] });
    const [oldBuild, newBuild] = [`1 (${"a".repeat(12)})`, `1 (${"b".repeat(12)})`];
    expect(await versions()).toEqual([
      ["app", "1.2.0", "1.3.0", "changed"],
      ["db", oldBuild, newBuild, "changed"],
    ]);

    // An earlier backup has no versions, but the build may still be known.
    const saved = list()[0]!.images.map(({ version: _, ...image }) => image);
    db.update(backups).set({ images: saved }).run();
    const build = { digest: OLD, version: "1.2.0", createdAt: null, since: 0, seenAt: 0 };
    db.update(images).set({ builds: [build] }).where(eq(images.repository, "library/app")).run();
    expect((await versions())[0]).toEqual(["app", "1.2.0", "1.3.0", "changed"]);

    change("app", { image: "other:1" });
    db.delete(containers).where(eq(containers.service, "db")).run();
    expect(await versions()).toEqual([
      ["app", "app:1", "other:1", "refused"],
      ["db", "1", null, "gone"],
    ]);
  });

  test("old backups made before updates are removed, those made by hand stay", async () => {
    await backupRoutes.request("/", post({ serverId, project: "web", service: "" }));
    const manual = finish();
    mode("live");
    for (let i = 0; i < 4; i++) {
      saveServiceUpdate(row().container, { status: null });
      startUpdate(row());
      const id = finish();
      db.update(backups).set({ createdAt: new Date(Date.now() + 1000 * i) }).where(eq(backups.id, id)).run();
      agent.send({ type: "ack", id: agent.receive().id, ok: true, result: {} });
      await Bun.sleep(30);
    }
    expect(list().filter((b) => b.update)).toHaveLength(2);
    expect(list().some((b) => b.id === manual)).toBe(true);
  });

  test("a silent backup fails and its objects are removed", async () => {
    await backupRoutes.request("/", post({ serverId, project: "web", service: "" }));
    const { payload } = agent.receive();
    const [link] = links(payload.id).payload!.links;
    await fetch(link!, { method: "PUT", body: "part" });
    expect(objects.size).toBe(1);
    checkBackups(Date.now() + 3 * 3600_000);
    await Bun.sleep(50);
    expect(list()[0]).toMatchObject({ status: "failed", chunks: 0 });
    expect(objects.size).toBe(0);
    expect(eventsOf("backup_failed")).toHaveLength(1);
  });

  test("a backup is only forgotten once the storage deleted it", async () => {
    await backupRoutes.request("/", post({ serverId, project: "web", service: "" }));
    const id = finish();
    refuse = true;
    expect((await backupRoutes.request(`/${id}`, { method: "DELETE" })).status).toBe(502);
    expect(list()).toHaveLength(1);
    refuse = false;
    expect((await backupRoutes.request(`/${id}`, { method: "DELETE" })).status).toBe(200);
    expect(list()).toHaveLength(0);
  });

  test("backups outlive their server", () => {
    const scope = { serverId, serverName: "nas", project: "x", service: "" };
    db.insert(backups).values({ ...scope, status: "done", path: "p", stop: false, images: [] }).run();
    db.delete(servers).run();
    expect(list()[0]).toMatchObject({ serverId: null, serverName: "nas" });
  });
});

describe("daily backups", () => {
  const HOUR = 3600_000;
  const rules = { keepLast: 1, keepDaily: 2, keepWeekly: 0, keepMonthly: 0 };
  const settings = { enabled: true, time: "03:00", stop: false, folders: true, ...rules };
  const scope = () => ({ serverId, project: "web", service: "app" });
  const add = (more: object = {}) =>
    backupRoutes.request("/schedules", post({ scopes: [scope()], settings: { ...settings, ...more } }));
  const schedule = () => db.select().from(backupSchedules).get()!;
  const tomorrow = () => Date.now() + 24 * HOUR;

  test("start once a day and use the options of the schedule", async () => {
    expect((await add()).status).toBe(200);
    // A second one for the same project changes nothing.
    expect((await add({ time: "05:00" })).status).toBe(200);
    expect(schedule()).toMatchObject({ project: "web", service: "", time: "03:00" });
    runSchedules();
    expect(sent("backup-project")).toHaveLength(0);
    runSchedules(tomorrow());
    const { id, payload } = agent.receive();
    expect(payload).toMatchObject({ project: "web", stop: "false", folders: "true" });
    agent.send({ type: "ack", id, ok: true, result: done });
    runSchedules(tomorrow() + 1000);
    expect(sent("backup-project")).toHaveLength(1);
    const { backups: shown } = (await (await backupRoutes.request("/")).json()) as { backups: { kind: string }[] };
    expect(shown[0]!.kind).toBe("daily");
  });

  test("wait for a server that is busy or away, and report that once", async () => {
    await add();
    agent.end();
    const due = dailyTimes("03:00", undefined, Date.now()).next + 1000;
    runSchedules(due);
    expect(schedule().error).toContain("not connected");
    expect(eventsOf("backup_failed")).toHaveLength(0);
    for (const hours of [5, 7, 8, 24 + 7]) runSchedules(due + hours * HOUR);
    expect(eventsOf("backup_failed")).toHaveLength(1);
    connect({ canBackup: true });
    runSchedules(Date.now() + 5 * 24 * HOUR);
    expect(sent("backup-project")).toHaveLength(1);
    expect(schedule()).toMatchObject({ error: null, notified: false });
  });

  test("are removed by the rules, other backups are not touched", async () => {
    await backupRoutes.request("/", post(scope()));
    const manual = finish();
    await add();
    const ids: string[] = [];
    for (let i = 5; i > 0; i--) {
      expect((await backupRoutes.request(`/schedules/${schedule().id}/run`, post())).status).toBe(200);
      const { id, payload } = agent.receive();
      const createdAt = new Date(Date.now() - i * 24 * HOUR);
      db.update(backups).set({ createdAt }).where(eq(backups.id, payload.id)).run();
      agent.send({ type: "ack", id, ok: true, result: done });
      ids.push(payload.id);
      await Bun.sleep(30);
    }
    expect(list().map(({ id }) => id).sort()).toEqual([manual, ...ids.slice(-2)].sort());
  });

  test("a changed time and a pause do not start a run that is over", async () => {
    await add();
    const { id } = schedule();
    db.update(backupSchedules).set({ handledAt: new Date(0) }).run();
    const put = (more: object) => backupRoutes.request(`/schedules/${id}`, post({ ...settings, ...more }, "PUT"));
    expect((await put({ enabled: false })).status).toBe(200);
    runSchedules(tomorrow());
    expect((await put({ time: "04:00" })).status).toBe(200);
    runSchedules();
    expect(sent("backup-project")).toHaveLength(0);
    expect((await put({ time: "24:00" })).status).toBe(400);
    expect((await put({ keepLast: 0, keepDaily: 0 })).status).toBe(400);
  });

  test("end with their server or schedule, the backups stay", async () => {
    await add();
    await backupRoutes.request(`/schedules/${schedule().id}/run`, post());
    finish();
    expect((await backupRoutes.request(`/schedules/${schedule().id}`, { method: "DELETE" })).status).toBe(200);
    expect(db.select().from(backupSchedules).all()).toHaveLength(0);
    expect(list()).toHaveLength(1);
  });
});

describe("verifying a backup", () => {
  const seal = (key: Buffer, data: Buffer, index: number, last: boolean) => {
    const nonce = randomBytes(12);
    const place = Buffer.alloc(9);
    place.writeUInt32BE(index, 4);
    place[8] = last ? 1 : 0;
    const cipher = createCipheriv("aes-256-gcm", key, nonce).setAAD(place);
    return Buffer.concat([nonce, cipher.update(data), cipher.final(), cipher.getAuthTag()]);
  };

  /** Uploads a backup of 100 kB in two objects. */
  async function upload(zip = gzipSync(randomBytes(50_000).toString("hex")), report: object = {}) {
    await backupRoutes.request("/", post({ serverId, project: "web", service: "" }));
    const { id, payload } = agent.receive();
    const { key, links: targets } = links(payload.id).payload!;
    const parts = [zip.subarray(0, 30_000), zip.subarray(30_000)];
    for (const [i, part] of parts.entries()) {
      const body = seal(Buffer.from(key, "base64url"), part, i, i === 1);
      await fetch(targets[i]!, { method: "PUT", body: new Uint8Array(body) });
    }
    agent.send({ type: "ack", id, ok: true, result: { ...done, chunks: 2, ...report } });
    return payload.id as string;
  }

  async function verify(id: string) {
    expect((await backupRoutes.request(`/${id}/verify`, post())).status).toBe(200);
    expect(verifyProgress(id)).toEqual({ done: 0, total: 2 });
    expect((await backupRoutes.request(`/${id}/verify`, post())).status).toBe(409);
    while (verifyProgress(id)) await Bun.sleep(5);
    return list()[0]!;
  }

  test("reads what the Go agent writes", async () => {
    // Written by backup.Writer with a key of 32 times 7.
    const object = "h515B+zar8P/0qKrH2ywOZIc9IruJ2rkWv1YR9wD1oP4zlkR9v/JC9OQqtx6HCTM85hEREN4YvHPfRYxwFFammol84dNIyhx3g==";
    const read = async () => Buffer.from(object, "base64");
    expect(await readBackup(Buffer.alloc(32, 7), 1, read)).toBe("hello from the agent".length);
    expect(readBackup(Buffer.alloc(32, 8), 1, read)).rejects.toThrow("damaged");
    expect(readBackup(Buffer.alloc(32, 7), 2, read)).rejects.toThrow("damaged");
  });

  test("a complete backup is confirmed with its unpacked size", async () => {
    const id = await upload();
    expect(await verify(id)).toMatchObject({ verifyResult: "ok", verifyError: null, unpackedSize: 100_000 });
    expect(eventsOf("backup_failed")).toHaveLength(0);
  });

  test("missing, swapped and changed parts are found and reported", async () => {
    const id = await upload();
    const [[first, a], [second, b]] = [...objects] as [[string, Buffer], [string, Buffer]];
    objects.set(first, b).set(second, a);
    expect(await verify(id)).toMatchObject({ verifyResult: "damaged" });
    objects.set(first, a).delete(second);
    expect(await verify(id)).toMatchObject({ verifyResult: "damaged", status: "done" });
    expect(list()[0]!.verifyError).toContain("missing");
    expect(eventsOf("backup_failed")).toHaveLength(2);
    objects.set(second, b);
    expect(await verify(id)).toMatchObject({ verifyResult: "ok" });
  });

  /** An archive as the agent writes it, followed by data that does not compress. */
  function archive(entries: Record<string, string>) {
    const all = { ...entries, "0/data": randomBytes(50_000).toString("hex") };
    const parts = Object.entries(all).flatMap(([name, text]) => {
      const header = Buffer.alloc(512);
      header.write(name);
      header.write(Buffer.byteLength(text).toString(8).padStart(11, "0"), 124);
      const body = Buffer.alloc(Math.ceil(Buffer.byteLength(text) / 512) * 512);
      body.write(text);
      return [header, body];
    });
    return gzipSync(Buffer.concat(parts));
  }

  test("the list of files is read without the backup and deleted with it", async () => {
    await backupRoutes.request("/", post({ serverId, project: "web", service: "" }));
    const { id, payload } = agent.receive();
    const { key, links: targets } = links(payload.id).payload!;
    const lines = [
      ["0", "folder", 0, 1],
      ["0/sub", "folder", 0, 2],
      ["0/sub/ž\nb", "file", 30, 3],
      ["0/sub/deep/x", "file", 12, 4],
      ["0/a", "file", 5, 5],
      ["1", "file", 7, 6],
      null,
    ];
    const list = gzipSync(lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
    await fetch(targets[0]!, { method: "PUT", body: "data" });
    const body = seal(Buffer.from(key, "base64url"), list, 1, true);
    await fetch(targets[1]!, { method: "PUT", body: new Uint8Array(body) });
    agent.send({ type: "ack", id, ok: true, result: { ...done, indexChunks: 1 } });
    await Bun.sleep(20);
    expect(objects.size).toBe(2);

    const tree = async (path: string) => {
      const response = await backupRoutes.request(`/${payload.id}/tree?path=${encodeURIComponent(path)}`);
      return (await response.json()) as BackupTree;
    };
    const root = await tree("");
    expect(root.incomplete).toBe(true);
    expect(root.entries).toEqual([
      { name: "0", type: "folder", size: 47, files: 3, modifiedAt: 1000 },
      { name: "1", type: "file", size: 7, files: 0, modifiedAt: 6000 },
    ]);
    expect((await tree("0")).entries.map(({ name, size }) => [name, size])).toEqual([["sub", 42], ["a", 5]]);
    expect((await tree("0/sub")).entries.map(({ name }) => name)).toEqual(["deep", "ž\nb"]);
    expect((await backupRoutes.request(`/${payload.id}`, { method: "DELETE" })).status).toBe(200);
    expect(objects.size).toBe(0);
  });

  test("compose files are read from the start of a backup", async () => {
    const path = "/srv/web/compose.yml";
    const compose = "services: {app: {image: 'app:1', environment: {PASSWORD: hunter2, ž: hunter2}}}";
    const save = (path: string, text: string) => ({ path, data: Buffer.from(text).toString("base64") });
    const saved = [save(path, compose), save("/srv/web/.env", "KEY=hunter2")];
    const zip = archive({ "sources.json": "[]", "compose.json": JSON.stringify(saved) });
    const id = await upload(zip, { files: [path] });
    expect(list()[0]!.files).toEqual([path]);
    // The rest of the backup is not needed.
    objects.delete([...objects.keys()][1]!);
    const response = await backupRoutes.request(`/${id}/files`);
    const text = await response.text();
    expect(text).not.toContain("hunter2");
    const { files } = JSON.parse(text) as { files: { path: string; content: string | null }[] };
    expect(files.map((file) => file.path)).toEqual([path, "/srv/web/.env"]);
    expect(files[0]!.content).toContain("image: app:1");
    expect(files[1]!.content).toBeNull();
    expect(response.headers.get("cache-control")).toBe("no-store");
    objects.set([...objects.keys()][0]!, randomBytes(100));
    expect((await backupRoutes.request(`/${id}/files`)).status).toBe(502);
  });

  test("backups of older agents have no compose files", async () => {
    const id = await upload(archive({ "sources.json": "[]" }));
    expect(list()[0]!.files).toEqual([]);
    expect((await backupRoutes.request(`/${id}/files`)).status).toBe(404);
  });

  test("compose files alone are kept but not restored", async () => {
    const id = await upload(undefined, { sources: [], files: ["/srv/web/compose.yml"] });
    expect((await backupRoutes.request(`/${id}/restore`, post())).status).toBe(409);
  });

  test("a storage that does not answer does not make it damaged", async () => {
    const id = await upload();
    refuse = true;
    expect(await verify(id)).toMatchObject({ verifyResult: "unknown" });
    expect(eventsOf("backup_failed")).toHaveLength(0);
  });
});

describe("container control", () => {
  test("waits for the agent and needs its permission", async () => {
    const pending = imageRoutes.request(`/${view().id}/control`, post({ action: "stop" }));
    await Bun.sleep(5);
    const { id, command, payload } = agent.receive();
    expect({ command, payload }).toEqual({
      command: "control-container",
      payload: { project: "web", service: "app", action: "stop" },
    });
    agent.send({ type: "ack", id, ok: false, error: "it is busy" });
    expect((await pending).status).toBe(502);
    expect((await imageRoutes.request(`/${view().id}/control`, post({ action: "rm" }))).status).toBe(400);
    agent.end();
    connect({ canUpdate: true });
    expect((await imageRoutes.request(`/${view().id}/control`, post({ action: "stop" }))).status).toBe(409);
  });
});

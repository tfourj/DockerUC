import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { db } from "../src/server/db/client";
import { events, images, registries, servers } from "../src/server/db/schema";
import { saveInventory } from "../src/server/images/inventory";
import { listImages } from "../src/server/images/view";
import { apiRoutes } from "../src/server/routes/api";
import { eventRoutes } from "../src/server/routes/events";
import { imageRoutes } from "../src/server/routes/images";
import { overviewRoutes } from "../src/server/routes/overview";
import { registryRoutes } from "../src/server/routes/registries";
import { serverRoutes } from "../src/server/routes/servers";

const json = (method: string, body: unknown) => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

beforeEach(() => {
  db.delete(servers).run();
  db.delete(images).run();
  db.delete(registries).run();
});

describe("api", () => {
  test("every route needs a session", async () => {
    const paths = ["/overview", "/servers", "/images", "/backups", "/registries", "/groups"];
    paths.push("/checks", "/events", "/channels", "/settings");
    for (const path of paths) {
      expect((await apiRoutes.request(path)).status).toBe(401);
    }
  });

  test("a server can be added, gets install instructions and is removed", async () => {
    const created = await serverRoutes.request("/", json("POST", { name: "nas" }));
    expect(created.status).toBe(201);
    const { server } = (await created.json()) as { server: { id: string } };
    const enroll = await serverRoutes.request(`/${server.id}/enroll`, { method: "POST" });
    const { command, compose } = (await enroll.json()) as { command: string; compose: string };
    expect(command).toContain("--server http://localhost:4322 --token ");
    expect(compose).toContain("/var/run/docker.sock");
    expect((await serverRoutes.request(`/${server.id}`, { method: "DELETE" })).status).toBe(200);
    expect(((await (await serverRoutes.request("/")).json()) as { servers: unknown[] }).servers).toEqual([]);
  });

  test("a registry sign-in can be tried with the saved password, but only for its host", async () => {
    const wanted = `Basic ${btoa("me:pass")}`;
    const headers = { "WWW-Authenticate": 'Basic realm="test"' };
    const fetch = (request: Request) =>
      request.headers.get("authorization") === wanted ? new Response() : new Response(null, { status: 401, headers });
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch });
    try {
      const body = { host: `127.0.0.1:${server.port}`, username: "me", insecure: true };
      const attempt = async (change: object) => {
        const response = await registryRoutes.request("/test", json("POST", { ...body, ...change }));
        return { status: response.status, body: await response.json() };
      };
      expect(await attempt({ password: "pass" })).toEqual({ status: 200, body: { signedIn: true } });
      expect(await attempt({ password: "no" })).toMatchObject({
        status: 422,
        body: { error: "Sign-in failed: wrong username or password" },
      });
      expect(await attempt({})).toMatchObject({ status: 400 });
      // Nothing was saved by trying.
      expect(db.select().from(registries).all()).toEqual([]);
      const created = await registryRoutes.request("/", json("POST", { ...body, password: "pass" }));
      const { registry } = (await created.json()) as { registry: { id: string } };
      expect(await attempt({ id: registry.id })).toMatchObject({ status: 200 });
      expect(await attempt({ id: registry.id, host: "other.test" })).toMatchObject({ status: 400 });
    } finally {
      server.stop(true);
    }
  });

  test("registry passwords are kept but never returned, and dropped for another host", async () => {
    const body = { host: "https://GHCR.io/", username: "me", password: "pass" };
    const created = await registryRoutes.request("/", json("POST", body));
    const { registry } = (await created.json()) as { registry: { id: string } };
    expect(registry).toMatchObject({ host: "ghcr.io", hasPassword: true });
    expect(JSON.stringify(registry)).not.toContain("passwordEnc");
    expect((await registryRoutes.request("/", json("POST", body))).status).toBe(409);

    const put = async (values: object) =>
      (await registryRoutes.request(`/${registry.id}`, json("PUT", values))).json() as Promise<object>;
    expect(await put({ host: "ghcr.io", username: "you" })).toMatchObject({ registry: { hasPassword: true } });
    expect(await put({ host: "quay.io", username: "you" })).toMatchObject({ registry: { hasPassword: false } });
  });

  test("image settings and overview", async () => {
    const { id } = db.insert(servers).values({ name: "nas" }).returning().get();
    const digest = `sha256:${"a".repeat(64)}`;
    const service = { project: "web", service: "app", container: "app", replicas: 1, state: "running" };
    const image = { image: "registry.invalid/app:1.0", imageId: digest, digests: [digest], labels: {}, env: {} };
    saveInventory(id, { dockerVersion: "29", error: "", items: [{ ...service, ...image, createdAt: "" }] });

    const app = listImages(id)[0]!.id;
    expect((await imageRoutes.request(`/${app}/settings`, json("PATCH", { ignored: true }))).status).toBe(200);
    expect((await imageRoutes.request("/x/settings", json("PATCH", { ignored: true }))).status).toBe(404);
    const list = (await (await imageRoutes.request("/")).json()) as { images: { status: string }[] };
    expect(list.images).toMatchObject([{ status: "ignored", serverName: "nas" }]);

    const overview = (await (await overviewRoutes.request("/")).json()) as { history: unknown[] };
    expect(overview).toMatchObject({ counts: { services: 1, projects: 1 }, updates: [], waiting: { count: 0 } });
    expect(overview.history.length).toBe(30);

    const key = listImages(id)[0]!.imageKey!;
    const newer = { digest: `sha256:${"b".repeat(64)}`, digestSince: new Date(), checkedAt: new Date() };
    db.update(images).set(newer).where(eq(images.key, key)).run();
    await imageRoutes.request(`/${app}/settings`, json("PATCH", { ignored: false, minAgeMinutes: 60 }));
    const readyAt = new Date(newer.digestSince.getTime() + 60 * 60_000).toISOString();
    expect(await (await overviewRoutes.request("/")).json()).toMatchObject({
      updates: [],
      waiting: { count: 1, readyAt },
    });
  });

  test("events of a server include those about several servers", async () => {
    const event = { type: "update_available", severity: "info", message: "" };
    db.delete(events).run();
    db.insert(events)
      .values([
        { ...event, title: "both", data: { serverIds: ["a", "b"] } },
        { ...event, title: "other", data: { serverIds: ["b"] } },
        { ...event, title: "none", data: {} },
      ])
      .run();
    const { items } = (await (await eventRoutes.request("/?serverId=a")).json()) as { items: { title: string }[] };
    expect(items.map(({ title }) => title)).toEqual(["both"]);
  });

  test("excluded services disappear and stay away", async () => {
    const { id } = db.insert(servers).values({ name: "vps" }).returning().get();
    const digest = `sha256:${"a".repeat(64)}`;
    const item = (project: string, container: string, image: string) => ({
      ...{ project, service: container, container, image, replicas: 1, state: "running" },
      ...{ imageId: digest, digests: [digest], labels: {}, env: {}, createdAt: "" },
    });
    const report = () =>
      saveInventory(id, {
        dockerVersion: "29",
        error: "",
        items: [
          item("source", "coolify-db", "registry.invalid/postgres:15"),
          item("shop", "db", "registry.invalid/postgres:15"),
          item("shop", "app", "registry.invalid/app:1"),
        ],
      });
    const shown = async () => {
      const { images: list } = (await (await imageRoutes.request("/")).json()) as { images: { container: string }[] };
      return list.map((image) => image.container);
    };
    report();
    expect((await shown()).length).toBe(3);
    await serverRoutes.request(`/${id}/exclude`, json("POST", { containers: ["coolify-*"] }));
    expect(await shown()).toEqual(["app", "db"]);
    report();
    expect(await shown()).toEqual(["app", "db"]);

    // Saving only the name keeps the exclusions, an empty list removes them.
    await serverRoutes.request(`/${id}`, json("PATCH", { name: "vps2" }));
    report();
    expect(await shown()).toEqual(["app", "db"]);
    await serverRoutes.request(`/${id}`, json("PATCH", { name: "vps2", excludedContainers: [] }));
    report();
    expect((await shown()).length).toBe(3);
  });
});

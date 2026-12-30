import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Hono } from "hono";
import { emitEvent } from "../src/server/events";
import { logFailures } from "../src/server/http/failures";
import { logBuffer, type LogEntry } from "../src/server/log-buffer";
import { logRoutes } from "../src/server/routes/logs";

type Page = { entries: LogEntry[]; total: number; page: number; pages: number; lastId: number };

const push = (msg: string) =>
  logBuffer.push({ time: new Date().toISOString(), level: "info", scope: "test", msg, fields: {} });
const get = async (query: string) => (await (await logRoutes.request(`/?${query}`)).json()) as Page;
const messages = ({ entries }: Page) => entries.map(({ msg }) => msg);

describe("logs", () => {
  const level = process.env.LOG_LEVEL;
  let silent: { mockRestore(): void }[] = [];

  beforeEach(() => {
    logBuffer.clear();
    process.env.LOG_LEVEL = "info";
    silent = [spyOn(console, "log").mockImplementation(() => {}), spyOn(console, "error").mockImplementation(() => {})];
  });
  afterEach(() => {
    process.env.LOG_LEVEL = level;
    for (const spy of silent) spy.mockRestore();
  });

  test("are listed in pages, newest first", async () => {
    for (let i = 1; i <= 5; i++) push(`m${i}`);
    const first = await get("page=1&pageSize=2");
    expect(first).toMatchObject({ total: 5, page: 1, pages: 3 });
    expect(messages(first)).toEqual(["m5", "m4"]);
    expect(messages(await get("page=3&pageSize=2"))).toEqual(["m1"]);
    expect(await get("page=9&pageSize=2")).toMatchObject({ page: 3 });
    expect(messages(await get(""))).toHaveLength(5);
  });

  test("keep their pages while paused", async () => {
    for (let i = 1; i <= 3; i++) push(`m${i}`);
    const { lastId } = await get("page=1&pageSize=2");
    push("m4");
    expect(messages(await get(`page=1&pageSize=2&until=${lastId}`))).toEqual(["m3", "m2"]);
  });

  test("have the level of an event's severity", () => {
    emitEvent({ type: "backup_failed", title: "t", message: "failed" });
    emitEvent({ type: "image_check_failed", title: "t", message: "warned" });
    emitEvent({ type: "docker_recovered", title: "t", message: "fine" });
    expect(logBuffer.query().map((entry) => entry.level)).toEqual(["error", "warn", "info"]);
  });

  test("have requests that failed, without their query", async () => {
    const app = new Hono();
    app.use("*", logFailures);
    app.get("/broken", () => {
      throw new Error("broken");
    });
    app.get("/refused", (c) => c.json({ error: "no answer" }, 502));
    app.get("/missing", (c) => c.json({ error: "not found" }, 404));
    expect((await app.request("/broken?key=secret")).status).toBe(500);
    expect(await (await app.request("/refused")).json()).toEqual({ error: "no answer" });
    await app.request("/missing");
    const [broken, refused, ...others] = logBuffer.query();
    expect(broken).toMatchObject({ level: "error", fields: { path: "/broken", error: { message: "broken" } } });
    expect(refused).toMatchObject({ level: "warn", fields: { status: 502, error: "no answer" } });
    expect(others).toHaveLength(0);
  });
});

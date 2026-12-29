import { describe, expect, test } from "bun:test";
import { backoffMs, channelMatches } from "../src/server/notify/dispatcher";
import { mergeConfig, publicConfig, type ChannelRow } from "../src/server/notify/channels";

function channel(partial: Partial<ChannelRow>): ChannelRow {
  return {
    id: "c",
    name: "c",
    type: "ntfy",
    configEnc: "",
    enabled: true,
    events: ["update_available"],
    serverIds: null,
    titleTemplate: null,
    bodyTemplate: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...partial,
  };
}

describe("channel filters", () => {
  const event = { type: "update_available", serverId: "s1" };

  test("match on event type and enabled state", () => {
    expect(channelMatches(channel({}), event)).toBe(true);
    expect(channelMatches(channel({ enabled: false }), event)).toBe(false);
    expect(channelMatches(channel({ events: ["image_updated"] }), event)).toBe(false);
  });

  test("the server filter only applies to events of a server", () => {
    expect(channelMatches(channel({ serverIds: ["s1"] }), event)).toBe(true);
    expect(channelMatches(channel({ serverIds: ["s2"] }), event)).toBe(false);
    const login = { type: "login", serverId: null };
    expect(channelMatches(channel({ events: ["login"], serverIds: ["s1"] }), login)).toBe(true);
  });

  test("a grouped agent update matches a server filter on any of its servers", () => {
    const grouped = { type: "agent_updated", serverId: null, data: { serverIds: ["s1", "s2"] } };
    const events = ["agent_updated"];
    expect(channelMatches(channel({ events, serverIds: ["s2"] }), grouped)).toBe(true);
    expect(channelMatches(channel({ events, serverIds: ["s3"] }), grouped)).toBe(false);
  });

  test("an event is left out where the channel gets the one that covers it", () => {
    const covered = { type: "agent_updated", serverId: "s1", data: { coveredBy: "image_updated" } };
    expect(channelMatches(channel({ events: ["agent_updated"] }), covered)).toBe(true);
    expect(channelMatches(channel({ events: ["agent_updated", "image_updated"] }), covered)).toBe(false);
    const binary = { type: "agent_updated", serverId: "s1", data: {} };
    expect(channelMatches(channel({ events: ["agent_updated", "image_updated"] }), binary)).toBe(true);
  });
});

describe("retry backoff", () => {
  test("doubles and caps at 30 minutes", () => {
    expect(backoffMs(1)).toBe(30_000);
    expect(backoffMs(2)).toBe(60_000);
    expect(backoffMs(3)).toBe(120_000);
    expect(backoffMs(20)).toBe(30 * 60_000);
  });
});

describe("channel config", () => {
  test("keeps stored secrets when the field is left empty", () => {
    const stored = { serverUrl: "https://ntfy.sh", topic: "t", token: "secret", priority: "auto" };
    const { config, errors } = mergeConfig("ntfy", { serverUrl: "https://ntfy.sh", topic: "t2", token: "" }, stored);
    expect(errors).toEqual([]);
    expect(config).toMatchObject({ topic: "t2", token: "secret" });
  });

  test("validates required fields and urls", () => {
    expect(mergeConfig("gotify", { serverUrl: "gotify.lan" }).errors).toEqual([
      "Server URL must start with http:// or https://",
      "App token is required",
    ]);
  });

  test("never exposes secret values", () => {
    const view = publicConfig("telegram", { botToken: "123:abc", chatId: "42" });
    expect(view.values).toEqual({ chatId: "42" });
    expect(view.secretsSet).toEqual({ botToken: true });
  });
});

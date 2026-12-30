import { describe, expect, spyOn, test } from "bun:test";
import { logBuffer } from "../src/server/log-buffer";
import { createLogger } from "../src/server/logger";
import { appSettingsSchema, getSettings, updateSettings } from "../src/server/settings";
import { patchSchema } from "../src/server/routes/util";

describe("settings", () => {
  test("defaults", () => {
    expect(getSettings().agentUpdateCheckMinutes).toBe(15);
    expect(getSettings()).toMatchObject({ imageCheckMinutes: 360, tagPolicy: "major", minAgeMinutes: 1440, groupUpdates: true });
    expect(getSettings().time.timezone).toBeNull();
  });

  test("patch keeps fields that were not sent", () => {
    updateSettings({ imageCheckMinutes: 60 });
    const patch = patchSchema(appSettingsSchema).parse({ eventRetentionDays: 30 });
    const next = updateSettings(patch);
    expect(next.imageCheckMinutes).toBe(60);
    expect(next.eventRetentionDays).toBe(30);
  });

  test("the log level applies at once, and null goes back to the environment", () => {
    const silent = spyOn(console, "log").mockImplementation(() => {});
    const before = logBuffer.lastId;
    const log = createLogger("test.level");
    try {
      log.debug("hidden");
      updateSettings({ logLevel: "debug" });
      log.debug("shown");
    } finally {
      updateSettings({ logLevel: null });
      silent.mockRestore();
    }
    log.debug("hidden again");
    expect(logBuffer.query({ after: before, scope: "test.level" }).map(({ msg }) => msg)).toEqual(["shown"]);
  });

  test("rejects unknown timezones", () => {
    const time = { timezone: "Mars/Base", timeFormat: "auto", timeStyle: "relative" } as const;
    expect(() => updateSettings({ time })).toThrow();
  });
});

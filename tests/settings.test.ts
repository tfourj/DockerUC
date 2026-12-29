import { describe, expect, test } from "bun:test";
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

  test("rejects unknown timezones", () => {
    const time = { timezone: "Mars/Base", timeFormat: "auto", timeStyle: "relative" } as const;
    expect(() => updateSettings({ time })).toThrow();
  });
});

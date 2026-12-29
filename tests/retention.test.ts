import { describe, expect, test } from "bun:test";
import { dailyTimes } from "../src/server/backups/clock";
import { keptBackups } from "../src/server/backups/retention";

const NONE = { keepLast: 0, keepDaily: 0, keepWeekly: 0, keepMonthly: 0 };
const at = (...times: string[]) => times.map((time) => ({ id: time, createdAt: new Date(time) }));
const kept = (times: string[], rules: Partial<typeof NONE>, zone = "UTC") => {
  return [...keptBackups(at(...times), { ...NONE, ...rules }, zone)].sort();
};

describe("retention", () => {
  const daily = Array.from({ length: 400 }, (_, i) => new Date(Date.UTC(2026, 11, 28, 3) - i * 86_400_000).toISOString());

  test("each rule keeps the newest backup of a period", () => {
    const times = ["2026-12-28T03:00:00Z", "2026-12-28T15:00:00Z", "2026-12-27T03:00:00Z", "2026-11-30T03:00:00Z"];
    expect(kept(times, { keepLast: 1 })).toEqual([times[1]!]);
    expect(kept(times, { keepDaily: 2 })).toEqual([times[2]!, times[1]!]);
    // 27 December is a Sunday, so it ends the week before.
    expect(kept(times, { keepWeekly: 2 })).toEqual([times[2]!, times[1]!]);
    expect(kept(times, { keepMonthly: 5 })).toEqual([times[3]!, times[1]!]);
  });

  test("rules overlap instead of adding up", () => {
    const ids = kept(daily, { keepLast: 5, keepDaily: 30, keepWeekly: 8, keepMonthly: 5 });
    expect(ids).toHaveLength(35);
    // The end of August is the fifth month.
    expect(ids[0]).toStartWith("2026-08-31");
  });

  test("a pause removes nothing", () => {
    expect(kept(["2026-12-28T03:00:00Z", "2025-01-01T03:00:00Z"], { keepDaily: 2 })).toHaveLength(2);
  });

  test("days follow the timezone", () => {
    const times = ["2026-12-27T22:30:00Z", "2026-12-27T23:30:00Z"];
    expect(kept(times, { keepDaily: 5 })).toHaveLength(1);
    expect(kept(times, { keepDaily: 5 }, "Europe/Berlin")).toHaveLength(2);
  });
});

describe("daily times", () => {
  const times = (time: string, zone: string, now: string) => {
    const { last, next } = dailyTimes(time, zone, Date.parse(now));
    return [last, next].map((value) => new Date(value).toISOString().slice(0, 16));
  };

  test("are found around now", () => {
    expect(times("03:17", "UTC", "2026-12-28T03:16:59Z")).toEqual(["2026-12-27T03:17", "2026-12-28T03:17"]);
    expect(times("03:17", "UTC", "2026-12-28T03:17:00Z")).toEqual(["2026-12-28T03:17", "2026-12-29T03:17"]);
    expect(times("00:30", "Asia/Tokyo", "2026-12-28T12:00:00Z")).toEqual(["2026-12-27T15:30", "2026-12-28T15:30"]);
  });

  test("follow a change of the clocks", () => {
    expect(times("04:00", "Europe/Berlin", "2026-03-28T12:00:00Z")).toEqual(["2026-03-28T03:00", "2026-03-29T02:00"]);
    expect(times("04:00", "Europe/Berlin", "2026-10-24T12:00:00Z")).toEqual(["2026-10-24T02:00", "2026-10-25T03:00"]);
    // 02:30 is skipped that night, and still gives one run.
    const [last, next] = times("02:30", "Europe/Berlin", "2026-03-29T12:00:00Z");
    expect(last).toStartWith("2026-03-29");
    expect(next).toBe("2026-03-30T00:30");
  });
});

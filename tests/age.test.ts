import { describe, expect, test } from "bun:test";
import { ageLabel, ageUnit } from "../src/shared/images";

describe("minimum age", () => {
  test("reads in the largest whole unit", () => {
    expect([0, 1, 90, 60, 720, 1440, 10_080].map(ageLabel)).toEqual([
      "None",
      "1 minute",
      "90 minutes",
      "1 hour",
      "12 hours",
      "1 day",
      "7 days",
    ]);
    expect(ageUnit(0)).toBe("days");
  });
});

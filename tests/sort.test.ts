import { describe, expect, test } from "bun:test";
import { updatesFirst } from "../src/shared/sort";

describe("order of services", () => {
  test("updates come first, with their projects kept together", () => {
    const services = [
      { project: "a", service: "1", status: "current" },
      { project: "b", service: "1", status: "suggestion" },
      { project: "b", service: "2", status: "update" },
      { project: "c", service: "1", status: "ignored" },
      { project: "d", service: "1", status: "update" },
      { project: "", service: "1", status: "waiting" },
      { project: "", service: "2", status: "update" },
    ];
    const order = updatesFirst(services).map(({ project, service }) => project + service);
    expect(order).toEqual(["b2", "b1", "d1", "2", "1", "a1", "c1"]);
    expect(updatesFirst([])).toEqual([]);
  });
});

import { describe, expect, test } from "bun:test";
import { COOLIFY_EXCLUSIONS, imagePattern, isExcluded, matchesPattern } from "../src/shared/exclude";

const service = (container: string, image: string, project = "source") => {
  return { project, service: container, container, image };
};

describe("exclusions", () => {
  test("patterns", () => {
    const yes = [["a", "A"], ["a*", "abc"], ["*c", "abc"], ["a*c", "abc"], ["*", "x"], ["a**b", "ab"], ["*b*", "abc"]];
    const no = [["a", "ab"], ["ab*ba", "aba"], ["a*d", "abc"], ["b*", "abc"], ["a.c", "abc"]];
    for (const [pattern, value] of yes) expect(matchesPattern(pattern!, value!)).toBe(true);
    for (const [pattern, value] of no) expect(matchesPattern(pattern!, value!)).toBe(false);
  });

  test("images with and without tag or host", () => {
    const excluded = (pattern: string, image: string) =>
      isExcluded(service("x", image), { excludedImages: [pattern], excludedContainers: [] });
    expect(excluded("nginx", "nginx:1.27")).toBe(true);
    expect(excluded("docker.io/library/nginx", "nginx")).toBe(true);
    expect(excluded("nginx:1.27", "nginx:1.28")).toBe(false);
    expect(excluded("nginx", "ghcr.io/owner/nginx")).toBe(false);
    expect(excluded("ghcr.io/owner/*", "ghcr.io/owner/app:v1")).toBe(true);
  });

  test("Coolify's own containers, not the ones it deploys", () => {
    const own = [
      ["coolify", "docker.io/coollabsio/coolify:4"],
      ["coolify-db", "postgres:15-alpine"],
      ["coolify-proxy", "traefik:v3.6"],
      ["renamed", "ghcr.io/coollabsio/sentinel:0.0.18"],
    ];
    for (const [name, image] of own) expect(isExcluded(service(name!, image!), COOLIFY_EXCLUSIONS)).toBe(true);
    expect(isExcluded(service("db-abc123", "postgres:15-alpine", "abc123"), COOLIFY_EXCLUSIONS)).toBe(false);
  });

  test("suggested image pattern covers every tag", () => {
    expect(imagePattern("nginx:1.27")).toBe("nginx");
    expect(imagePattern("ghcr.io/owner/app:v1")).toBe("ghcr.io/owner/app");
  });
});

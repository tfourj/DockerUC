import { describe, expect, test } from "bun:test";
import {
  describeUpdate,
  evaluateImage,
  imageKey,
  imageVersion,
  newestTag,
  parseImageRef,
  parseTag,
  registryUrl,
  type RemoteImage,
} from "../src/shared/images";

const DIGEST = `sha256:${"a".repeat(64)}`;
const NEWER = `sha256:${"b".repeat(64)}`;

describe("image references", () => {
  const key = (name: string) => {
    const ref = parseImageRef(name);
    return ref && imageKey(ref);
  };

  test("fills in Docker Hub and latest", () => {
    expect(key("nginx")).toBe("docker.io/library/nginx:latest");
    expect(key("grafana/grafana:11.2.0")).toBe("docker.io/grafana/grafana:11.2.0");
    expect(key("index.docker.io/library/redis:7")).toBe("docker.io/library/redis:7");
  });

  test("keeps other registries, ports and nested paths", () => {
    expect(key("ghcr.io/owner/app:v2")).toBe("ghcr.io/owner/app:v2");
    expect(key("localhost:5000/a/b/c")).toBe("localhost:5000/a/b/c:latest");
  });

  test("a digest keeps its tag, or has none to follow", () => {
    expect(parseImageRef(`nginx:1.27@${DIGEST}`)).toMatchObject({ tag: "1.27", digest: DIGEST });
    expect(key(`nginx@${DIGEST}`)).toBeNull();
  });

  test("rejects image ids and invalid names", () => {
    for (const name of [DIGEST, "a".repeat(64), "", "Nginx", "nginx:", "nginx@sha256:1", "../etc", "a b"]) {
      expect(parseImageRef(name)).toBeNull();
    }
  });

  test("links to known registries only", () => {
    expect(registryUrl(parseImageRef("nginx")!)).toBe("https://hub.docker.com/_/nginx");
    expect(registryUrl(parseImageRef("registry.lan/app")!)).toBeNull();
  });
});

describe("version tags", () => {
  test("knows versions from names, dates and commits", () => {
    expect(parseTag("v1.2.3-alpine3.20")?.parts).toEqual([1, 2, 3]);
    for (const tag of ["latest", "stable", "sha-1234567", "main", "1.2-0a1b2c3d4e"]) expect(parseTag(tag)).toBeNull();
  });

  const tags = ["1.27.3", "1.27.4", "1.29.0", "2.0.0", "2.0.0-rc1", "1.30", "1.29.0-alpine", "20250101", "latest"];

  test("finds the newest tag of the same shape within the policy", () => {
    expect(newestTag("1.27.3", tags, "major")).toBe("2.0.0");
    expect(newestTag("1.27.3", tags, "minor")).toBe("1.29.0");
    expect(newestTag("1.27.3", tags, "patch")).toBe("1.27.4");
    expect(newestTag("1.27.3", tags, "digest")).toBeNull();
    expect(newestTag("2.0.0", tags, "major")).toBeNull();
    expect(newestTag("1.27.3-alpine", tags, "major")).toBe("1.29.0-alpine");
    expect(newestTag("16", ["17", "20250101", "16.4"], "major")).toBe("17");
    expect(newestTag("latest", tags, "major")).toBeNull();
  });
});

describe("version of an image", () => {
  const meta = (labels = {}, env = {}) => ({ labels, env });

  test("prefers the label, then the environment, then the tag", () => {
    const label = { "org.opencontainers.image.version": "10.10.3" };
    expect(imageVersion("jellyfin/jellyfin", "latest", meta(label))).toBe("10.10.3");
    expect(imageVersion("library/nginx", "latest", meta({}, { NGINX_VERSION: "1.29.0" }))).toBe("1.29.0");
    expect(imageVersion("library/postgres", "16", meta({}, { PG_VERSION: "16.4-1.pgdg120+1" }))).toBe("16.4");
    expect(imageVersion("owner/app", "v2.1", meta())).toBe("v2.1");
    expect(imageVersion("owner/app", "latest", meta())).toBeNull();
  });

  test("ignores the version label inherited from Ubuntu", () => {
    const labels = { "org.opencontainers.image.version": "24.04", "org.opencontainers.image.ref.name": "ubuntu" };
    expect(imageVersion("owner/app", "latest", meta(labels))).toBeNull();
    expect(imageVersion("library/ubuntu", "24.04", meta(labels))).toBe("24.04");
  });
});

describe("update decision", () => {
  const installed = { image: "nginx:1.27.3", tag: "1.27.3", digests: [DIGEST], version: "1.27.3" };
  const remote: RemoteImage = {
    digest: DIGEST,
    version: "1.27.3",
    newestTag: null,
    error: null,
    checkedAt: new Date(),
    ignored: false,
    skippedTarget: null,
  };

  test("current, newer tag and rebuilt tag", () => {
    expect(evaluateImage(installed, remote).status).toBe("current");
    const tag = evaluateImage(installed, { ...remote, newestTag: "1.29.0" });
    expect(tag).toMatchObject({ status: "update", level: "minor", latest: "1.29.0", target: "tag:1.29.0" });
    const rebuild = evaluateImage(installed, { ...remote, digest: NEWER });
    expect(rebuild).toMatchObject({ status: "update", level: "rebuild", target: NEWER });
    expect(describeUpdate(tag)).toBe("1.27.3 → 1.29.0");
    expect(describeUpdate(rebuild)).toBe("1.27.3, new build");
  });

  test("a skipped update stays quiet until the next one", () => {
    const skipped = { ...remote, newestTag: "1.29.0", skippedTarget: "tag:1.29.0" };
    expect(evaluateImage(installed, skipped).status).toBe("skipped");
    expect(evaluateImage(installed, { ...skipped, newestTag: "1.29.1" }).status).toBe("update");
  });

  test("images without anything to compare", () => {
    expect(evaluateImage({ ...installed, digests: [] }, remote).status).toBe("local");
    expect(evaluateImage({ ...installed, image: `nginx@${DIGEST}`, tag: null }, null).status).toBe("pinned");
    expect(evaluateImage(installed, null).status).toBe("unknown");
    expect(evaluateImage(installed, { ...remote, ignored: true, digest: NEWER }).status).toBe("ignored");
    expect(evaluateImage(installed, { ...remote, digest: null, error: "x" }).status).toBe("error");
  });
});

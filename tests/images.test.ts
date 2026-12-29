import { describe, expect, test } from "bun:test";
import {
  describeUpdate,
  evaluateImage,
  imageKey,
  imageVersion,
  isPrerelease,
  newerBuilds,
  newestTag,
  parseImageRef,
  parseTag,
  registryUrl,
  versionTagsFor,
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

describe("pre-releases", () => {
  const tags = ["1.28.4", "1.29.0-rc.0", "1.29.0-rc.1", "1.29.0-beta.3", "1.29.0-rc.2-ee", "1.28.5-alpine"];

  test("are only offered when asked for or already running one", () => {
    expect(newestTag("1.28.3", tags, "major")).toBe("1.28.4");
    expect(newestTag("1.28.3", tags, "major", true)).toBe("1.29.0-rc.1");
    expect(newestTag("1.29.0-beta.3", tags, "major")).toBe("1.29.0-rc.1");
    expect(newestTag("1.29.0-rc.1", tags, "major")).toBeNull();
    expect(newestTag("1.29.0-rc.1", [...tags, "1.29.0"], "major")).toBe("1.29.0");
  });

  test("are told apart from variants", () => {
    for (const version of ["1.29.0-rc.0", "1.2.0rc1", "v2-beta", "nightly"]) expect(isPrerelease(version)).toBe(true);
    for (const version of ["1.29.0", "1.29-alpine", "1.2.3-perl", null]) expect(isPrerelease(version)).toBe(false);
  });

  test("version tags that can be the same image as latest", () => {
    const all = ["1", "1.29", "1.29.0", "1.29.0-rc.0", "1.28.4", "1.29.0-alpine", "ee-1.29.0", "v1.30.0", "latest"];
    expect(versionTagsFor("latest", all, 4)).toEqual(["v1.30.0", "1.29.0", "1.29", "1.29.0-rc.0"]);
    expect(versionTagsFor("latest-alpine", all, 4)).toEqual(["1.29.0-alpine"]);
    expect(versionTagsFor("ee-latest", all, 4)).toEqual(["ee-1.29.0"]);
    expect(versionTagsFor("main", all, 4)).toEqual([]);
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

const tags = (tag: string, since: Date | null = null) => [{ tag, since: since && since.getTime() }];

describe("update decision", () => {
  const installed = { image: "nginx:1.27.3", tag: "1.27.3", digests: [DIGEST], version: "1.27.3" };
  const remote: RemoteImage = {
    digest: DIGEST,
    version: "1.27.3",
    builds: [],
    minors: [],
    majors: [],
    failing: false,
    checkedAt: new Date(),
    ignored: false,
    skipped: [],
    prereleases: false,
    digestSince: null,
    minAgeMinutes: 1440,
  };

  test("current, newer tag and rebuilt tag", () => {
    expect(evaluateImage(installed, remote).status).toBe("current");
    const tag = evaluateImage(installed, { ...remote, minors: tags("1.29.0") });
    expect(tag).toMatchObject({ status: "suggestion", level: "minor", latest: "1.29.0", target: "tag:1.29.0" });
    const rebuild = evaluateImage(installed, { ...remote, digest: NEWER });
    expect(rebuild).toMatchObject({ status: "update", level: "rebuild", target: NEWER });
    expect(describeUpdate(tag)).toBe("1.27.3 → 1.29.0");
    expect(describeUpdate(rebuild)).toBe("1.27.3, new build");
  });

  test("a skipped update stays quiet until the next one", () => {
    const skipped = { ...remote, minors: tags("1.29.0"), skipped: ["tag:1.29.0"] };
    expect(evaluateImage(installed, skipped).status).toBe("skipped");
    expect(evaluateImage(installed, { ...skipped, minors: tags("1.29.1") }).status).toBe("suggestion");
  });

  test("an update waits until it is old enough", () => {
    const now = Date.now();
    const hoursAgo = (hours: number) => new Date(now - hours * 3600_000);
    const tag = { ...remote, minors: tags("1.29.0", hoursAgo(20)) };
    const waiting = evaluateImage(installed, tag, now);
    expect(waiting).toMatchObject({ status: "waiting", latest: "1.29.0", readyAt: new Date(now + 4 * 3600_000) });
    expect(evaluateImage(installed, { ...tag, minors: tags("1.29.0", hoursAgo(25)) }, now).status).toBe("suggestion");
    expect(evaluateImage(installed, { ...tag, minAgeMinutes: 0 }, now).status).toBe("suggestion");
    const rebuild = { ...remote, digest: NEWER, digestSince: hoursAgo(1) };
    expect(evaluateImage(installed, rebuild, now).status).toBe("waiting");
  });

  test("latest pointing at a pre-release is held back", () => {
    const latest = { image: "app", tag: "latest", digests: [DIGEST], version: "1.28.4" };
    const rc = { ...remote, digest: NEWER, version: "1.29.0-rc.0" };
    expect(evaluateImage(latest, rc)).toMatchObject({ status: "prerelease", latest: "1.29.0-rc.0" });
    expect(evaluateImage(latest, { ...rc, prereleases: true }).status).toBe("update");
    expect(evaluateImage({ ...latest, version: "1.28.0-rc.1" }, rc).status).toBe("update");
    expect(evaluateImage({ ...latest, tag: "nightly" }, rc).status).toBe("update");
    expect(evaluateImage(latest, { ...rc, version: "1.29.0" }).status).toBe("update");
  });

  test("newer versions are only suggested and do not hide updates of the tag in use", () => {
    const forgejo = { image: "forgejo:15", tag: "15", digests: [DIGEST], version: "15.0.3" };
    const major = { ...remote, majors: tags("17") };
    const upToDate = evaluateImage(forgejo, major);
    expect(upToDate).toMatchObject({ status: "suggestion", level: "major", current: "15.0.3", latest: "17" });
    expect(newerBuilds(forgejo, upToDate.offers)).toEqual([]);

    const rebuilt = evaluateImage(forgejo, { ...major, digest: NEWER, version: "15.0.4" });
    expect(rebuilt).toMatchObject({ status: "update", level: "rebuild", current: "15.0.3", latest: "15.0.4" });
    expect(rebuilt.offers.map((offer) => offer.target)).toEqual([NEWER, "tag:17"]);
    expect(newerBuilds(forgejo, rebuilt.offers)).toEqual([{ digest: NEWER, latest: "15.0.4", ready: true }]);

    expect(evaluateImage(forgejo, { ...major, skipped: ["tag:17"] }).status).toBe("skipped");
    expect(evaluateImage(forgejo, { ...major, skipped: [NEWER], digest: NEWER }).status).toBe("suggestion");
    expect(evaluateImage(forgejo, { ...major, failing: true }).status).toBe("error");
    const young = { ...major, majors: tags("17", new Date()), minAgeMinutes: 1440 };
    expect(evaluateImage(forgejo, young).status).toBe("waiting");
    expect(evaluateImage(forgejo, { ...young, digest: NEWER }).status).toBe("update");
    const all = evaluateImage(installed, { ...major, minors: tags("1.29.0"), digest: NEWER });
    expect(all.offers.map((offer) => offer.level)).toEqual(["rebuild", "minor", "major"]);
    expect(all).toMatchObject({ status: "update", level: "rebuild" });
    const minor = evaluateImage(installed, { ...major, minors: tags("1.29.0") });
    expect(minor).toMatchObject({ status: "suggestion", level: "minor", latest: "1.29.0" });
  });

  describe("a tag that moves every day", () => {
    const now = Date.now();
    const ago = (hours: number) => now - hours * 3600_000;
    const sha = (char: string) => `sha256:${char.repeat(64)}`;
    const latest = { image: "app", tag: "latest", digests: [DIGEST], version: "1.0" };
    const build = (char: string, since: number, seen: number, version = `1.${char}`) => {
      return { digest: sha(char), version, createdAt: ago(since), since: ago(since), seenAt: ago(seen) };
    };
    /** "e" since 6 hours, before it "d" for a day, and so on until the installed one. */
    const daily: RemoteImage = {
      ...{ ...remote, digest: sha("e"), version: "1.e", digestSince: new Date(ago(6)) },
      builds: [build("d", 30, 8), build("c", 54, 32), { ...build("a", 78, 56), digest: DIGEST }],
    };
    const offered = (change: Partial<RemoteImage> = {}, from: object = {}) =>
      evaluateImage({ ...latest, ...from }, { ...daily, ...change }, now).offers.map((o) => [o.latest, o.status]);

    test("still updates, to the newest build that is old enough", () => {
      expect(evaluateImage(latest, daily, now)).toMatchObject({ status: "update", latest: "1.d", target: sha("d") });
      expect(offered()).toEqual([["1.d", "update"], ["1.e", "waiting"]]);
      // Once that one runs, only the next is left.
      expect(offered({}, { digests: [sha("d")] })).toEqual([["1.e", "waiting"]]);
      expect(offered({ minAgeMinutes: 0 })).toEqual([["1.e", "update"]]);
    });

    test("shows when the first one is ready while all wait", () => {
      const builds = [build("d", 20, 7), daily.builds[2]!];
      expect(offered({ builds })).toEqual([["1.d", "waiting"], ["1.e", "waiting"]]);
      expect(evaluateImage(latest, { ...daily, builds }, now).readyAt).toEqual(new Date(ago(-4)));
    });

    test("never falls back to a build that was replaced soon, or is gone", () => {
      const [, c, own] = daily.builds;
      expect(offered({ builds: [build("d", 30, 19), c!, own!] })).toEqual([["1.c", "update"], ["1.e", "waiting"]]);
      expect(offered({ builds: [build("d", 30, 18), own!] })).toEqual([["1.d", "update"], ["1.e", "waiting"]]);
      expect(offered({ builds: [{ ...daily.builds[0]!, gone: true }, own!] })).toEqual([["1.e", "waiting"]]);
    });

    test("never goes back to a build before the installed one", () => {
      const unseen = { digests: [sha("f")] };
      expect(offered({}, unseen)).toEqual([["1.e", "waiting"]]);
      expect(offered({}, { ...unseen, imageCreatedAt: new Date(ago(10)) })).toEqual([["1.e", "waiting"]]);
      const older = { ...unseen, imageCreatedAt: new Date(ago(100)) };
      expect(offered({}, older)).toEqual([["1.d", "update"], ["1.e", "waiting"]]);
    });

    test("skipping one leaves out those before it", () => {
      expect(offered({ skipped: [sha("e")] })).toEqual([["1.e", "skipped"]]);
      expect(offered({ skipped: [sha("d")] })).toEqual([["1.e", "waiting"], ["1.d", "skipped"]]);
    });

    test("a pre-release does not hide the stable build before it", () => {
      const rc = { version: "2.0.0-rc.1" };
      expect(offered(rc)).toEqual([["1.d", "update"], ["2.0.0-rc.1", "prerelease"]]);
      const builds = [build("d", 30, 8, "1.1.0-rc.1"), ...daily.builds.slice(1)];
      expect(offered({ builds })).toEqual([["1.c", "update"], ["1.e", "waiting"]]);
    });
  });

  test("a version that is too new does not hide the one before it", () => {
    const now = Date.now();
    const minors = [...tags("1.28.4", new Date(now)), ...tags("1.28.3", new Date(0)), ...tags("1.28.2", new Date(0))];
    const found = evaluateImage(installed, { ...remote, minors }, now);
    expect(found).toMatchObject({ status: "suggestion", latest: "1.28.3" });
    expect(found.offers.map((o) => [o.latest, o.status])).toEqual([["1.28.3", "update"], ["1.28.4", "waiting"]]);
  });

  test("images without anything to compare", () => {
    expect(evaluateImage({ ...installed, digests: [] }, remote).status).toBe("local");
    expect(evaluateImage({ ...installed, image: `nginx@${DIGEST}`, tag: null }, null).status).toBe("pinned");
    expect(evaluateImage(installed, null).status).toBe("unknown");
    expect(evaluateImage(installed, { ...remote, ignored: true, digest: NEWER }).status).toBe("ignored");
    expect(evaluateImage(installed, { ...remote, failing: true }).status).toBe("error");
    expect(evaluateImage(installed, { ...remote, digest: null }).status).toBe("unknown");
  });
});

import { describe, expect, test } from "bun:test";
import { parseChallenge, RegistryClient, type RegistryAuth } from "../src/server/registry/client";

type Call = { url: string; method: string; authorization: string | null };
type Handler = (call: Call) => Response;

function setup(handler: Handler, auth: Record<string, RegistryAuth> = {}) {
  const calls: Call[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    const headers = new Headers(init.headers);
    const call = { url: String(url), method: init.method ?? "GET", authorization: headers.get("authorization") };
    calls.push(call);
    return handler(call);
  }) as unknown as typeof fetch;
  return { calls, client: new RegistryClient((host) => auth[host] ?? null, fetcher) };
}

const repo = { registry: "ghcr.io", repository: "owner/app" };
const challenge = (realm: string) =>
  new Response(null, { status: 401, headers: { "www-authenticate": `Bearer realm="${realm}",service="ghcr.io"` } });
const signIn = { username: "me", password: "pass", insecure: false };

describe("registry client", () => {
  test("parses challenges", () => {
    expect(parseChallenge('Bearer realm="https://a/token",service="b",scope="repository:x:pull"')).toEqual({
      scheme: "bearer",
      params: { realm: "https://a/token", service: "b", scope: "repository:x:pull" },
    });
    expect(parseChallenge(null)).toBeNull();
  });

  test("a sign-in works only when the registry accepts it", async () => {
    const basic = `Basic ${btoa("me:pass")}`;
    const handler: Handler = ({ url, authorization }) => {
      if (url.startsWith("https://ghcr.io/token")) {
        return authorization === basic ? Response.json({ token: "t1" }) : new Response(null, { status: 403 });
      }
      return authorization === "Bearer t1" ? new Response() : challenge("https://ghcr.io/token");
    };
    const { client, calls } = setup(handler, { "ghcr.io": signIn });
    expect(await client.signIn("ghcr.io")).toBe(true);
    expect(calls.map(({ url }) => url)).toEqual([
      "https://ghcr.io/v2/",
      "https://ghcr.io/token?service=ghcr.io",
      "https://ghcr.io/v2/",
    ]);
    const wrong = setup(handler, { "ghcr.io": { ...signIn, password: "no" } }).client;
    expect(wrong.signIn("ghcr.io")).rejects.toThrow("wrong username or password");
    const refused = setup(() => new Response(null, { status: 401, headers: { "www-authenticate": "Basic" } }));
    expect(refused.client.signIn("ghcr.io")).rejects.toThrow("not supported");
    expect(await setup(() => new Response()).client.signIn("ghcr.io")).toBe(false);
    expect(setup(() => new Response(null, { status: 404 })).client.signIn("ghcr.io")).rejects.toThrow("HTTP 404");
  });

  test("gets a pull token once and sends the saved sign-in only for it", async () => {
    const handler: Handler = ({ url, authorization }) => {
      if (url.startsWith("https://ghcr.io/token")) return Response.json({ token: "t1" });
      if (authorization !== "Bearer t1") return challenge("https://ghcr.io/token");
      return new Response(null, { headers: { "docker-content-digest": "sha256:1" } });
    };
    const { client, calls } = setup(handler, { "ghcr.io": signIn });
    expect(await client.digest(repo, "v1")).toBe("sha256:1");
    expect(await client.digest(repo, "v2")).toBe("sha256:1");
    expect(calls.map((c) => c.authorization?.split(" ")[0] ?? null)).toEqual([null, "Basic", "Bearer", "Bearer"]);
    expect(new URL(calls[1]!.url).searchParams.get("scope")).toBe("repository:owner/app:pull");
  });

  test("never signs in over plain HTTP", async () => {
    const { client, calls } = setup(() => challenge("http://evil.example/token"), { "ghcr.io": signIn });
    expect(client.digest(repo, "v1")).rejects.toThrow("plain HTTP");
    expect(calls.length).toBe(1);
  });

  test("redirects do not carry the sign-in", async () => {
    const handler: Handler = ({ url, authorization }) => {
      if (url.includes("/token")) return Response.json({ token: "t1" });
      if (url.startsWith("https://cdn.example")) return Response.json({ config: { Env: ["APP_VERSION=1.2"] } });
      if (!authorization) return challenge("https://ghcr.io/token");
      if (url.includes("/blobs/")) return new Response(null, { status: 307, headers: { location: "https://cdn.example/x" } });
      return Response.json({ config: { digest: "sha256:c" } });
    };
    const { client, calls } = setup(handler);
    expect((await client.meta(repo, "sha256:1")).env).toEqual({ APP_VERSION: "1.2" });
    expect(calls.find((c) => c.url.startsWith("https://cdn.example"))!.authorization).toBeNull();
  });

  test("hashes the manifest when a registry leaves out its digest", async () => {
    const { client } = setup(({ method }) => new Response(method === "HEAD" ? null : "{}"));
    expect(await client.digest(repo, "v1")).toMatch(/^sha256:44136fa3/);
  });

  test("follows tag pages on the same registry only", async () => {
    const link = { link: '</v2/owner/app/tags/list?last=1.0&n=1000>; rel="next"' };
    const other = { link: '<https://evil.example/tags>; rel="next"' };
    const { client, calls } = setup(({ url }) =>
      url.includes("last=")
        ? Response.json({ tags: ["1.1"] }, { headers: other })
        : Response.json({ tags: ["1.0"] }, { headers: link }),
    );
    expect(await client.tags(repo)).toEqual(["1.0", "1.1"]);
    expect(calls.length).toBe(2);
  });

  test("uses the Docker Hub API host and plain HTTP only for registries set to it", async () => {
    const { client, calls } = setup(() => new Response(null, { headers: { "docker-content-digest": "sha256:1" } }), {
      "registry.lan:5000": { username: null, password: null, insecure: true },
    });
    await client.digest({ registry: "docker.io", repository: "library/nginx" }, "latest");
    await client.digest({ registry: "registry.lan:5000", repository: "app" }, "latest");
    expect(calls.map((c) => new URL(c.url).origin)).toEqual(["https://registry-1.docker.io", "http://registry.lan:5000"]);
  });

  test("states why a lookup failed", async () => {
    const fail = (status: number) => setup(() => new Response(null, { status })).client.digest(repo, "v1");
    expect(fail(404)).rejects.toThrow("owner/app:v1 not found");
    expect(fail(429)).rejects.toThrow("rate limit");
  });
});

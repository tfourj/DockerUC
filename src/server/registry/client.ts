import { createHash } from "node:crypto";
import type { ImageMeta, ImageRef } from "../../shared/images";
import { COMMIT, VERSION } from "../build-info";

/** Read-only client for the OCI distribution API (Docker Registry v2), as spoken by every common registry. */

const MANIFEST_TYPES = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

const TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_TAG_PAGES = 50;
const TOKEN_TTL_MS = 60_000;

export type RegistryAuth = { username: string | null; password: string | null; insecure: boolean };
type Repo = Pick<ImageRef, "registry" | "repository">;

export class RegistryError extends Error {
  constructor(message: string, public status = 0) {
    super(message);
  }
}

type Descriptor = { digest?: string; platform?: { os?: string; architecture?: string } };
type Manifest = { manifests?: Descriptor[]; config?: Descriptor };
type ImageConfig = { created?: string; config?: { Labels?: Record<string, string> | null; Env?: string[] | null } };

/** `Bearer realm="...",service="...",scope="..."` */
export function parseChallenge(header: string | null): { scheme: string; params: Record<string, string> } | null {
  const match = /^\s*(\w+)\s*(.*)$/s.exec(header ?? "");
  if (!match) return null;
  const params: Record<string, string> = {};
  for (const [, key, quoted, plain] of match[2]!.matchAll(/(\w+)=(?:"([^"]*)"|([^\s,]+))/g)) {
    params[key!.toLowerCase()] = quoted ?? plain ?? "";
  }
  return { scheme: match[1]!.toLowerCase(), params };
}

function statusError(status: number, what: string): RegistryError {
  if (status === 401 || status === 403) return new RegistryError(`access denied to ${what}`, status);
  if (status === 404) return new RegistryError(`${what} not found`, status);
  if (status === 429) return new RegistryError("rate limit reached, trying again at the next check", status);
  return new RegistryError(`registry returned HTTP ${status} for ${what}`, status);
}

async function readBody(res: Response): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  for (let part = await reader.read(); !part.done; part = await reader.read()) {
    size += part.value.length;
    if (size > MAX_BODY_BYTES) {
      await reader.cancel();
      throw new RegistryError("registry response is too large");
    }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks);
}

async function readJson<T>(res: Response): Promise<T> {
  try {
    return JSON.parse((await readBody(res)).toString("utf8")) as T;
  } catch (error) {
    if (error instanceof RegistryError) throw error;
    throw new RegistryError("registry sent an invalid response");
  }
}

export class RegistryClient {
  private tokens = new Map<string, { header: string; expiresAt: number }>();

  /** `authFor` returns the saved sign-in of a registry host, which is only ever used for that host. */
  constructor(private authFor: (registry: string) => RegistryAuth | null, private fetcher: typeof fetch = fetch) {}

  private baseUrl(registry: string): string {
    if (registry === "docker.io") return "https://registry-1.docker.io";
    return `${this.authFor(registry)?.insecure ? "http" : "https"}://${registry}`;
  }

  private async fetch(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetcher(url, {
        ...init,
        headers: { "User-Agent": `DockerUC/${COMMIT ?? VERSION}`, ...(init.headers as Record<string, string>) },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      const host = new URL(url).host;
      throw new RegistryError(timedOut ? `${host} did not answer in time` : `could not connect to ${host}`);
    }
  }

  private basicAuth(registry: string): string | null {
    const auth = this.authFor(registry);
    if (!auth?.password) return null;
    return `Basic ${Buffer.from(`${auth.username ?? ""}:${auth.password}`).toString("base64")}`;
  }

  /** Answers a 401 challenge with a token for pulling a repository, or with the saved sign-in. */
  private async authorize(registry: string, challengeHeader: string | null, repository?: string) {
    const challenge = parseChallenge(challengeHeader);
    const basic = this.basicAuth(registry);
    if (challenge?.scheme === "basic") return basic;
    if (challenge?.scheme !== "bearer" || !challenge.params.realm) return null;
    let url: URL;
    try {
      url = new URL(challenge.params.realm);
    } catch {
      throw new RegistryError("registry sent an invalid token address");
    }
    const insecure = this.authFor(registry)?.insecure ?? false;
    if (url.protocol !== "https:" && !(insecure && url.protocol === "http:")) {
      throw new RegistryError("registry asked for a sign-in over plain HTTP");
    }
    if (challenge.params.service) url.searchParams.set("service", challenge.params.service);
    if (repository) url.searchParams.set("scope", `repository:${repository}:pull`);
    // Never follow a redirect with the saved password.
    const res = await this.fetch(url.href, { redirect: "manual", headers: basic ? { Authorization: basic } : {} });
    if (!res.ok) throw statusError(res.status, repository ?? registry);
    const body = await readJson<{ token?: string; access_token?: string }>(res);
    const token = body.token ?? body.access_token;
    return token ? `Bearer ${token}` : null;
  }

  private async request(repo: Repo, url: string, init: { method?: string; accept?: string } = {}): Promise<Response> {
    const key = `${repo.registry}/${repo.repository}`;
    const send = (authorization: string | null) =>
      this.fetch(url, {
        method: init.method ?? "GET",
        // Blobs redirect to a storage host, which must not see the registry token.
        redirect: "manual",
        headers: {
          ...(init.accept ? { Accept: init.accept } : {}),
          ...(authorization ? { Authorization: authorization } : {}),
        },
      });
    const cached = this.tokens.get(key);
    let res = await send(cached && cached.expiresAt > Date.now() ? cached.header : null);
    if (res.status === 401) {
      const header = await this.authorize(repo.registry, res.headers.get("www-authenticate"), repo.repository);
      if (header) {
        this.tokens.set(key, { header, expiresAt: Date.now() + TOKEN_TTL_MS });
        res = await send(header);
      }
    }
    for (let hops = 0; res.status >= 300 && res.status < 400; hops++) {
      const location = res.headers.get("location");
      if (!location || hops >= 5) throw new RegistryError("registry sent an invalid redirect");
      const next = new URL(location, url);
      if (url.startsWith("https:") && next.protocol !== "https:") {
        throw new RegistryError("registry redirected to plain HTTP");
      }
      res = await this.fetch(next.href, { redirect: "manual", headers: init.accept ? { Accept: init.accept } : {} });
    }
    return res;
  }

  /**
   * Signs in like `docker login` does, and throws when the registry refuses. False when it does not ask for a
   * sign-in, so that nothing is known about the password.
   */
  async signIn(registry: string): Promise<boolean> {
    const url = `${this.baseUrl(registry)}/v2/`;
    const get = (headers: Record<string, string>) => this.fetch(url, { redirect: "manual", headers });
    const first = await get({});
    if (first.ok) return false;
    if (first.status !== 401) throw new RegistryError(`${registry} returned HTTP ${first.status}`, first.status);
    try {
      const authorization = await this.authorize(registry, first.headers.get("www-authenticate"));
      if (!authorization) throw new RegistryError(`${registry} asks for a sign-in that is not supported`);
      const res = await get({ Authorization: authorization });
      if (!res.ok) throw statusError(res.status, registry);
      return true;
    } catch (error) {
      const status = error instanceof RegistryError ? error.status : 0;
      if (status === 401 || status === 403) throw new RegistryError("wrong username or password", status);
      if (status === 429) throw new RegistryError(`${registry} allows no more attempts for now`, status);
      throw error;
    }
  }

  private repoUrl(repo: Repo, path: string): string {
    return `${this.baseUrl(repo.registry)}/v2/${repo.repository}/${path}`;
  }

  /** Digest a tag points at. A HEAD request, which Docker Hub does not count as a pull. */
  async digest(repo: Repo, tag: string): Promise<string> {
    const what = `${repo.repository}:${tag}`;
    const url = this.repoUrl(repo, `manifests/${tag}`);
    const head = await this.request(repo, url, { method: "HEAD", accept: MANIFEST_TYPES });
    const digest = head.headers.get("docker-content-digest");
    if (head.ok && digest) return digest;
    if (!head.ok && head.status !== 405) throw statusError(head.status, what);
    // Some registries leave out the header. The digest is the hash of the manifest itself.
    const res = await this.request(repo, url, { accept: MANIFEST_TYPES });
    if (!res.ok) throw statusError(res.status, what);
    return `sha256:${createHash("sha256").update(await readBody(res)).digest("hex")}`;
  }

  private async manifest(repo: Repo, reference: string): Promise<Manifest> {
    const res = await this.request(repo, this.repoUrl(repo, `manifests/${reference}`), { accept: MANIFEST_TYPES });
    if (!res.ok) throw statusError(res.status, `${repo.repository}@${reference}`);
    return readJson<Manifest>(res);
  }

  /** Labels, environment and build date of an image. For a multi-platform image, those of linux/amd64 or the first. */
  async meta(repo: Repo, digest: string): Promise<ImageMeta & { createdAt: Date | null }> {
    let manifest = await this.manifest(repo, digest);
    if (manifest.manifests) {
      const real = manifest.manifests.filter((m) => m.digest && m.platform?.os !== "unknown");
      const pick = real.find((m) => m.platform?.os === "linux" && m.platform.architecture === "amd64") ?? real[0];
      if (!pick?.digest) throw new RegistryError("image has no platforms");
      manifest = await this.manifest(repo, pick.digest);
    }
    if (!manifest.config?.digest) throw new RegistryError("image has no config");
    const res = await this.request(repo, this.repoUrl(repo, `blobs/${manifest.config.digest}`));
    if (!res.ok) throw statusError(res.status, `the config of ${repo.repository}`);
    const config = await readJson<ImageConfig>(res);
    const env: Record<string, string> = {};
    for (const line of config.config?.Env ?? []) {
      const at = line.indexOf("=");
      if (at > 0) env[line.slice(0, at)] = line.slice(at + 1);
    }
    const created = config.created ? new Date(config.created) : null;
    // Reproducible builds use dates like 1970 or 0001.
    const createdAt = created && created.getUTCFullYear() > 2000 ? created : null;
    return { labels: config.config?.Labels ?? {}, env, createdAt };
  }

  async tags(repo: Repo): Promise<string[]> {
    const out: string[] = [];
    let url: string | null = this.repoUrl(repo, "tags/list?n=1000");
    for (let page = 0; url && page < MAX_TAG_PAGES; page++) {
      const res: Response = await this.request(repo, url);
      if (!res.ok) throw statusError(res.status, `tags of ${repo.repository}`);
      const next = /<([^>]+)>\s*;\s*rel="?next"?/i.exec(res.headers.get("link") ?? "")?.[1];
      out.push(...((await readJson<{ tags?: string[] | null }>(res)).tags ?? []));
      const nextUrl: URL | null = next ? new URL(next, url) : null;
      url = nextUrl && nextUrl.origin === new URL(url).origin ? nextUrl.href : null;
    }
    return out;
  }
}

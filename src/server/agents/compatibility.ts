import { COMMIT, VERSION } from "../build-info";
import { env } from "../env";
import { parseImageRef } from "../../shared/images";
import { isNewerVersion } from "../../shared/version";

const OWNER = env.agentRepo.split("/")[0]!.toLowerCase();
/** Without a tag. */
export const AGENT_IMAGE = `ghcr.io/${OWNER}/dockeruc-agent`;
export const SERVER_IMAGE = `ghcr.io/${OWNER}/dockeruc`;

/** Version of this server. Null for builds without a release, which are not held to one. */
export const running: { version: string | null } = { version: COMMIT ? null : VERSION };

type Release = { version: string; minServerVersion: string | null };

/** The newest agent release, and whether the last look up of it failed. */
let newest: Release | null = null;
let failed = false;

export function rememberRelease(release: Release | null, error: string | null) {
  newest = release;
  failed = error !== null;
}

/** The DockerUC version that has to be installed before agents may update, or null when they may. */
export function neededServerVersion(): string | null {
  const needed = newest?.minServerVersion;
  return needed && running.version && isNewerVersion(needed, running.version) ? needed : null;
}

export const updateServerFirst = (needed: string) => `update DockerUC to v${needed} first`;

/** Builds of main have no release that says what they need. */
export function isAgentImage(image: string): boolean {
  const ref = parseImageRef(image);
  return !!ref && `${ref.registry}/${ref.repository}` === AGENT_IMAGE && ref.tag !== "dev";
}

/**
 * Whether the release of an agent image still has to be read. The image is published first, so until then it is not
 * known which server it needs. Without an answer from GitHub, updates go on.
 */
export function awaitsRelease(image: string, version: string | null): boolean {
  return !!running.version && !failed && isAgentImage(image) && isNewerVersion(version, newest?.version);
}

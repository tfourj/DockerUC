import { z } from "zod";
import { parseImageRef } from "./images";

/** Services of a server that DockerUC leaves out. In patterns, `*` stands for any text. */
export type Exclusions = { excludedImages: string[]; excludedContainers: string[] };

type Service = { project: string; service: string; container: string; image: string };

export const patternsSchema = z.array(z.string().trim().min(1).max(255)).max(200);

/** Covers the containers and images Coolify runs and updates itself. */
export const COOLIFY_EXCLUSIONS: Exclusions = {
  excludedImages: ["*/coollabsio/*"],
  excludedContainers: ["coolify", "coolify-*"],
};

/** Matches without a regular expression, whose run time could explode with many `*`. */
export function matchesPattern(pattern: string, value: string): boolean {
  const parts = pattern.toLowerCase().split("*");
  const text = value.toLowerCase();
  const first = parts.shift()!;
  if (parts.length === 0) return text === first;
  if (!text.startsWith(first)) return false;
  const last = parts.pop()!;
  let at = first.length;
  for (const part of parts) {
    const found = text.indexOf(part, at);
    if (found < 0) return false;
    at = found + part.length;
  }
  return text.length - last.length >= at && text.endsWith(last);
}

/** The ways to write an image: with or without its tag, and on Docker Hub without the host. */
function imageNames(image: string): string[] {
  const ref = parseImageRef(image);
  if (!ref) return [image];
  const full = `${ref.registry}/${ref.repository}`;
  const names = [full, full.replace(/^docker\.io\/(library\/)?/, "")];
  return ref.tag ? [...names, ...names.map((name) => `${name}:${ref.tag}`)] : names;
}

export function isExcluded(service: Service, { excludedImages, excludedContainers }: Exclusions): boolean {
  const matches = (patterns: string[], values: string[]) =>
    patterns.some((pattern) => values.some((value) => value !== "" && matchesPattern(pattern, value)));
  const { project, container } = service;
  const names = [container, project, project && `${project}/${service.service}`];
  return matches(excludedContainers, names) || matches(excludedImages, imageNames(service.image));
}

/** Pattern for every tag of an image, written the short way. */
export function imagePattern(image: string): string {
  const names = imageNames(image);
  return names[1] ?? names[0]!;
}

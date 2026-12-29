import { z } from "zod";
import { BACKUP_KINDS } from "./backups";

/** Values a message can use, as {name}. */
export const SCRIPT_VARIABLES = {
  script: "name of the script",
  server: "name of the server",
  project: "project the script belongs to",
  event: "update or backup",
  service: "service being updated, empty for a backup",
  image: "image of that service, for example postgres:17",
  tag: "new version tag, empty when the same tag gets a new build",
  kind: "daily, update or manual for a backup, else empty",
  error: "why the update or backup failed, else empty",
} as const;
export type ScriptVars = Record<keyof typeof SCRIPT_VARIABLES, string>;

const MAX_WAIT = 600;
const MAX_STEPS = 20;
const VARIABLE = /\{([a-z_]+)\}/gi;

/** Names of Docker projects and services, or @all, @others and @self. */
const TARGET = /^(?:[\w.-]*\/)?(?:[\w.-]+|@all)$|^@(?:self|others)$/;
const target = z.string().max(300).regex(TARGET, 'Use "service", "project/service", "@all", "@others" or "@self"');
const message = z
  .string()
  .trim()
  .min(1)
  .max(1000)
  .superRefine((text, ctx) => {
    for (const [, name] of text.matchAll(VARIABLE)) {
      if (!(name! in SCRIPT_VARIABLES)) ctx.addIssue({ code: "custom", message: `{${name}} is not a variable` });
    }
  });

const stepSchema = z.union(
  [
    z.strictObject({ stop: target }),
    z.strictObject({ start: target }),
    z.strictObject({ restart: target }),
    z.strictObject({ wait: z.number().int().min(1).max(MAX_WAIT) }),
    z.strictObject({ notify: message }),
  ],
  { error: `Each step is one of stop, start, restart, notify or wait (1 to ${MAX_WAIT} seconds)` },
);
export type ScriptStep = z.infer<typeof stepSchema>;

const steps = z.array(stepSchema).max(MAX_STEPS).default([]);
const names = z.array(z.string().min(1).max(255)).min(1).max(100).optional();
const PATH = /^(?:\/(?!\.{1,2}(?:\/|$))[^/\0]+)+$/;
const path = z.string().max(500).regex(PATH, "Use the full path of a folder, without / at the end");
const pattern = z.string().min(1).max(500);

const common = {
  /** Before the update or backup. When a step fails, it does not happen. */
  before: steps,
  /** Once it worked. */
  after: steps,
  /** When it failed. */
  failed: steps,
};

export const scriptSchema = z.discriminatedUnion("on", [
  z.strictObject({ on: z.literal("update"), services: names, ...common }),
  z.strictObject({
    on: z.literal("backup"),
    kinds: z.array(z.enum(BACKUP_KINDS)).min(1).optional(),
    ...common,
    include: z.array(path).max(50).default([]),
    exclude: z.array(pattern).max(200).default([]),
  }),
]);
export type Script = z.infer<typeof scriptSchema>;

/** The text of a code block, which is how language models like to answer. */
const withoutFence = (text: string) => /```(?:json)?\s*\n([\s\S]*?)\n?```/.exec(text)?.[1] ?? text;

type Issue = z.core.$ZodIssue;

/** What is wrong. For a step with a known name, that is its value. */
function problemsOf(issue: Issue, parents: PropertyKey[] = []): string[] {
  const at = [...parents, ...issue.path];
  if (issue.code === "invalid_union") {
    const meant = issue.errors.find((errors) => errors.every(({ code }) => code !== "unrecognized_keys"));
    const known = issue.path.length > 0 && meant?.every((inner) => inner.path.length > 0 && !isMissing(inner));
    if (known) return meant!.flatMap((inner) => problemsOf(inner, at));
  }
  return [(at.length ? `${at.join(".")}: ` : "") + issue.message];
}

const isMissing = (issue: Issue) => issue.code === "invalid_type" && issue.message.endsWith("received undefined");

type Parsed = { script: Script; error?: undefined } | { script?: undefined; error: string };

/** Reads a script. The error names the place that is wrong. */
export function parseScript(text: string): Parsed {
  let json: unknown;
  try {
    json = JSON.parse(withoutFence(text));
  } catch (error) {
    return { error: `This is not valid JSON: ${(error as Error).message}` };
  }
  const parsed = scriptSchema.safeParse(json);
  if (parsed.success) return { script: parsed.data };
  return { error: [...new Set(parsed.error.issues.flatMap((issue) => problemsOf(issue)))].join("\n") };
}

/** Like it is saved: without a code block around it. */
export const cleanScript = (text: string) => withoutFence(text).trim();

export type ScriptService = { project: string; service: string };

/** The services a target means, on the server of the script. */
export function resolveTarget<T extends ScriptService>(
  target: string,
  services: T[],
  scope: ScriptService,
  updated?: string,
): T[] {
  const slash = target.lastIndexOf("/");
  const project = slash < 0 ? scope.project : target.slice(0, slash);
  const name = target.slice(slash + 1);
  const inside = services.filter((entry) => entry.project === project);
  // A container without Compose is alone.
  const own = slash < 0 && !project ? inside.filter(({ service }) => service === scope.service) : inside;
  if (name === "@all") return own;
  if (name === "@others") return own.filter(({ service }) => service !== updated);
  if (name === "@self") return own.filter(({ service }) => service === updated);
  return inside.filter(({ service }) => service === name);
}

export function targetsOf(script: Script): string[] {
  const all = [...script.before, ...script.after, ...script.failed];
  const targets = all.flatMap((step) => {
    if ("stop" in step) return step.stop;
    if ("start" in step) return step.start;
    return "restart" in step ? step.restart : [];
  });
  return [...new Set(targets)];
}

const TARGET_TEXT: Record<string, string> = {
  "@all": "the whole project",
  "@others": "all other services",
  "@self": "the updated service",
};

function describeTarget(target: string): string {
  if (target.endsWith("/@all")) return `the whole project ${target.slice(0, -5)}`;
  return TARGET_TEXT[target] ?? (target.startsWith("/") ? target.slice(1) : target);
}

function describeStep(step: ScriptStep): string {
  if ("stop" in step) return `stop ${describeTarget(step.stop)}`;
  if ("start" in step) return `start ${describeTarget(step.start)}`;
  if ("restart" in step) return `restart ${describeTarget(step.restart)}`;
  if ("wait" in step) return `wait ${step.wait} seconds`;
  return `send “${step.notify}”`;
}

/** What a script does in plain words, so that nobody has to trust generated JSON. */
export function describeScript(script: Script): string[] {
  const what =
    script.on === "update"
      ? `an update of ${script.services?.join(" or ") ?? "any service"}`
      : `${script.kinds ? `a backup (${script.kinds.join(", ")})` : "any backup"}`;
  const lines: string[] = [];
  const add = (when: string, list: ScriptStep[]) => {
    if (list.length) lines.push(`${when}: ${list.map(describeStep).join(", ")}`);
  };
  add(`Before ${what}`, script.before);
  add(`After ${what}`, script.after);
  add(`When ${what} fails`, script.failed);
  if (script.on === "backup") {
    if (script.include.length) lines.push(`In ${what}, also save: ${script.include.join(", ")}`);
    if (script.exclude.length) lines.push(`In ${what}, leave out: ${script.exclude.join(", ")}`);
  }
  if (script.before.some((step) => "stop" in step)) lines.push("What it stops before is started again at the end");
  return lines;
}

/** The format for people and language models. Keep in sync with the schema above. */
export const SCRIPT_REFERENCE = `A script is one JSON object. Unknown fields are refused, and JSON has no comments.

Fields:
- "on" (required): "update" for updates of a service, or "backup" for backups of the project.
- "services" (only with "update"): list of service names. Without it, the script runs for every service of the project.
- "kinds" (only with "backup"): list of "daily", "update" (made before an update) and "manual". Without it, all of them.
- "before": steps that run first. If one fails, the update or backup does not happen.
- "after": steps that run once the update or backup worked.
- "failed": steps that run when it failed.
- "include" (only with "backup"): full paths of folders on the server to save too. Single files are not possible, use
  their folder. The owner has to allow these folders on the server first.
- "exclude" (only with "backup"): files, folders and whole volumes to leave out. A pattern without "/" matches a name
  anywhere, like "*.log", "cache" or "web_data". A pattern with "/" starts with the volume name or the full path of
  the mounted folder, like "web_data/tmp" or "/srv/web/data/thumbs". "*" matches anything except "/". A restore replaces the
  content of saved volumes and folders, so files left out of them are gone after it.

Steps are objects with exactly one field and run one after another, at most ${MAX_STEPS} in each list:
- {"stop": TARGET}, {"start": TARGET}, {"restart": TARGET}
- {"wait": SECONDS} from 1 to ${MAX_WAIT}
- {"notify": "text"} sends a message to the notification channels

TARGET is one of:
- "name": a service of the same project
- "@all": all services of the project
- "@others": all services of the project except the one being updated
- "@self": the service being updated
- "project/name" or "project/@all": in another project on the same server
- "/name": a container without a Compose project

What "before" stopped is started again at the end in any case, so "after" does not need to start it. A restart keeps
the containers and does not read a changed compose file. There are no other steps, conditions, loops or shell commands.

Variables for "notify", empty when they do not apply:
${Object.entries(SCRIPT_VARIABLES)
  .map(([name, text]) => `- {${name}}: ${text}`)
  .join("\n")}

Example, restart everything else after the database was updated:
{
  "on": "update",
  "services": ["db"],
  "before": [{ "stop": "worker" }],
  "after": [{ "wait": 10 }, { "restart": "@others" }],
  "failed": [{ "notify": "{service} on {server} was not updated: {error}" }]
}

Example, save more files every day and leave out what can be made again:
{
  "on": "backup",
  "kinds": ["daily"],
  "include": ["/srv/web/certs"],
  "exclude": ["*.log", "web_data/cache"]
}`;

export type PromptContext = {
  server: string;
  scope: ScriptService;
  /** Everything on the server. */
  services: (ScriptService & { image: string; state: string })[];
  /** What the last backup of the project held. */
  sources: string[];
  files: string[];
  /** Folders that "include" may name. Null when the agent is too old for that. */
  allowed: string[] | null;
  /** How the agent was installed, which decides where folders are allowed. */
  agentMode: "binary" | "docker" | null;
  canControl: boolean;
};

export const isInside = (path: string, folder: string) => path === folder || path.startsWith(`${folder}/`);

/** What would fail with the server as it is now. Scripts can still be saved, since services come and go. */
export function scriptWarnings(script: Script, context: PromptContext): string[] {
  const { services, scope, allowed, agentMode, canControl } = context;
  const warnings: string[] = [];
  const targets = targetsOf(script);
  for (const target of targets) {
    const found = target.startsWith("@") || resolveTarget(target, services, scope).length > 0;
    if (!found) warnings.push(`${target} does not exist on this server`);
    if (target === "@self" && script.on === "backup") warnings.push("@self means nothing in a backup");
  }
  for (const service of (script.on === "update" && script.services) || []) {
    if (!resolveTarget(service, services, scope).length) warnings.push(`${service} is not a service of this project`);
  }
  if (targets.length && !canControl) {
    warnings.push("Allow container updates on this server first, which also allows to stop and start");
  }
  if (script.on === "backup" && script.include.length + script.exclude.length) {
    const missing = script.include.filter((path) => !allowed?.some((folder) => isInside(path, folder)));
    const folders = [...(allowed ?? []), ...missing];
    if (!allowed) warnings.push("Choosing files needs a newer agent on this server");
    else if (missing.length && agentMode === "docker") {
      warnings.push(`Set DOCKERUC_BACKUP_PATHS: "${folders.join(",")}" in the agent's compose file first`);
    } else if (missing.length) {
      warnings.push(`Run on the server first: dockeruc-agent allow-backup-paths ${folders.join(" ")}`);
    }
  }
  return warnings;
}

/** Asks a language model for a script, with everything it has to know. */
export function scriptPrompt(context: PromptContext, instructions: string, current?: string): string {
  const { server, scope, services, sources, files, allowed } = context;
  const inScope = ({ project, service }: ScriptService) =>
    project === scope.project && (project !== "" || service === scope.service);
  const line = ({ project, service, image, state }: PromptContext["services"][number]) =>
    `- ${inScope({ project, service }) && project ? service : `${project}/${service}`} (image ${image}, ${state})`;
  const own = services.filter(inScope);
  const others = services.filter((entry) => !inScope(entry));
  const section = (title: string, lines: string[]) => (lines.length ? [`${title}:\n${lines.join("\n")}`] : []);
  return [
    "Write a script for DockerUC, which updates and backs up Docker containers.",
    `# What the script should do\n\n${instructions.trim() || "(describe it here)"}`,
    `# Format\n\n${SCRIPT_REFERENCE}`,
    [
      `# This server\n\nServer: ${server}`,
      scope.project
        ? `The script belongs to the Compose project "${scope.project}".`
        : `The script belongs to the container "${scope.service}", which has no Compose project.`,
      ...section("Services of the project", own.map(line)),
      ...section("Volumes and folders in its last backup", sources.map((source) => `- ${source}`)),
      ...(sources.length ? [] : ["The names of its volumes are not known before its first backup."]),
      ...section("Compose files", files.map((file) => `- ${file}`)),
      ...section('Folders that "include" can use, with everything in them', (allowed ?? []).map((path) => `- ${path}`)),
      ...section("Other containers on the server, as targets", others.map(line)),
    ].join("\n\n"),
    ...(current?.trim() ? [`# Current script to change\n\n${current.trim()}`] : []),
    "# Answer\n\nAnswer with only the JSON object in one code block. Use only names from the lists above. If the " +
      "format cannot do what is asked, say so instead of writing a script that does something else.",
  ].join("\n\n");
}

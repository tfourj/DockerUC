import { and, eq, isNull } from "drizzle-orm";
import { agentHub } from "../agents/hub";
import { db } from "../db/client";
import { agents, containers, scriptRuns, scripts, servers, type ScriptPlan } from "../db/schema";
import { emitEvent } from "../events";
import { namesOf } from "../images/names";
import { createLogger } from "../logger";
import type { BackupKind } from "../../shared/backups";
import { parseScript, resolveTarget, type Script, type ScriptService, type ScriptStep } from "../../shared/scripts";
import { renderTemplate } from "../../shared/templates";

const log = createLogger("scripts");

const CONTROL_TIMEOUT_MS = 100_000;
/** How long an agent that is away has to come back and start what a script stopped. */
const LATE_START_MS = 7 * 86_400_000;

export type ScriptRow = typeof scripts.$inferSelect;
export type ScriptRunRow = typeof scriptRuns.$inferSelect;
type Action = "start" | "stop" | "restart";
type Scope = { serverId: string; project: string; service: string };

type Trigger =
  | { on: "update"; service: string; image: string; tag?: string }
  | { on: "backup"; kind: BackupKind; backupId: string };

/** Runs this process works on. Others were left over by a restart. */
const working = new Set<string>();
export const isWorking = (run: ScriptRunRow) => working.has(run.id);

/** The update or backup with scripts that is going on. There is one at a time on a server. */
export function activeRun(serverId: string): ScriptRunRow | undefined {
  return db.select().from(scriptRuns).where(eq(scriptRuns.serverId, serverId)).get();
}

function scriptsOf({ serverId, project, service }: Scope): { row: ScriptRow; script: Script }[] {
  const scope = and(eq(scripts.serverId, serverId), eq(scripts.project, project), eq(scripts.enabled, true));
  const rows = db.select().from(scripts).where(scope).orderBy(scripts.createdAt).all();
  return rows.flatMap((row) => {
    if (!project && row.service !== service) return [];
    const { script, error } = parseScript(row.content);
    if (!script) log.warn("a saved script cannot be read", { script: row.name, error });
    return script ? [{ row, script }] : [];
  });
}

function matches(script: Script, trigger: Pick<Trigger, "on"> & { service?: string; kind?: BackupKind }): boolean {
  if (script.on !== trigger.on) return false;
  if (script.on === "update") return !script.services || script.services.includes(trigger.service!);
  return !script.kinds || script.kinds.includes(trigger.kind!);
}

export type SelectedFiles = { include: string[]; exclude: string[] };

/** What scripts add to and leave out of a backup. */
export function selectedFiles(scope: Scope, kind: BackupKind): SelectedFiles {
  const include = new Set<string>();
  const exclude = new Set<string>();
  for (const { script } of scriptsOf(scope)) {
    if (script.on !== "backup" || !matches(script, { on: "backup", kind })) continue;
    for (const path of script.include) include.add(path);
    for (const pattern of script.exclude) exclude.add(pattern);
  }
  return { include: [...include], exclude: [...exclude] };
}

/** Prepares the scripts for an update or backup. Null when there are none. */
export function beginRun(scope: Scope, trigger: Trigger): ScriptRunRow | null {
  const found = scriptsOf(scope).filter(({ script }) => matches(script, trigger));
  for (const { row } of found) {
    db.update(scripts).set({ lastRunAt: new Date(), lastError: null }).where(eq(scripts.id, row.id)).run();
  }
  // Others only select files.
  const steps = found.filter(({ script }) => script.before.length + script.after.length + script.failed.length);
  if (!steps.length) return null;
  const { serverId, project } = scope;
  const server = db.select().from(servers).where(eq(servers.id, serverId)).get()!;
  const rows = servicesOn(serverId).filter((row) => row.project === project);
  const service = trigger.on === "update" ? trigger.service : "";
  const names = namesOf(rows.find((row) => row.service === (service || scope.service)) ?? rows[0] ?? scope);
  const plan: ScriptPlan[] = steps.map(({ row, script: { before, after, failed } }) => ({
    id: row.id,
    before,
    after,
    failed,
    vars: {
      script: row.name,
      server: server.name,
      project: names.projectName || names.serviceName,
      event: trigger.on,
      service: service && names.serviceName,
      image: trigger.on === "update" ? trigger.image : "",
      tag: (trigger.on === "update" && trigger.tag) || "",
      kind: trigger.on === "backup" ? trigger.kind : "",
      error: "",
    },
  }));
  const run = db
    .insert(scriptRuns)
    .values({
      serverId,
      project,
      service: service || scope.service,
      backupId: trigger.on === "backup" ? trigger.backupId : null,
      phase: "before",
      plan,
    })
    .returning()
    .get();
  return run;
}

const servicesOn = (serverId: string) =>
  db.select().from(containers).where(eq(containers.serverId, serverId)).all();

const agentOf = (serverId: string) => db.select().from(agents).where(eq(agents.serverId, serverId)).get();

const save = (run: ScriptRunRow, set: Partial<Pick<ScriptRunRow, "phase" | "stopped">>) => {
  Object.assign(run, set);
  db.update(scriptRuns).set(set).where(eq(scriptRuns.id, run.id)).run();
};

const same = (a: ScriptService, b: ScriptService) => a.project === b.project && a.service === b.service;
const labelOf = ({ project, service }: ScriptService) => (project ? `${project}/${service}` : service);

async function control(serverId: string, { project, service }: ScriptService, action: Action) {
  const agent = agentOf(serverId);
  const failed = (why: string) => new Error(`could not ${action} ${labelOf({ project, service })}: ${why}`);
  if (!agent?.canControl) throw failed("container updates are not allowed on this server");
  const payload = { project, service, action };
  const ack = await agentHub.sendAndWait(agent.id, "control-container", CONTROL_TIMEOUT_MS, payload);
  if (!ack.ok) throw failed(ack.error ?? "unknown error");
}

async function controlTarget(run: ScriptRunRow, target: string, action: Action) {
  const { serverId, project, backupId } = run;
  const updated = backupId ? undefined : run.service;
  const found = resolveTarget(target, servicesOn(serverId), run, updated);
  if (!found.length && !target.includes("@")) throw new Error(`could not ${action} ${target}: it does not exist`);
  for (const container of found) {
    const service = { project: container.project, service: container.service };
    const others = run.stopped.filter((entry) => !same(entry, service));
    // Noted first, so that a restart of DockerUC cannot forget it.
    const known = others.length < run.stopped.length;
    const again = run.phase === "before" && action === "stop" && (known || container.state === "running");
    if (again) save(run, { stopped: [...others, service] });
    await control(serverId, service, action);
    if (!again) save(run, { stopped: others });
  }
  log.info("script step done", { serverId, project, action, target });
}

async function runStep(run: ScriptRunRow, step: ScriptStep, vars: ScriptPlan["vars"]) {
  if ("stop" in step) await controlTarget(run, step.stop, "stop");
  else if ("start" in step) await controlTarget(run, step.start, "start");
  else if ("restart" in step) await controlTarget(run, step.restart, "restart");
  else if ("wait" in step) await Bun.sleep(step.wait * 1000);
  else {
    const { server, project, service, image, error, script } = vars;
    const message = renderTemplate(step.notify, vars) || script;
    const data = { server, project, service, image, error, script };
    emitEvent({ type: "script_message", serverId: run.serverId, title: `${script} on ${server}`, message, data });
  }
}

function noteError({ id }: ScriptPlan, error: string) {
  db.update(scripts).set({ lastError: error }).where(eq(scripts.id, id)).run();
}

const textOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Runs the steps before an update or backup. Returns why it must not happen, or null. */
export async function runBefore(run: ScriptRunRow): Promise<string | null> {
  working.add(run.id);
  for (const plan of run.plan) {
    for (const step of plan.before) {
      try {
        await runStep(run, step, plan.vars);
      } catch (error) {
        noteError(plan, textOf(error));
        return `script ${plan.vars.script}: ${textOf(error)}`;
      }
    }
  }
  save(run, { phase: "main" });
  return null;
}

function reportProblem(run: ScriptRunRow, { server, project, script }: ScriptPlan["vars"], error: string) {
  emitEvent({
    type: "script_failed",
    serverId: run.serverId,
    title: `Script ${script} failed on ${server}`,
    message: `${script} on ${server}: ${error}`,
    data: { server, project, script, error },
  });
}

/** Starts what is still stopped. An agent that is away does it once it is back. */
async function startStopped(run: ScriptRunRow) {
  for (const service of run.stopped) {
    const agent = agentOf(run.serverId);
    if (!agent) return;
    if (agentHub.isConnected(agent.id)) {
      try {
        await control(run.serverId, service, "start");
      } catch (error) {
        reportProblem(run, run.plan[0]!.vars, textOf(error));
      }
    } else {
      const payload = { ...service, action: "start" };
      agentHub.send(agent.id, "control-container", { ttlMs: LATE_START_MS, payload });
    }
  }
}

async function finish(run: ScriptRunRow, error: string | null, withSteps: boolean) {
  working.add(run.id);
  try {
    save(run, { phase: "after" });
    for (const plan of withSteps ? run.plan : []) {
      const vars = { ...plan.vars, error: error ?? "" };
      try {
        for (const step of error ? plan.failed : plan.after) await runStep(run, step, vars);
      } catch (problem) {
        noteError(plan, textOf(problem));
        reportProblem(run, vars, textOf(problem));
      }
    }
    await startStopped(run);
  } catch (problem) {
    log.error("could not finish a script", { error: problem });
  } finally {
    db.delete(scriptRuns).where(eq(scriptRuns.id, run.id)).run();
    working.delete(run.id);
  }
}

/** Runs the steps after an update or backup, and then `next`. Without scripts, `next` runs at once. */
export function finishRun(serverId: string, backupId: string | null, error: string | null, next: () => void) {
  const which = backupId ? eq(scriptRuns.backupId, backupId) : isNull(scriptRuns.backupId);
  const run = db.select().from(scriptRuns).where(and(eq(scriptRuns.serverId, serverId), which)).get();
  if (!run) return next();
  void finish(run, error, true)
    .then(next)
    .catch((problem) => log.error("could not go on after a script", { error: problem }));
}

/** Ends a run whose steps were interrupted by a restart. They are not repeated, but nothing stays stopped. */
export const abandonRun = (run: ScriptRunRow) => finish(run, null, false);

/** Runs that nobody works on any more in this process. */
export const strandedRuns = () => db.select().from(scriptRuns).all().filter((run) => !isWorking(run));

/** From here on, only the agent works on it. */
export const releaseRun = (run: ScriptRunRow) => void working.delete(run.id);

import { Hono } from "hono";
import { checkForAgentUpdates, latestAgentRelease } from "../agents/releases";
import { COMMIT, VERSION } from "../build-info";
import { env } from "../env";
import { changeSettings } from "../images/checker";
import { defaultLogLevel } from "../logger";
import { appSettingsSchema, getSettings, updateSettings } from "../settings";
import { parseBody, patchSchema } from "./util";

export const settingsRoutes = new Hono();

export function systemInfo() {
  const release = latestAgentRelease();
  return {
    latestAgent: release.latest,
    latestAgentError: release.error,
    agentReleaseCheckedAt: release.checkedAt,
    version: VERSION,
    commit: COMMIT,
    baseUrl: env.baseUrl,
    agentRepo: env.agentRepo,
    defaultLogLevel: defaultLogLevel(),
    timezone: process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

settingsRoutes.get("/", (c) => c.json({ settings: getSettings(), system: systemInfo() }));

settingsRoutes.patch("/", async (c) => {
  const body = await parseBody(c, patchSchema(appSettingsSchema));
  if (body instanceof Response) return body;
  const settings = changeSettings(() => updateSettings(body));
  return c.json({ settings, system: systemInfo() });
});

settingsRoutes.post("/check-agent-release", async (c) => {
  await checkForAgentUpdates({ now: true });
  return c.json(systemInfo());
});

import { Hono } from "hono";
import { websocket } from "hono/bun";
import { bodyLimit } from "hono/body-limit";
import { agentHub } from "./agents/hub";
import { startReleaseChecks } from "./agents/releases";
import { auth, hasAccount } from "./auth/auth";
import { startBackupChecks } from "./backups/jobs";
import { startSchedules } from "./backups/schedules";
import { COMMIT, VERSION } from "./build-info";
import { withClientIp } from "./client-ip";
import { runMigrations } from "./db/client";
import { env } from "./env";
import { flushGroups } from "./event-groups";
import { logFailures } from "./http/failures";
import { securityHeaders } from "./http/headers";
import { requireSameOrigin } from "./http/origin";
import { startImageChecks } from "./images/checker";
import { saveInventory } from "./images/inventory";
import { createLogger } from "./logger";
import { startMaintenance } from "./maintenance";
import { startDispatcher, stopDispatcher } from "./notify/dispatcher";
import { agentPublicRoutes } from "./routes/agent-public";
import { apiRoutes } from "./routes/api";
import { startScriptChecks } from "./scripts/check";
import { getSettings } from "./settings";
import { serveWeb } from "./static";

const log = createLogger("server");

runMigrations();
// Applies the saved log level from the start.
getSettings();
agentHub.reset();
agentHub.onInventory((agent, inventory) => saveInventory(agent.serverId, inventory));
startDispatcher();

const devOrigins = process.env.NODE_ENV === "production" ? [] : ["http://localhost:5173"];

export const app = new Hono();

app.use("*", securityHeaders);
app.use("/api/*", logFailures);
app.use("/api/*", bodyLimit({ maxSize: 256 * 1024, onError: (c) => c.json({ error: "Request too large" }, 413) }));
app.get("/api/health", (c) => c.json({ status: "ok", version: VERSION, commit: COMMIT }));
app.get("/api/setup", (c) => c.json({ needsSetup: !hasAccount() }));
// Better Auth checks the origin of its own requests against trustedOrigins.
app.on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(withClientIp(c)));
// Agents are not browsers: they prove their identity with their key.
app.route("/api/agents", agentPublicRoutes);
app.use("/api/*", requireSameOrigin([env.baseUrl, ...devOrigins]));
app.route("/api", apiRoutes);
app.all("/api/*", (c) => c.json({ error: "not found" }, 404));
app.get("*", serveWeb);

const server = Bun.serve({
  port: env.port,
  hostname: "0.0.0.0",
  // Some requests wait for an agent, for example until a container stopped.
  idleTimeout: 120,
  fetch: app.fetch,
  websocket: { ...websocket, idleTimeout: 90, sendPings: true, maxPayloadLength: 4 * 1024 * 1024 },
});
log.info("listening", { port: server.port, baseUrl: env.baseUrl });

startReleaseChecks();
startImageChecks();
startMaintenance();
startScriptChecks();
startBackupChecks();
startSchedules();

// As the first process of a container, Bun would ignore this and be killed after Docker's 10 seconds.
process.on("SIGTERM", () => {
  stopDispatcher();
  flushGroups();
  // Events are handed to the dispatcher right after this, and sent on the next start.
  setTimeout(() => process.exit(0), 50);
});

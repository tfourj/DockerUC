import { Hono } from "hono";
import { upgradeWebSocket } from "hono/bun";
import { agentHub } from "../agents/hub";
import { clientIp } from "../client-ip";

/** Agent connections. The hub checks each agent's key, and pairing needs a one-time token. */
export const agentPublicRoutes = new Hono();

agentPublicRoutes.get(
  "/ws",
  upgradeWebSocket((c) => agentHub.handlers(clientIp(c))),
);

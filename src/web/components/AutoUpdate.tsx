import { RefreshCw } from "lucide-react";
import { ToneBadge } from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { ServerItem } from "@/lib/types";

type Counts = { auto: number; services: number };

const describe = ({ auto, services }: Counts) =>
  auto === services ? "Containers are updated automatically" : `${auto} of ${services} services update automatically`;

/** Marks a server that updates containers by itself. Nothing is shown when it does not. */
export function AutoUpdateBadge(counts: Counts) {
  const { auto, services } = counts;
  if (!auto) return null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Badge variant="outline" className="border-success/40 text-success">
          <RefreshCw />
          {auto === services ? "Auto" : `Auto ${auto}/${services}`}
        </Badge>
      </TooltipTrigger>
      <TooltipContent>{describe(counts)}</TooltipContent>
    </Tooltip>
  );
}

/** Whether a server updates containers by itself, also when it does not. */
export function AutoUpdateState({ server }: { server: ServerItem }) {
  const { agent, autoUpdate, counts } = server;
  const { auto, services } = counts;
  if (autoUpdate && agent && !agent.canUpdate) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <span>
            <ToneBadge tone="warning">Not allowed</ToneBadge>
          </span>
        </TooltipTrigger>
        <TooltipContent>It is turned on, but updates are not allowed on this machine</TooltipContent>
      </Tooltip>
    );
  }
  if (auto > 0 && auto < services) {
    return (
      <ToneBadge tone="success">
        {auto} of {services} services
      </ToneBadge>
    );
  }
  const on = services ? auto > 0 : autoUpdate;
  return <ToneBadge tone={on ? "success" : "muted"}>{on ? "On" : "Off"}</ToneBadge>;
}

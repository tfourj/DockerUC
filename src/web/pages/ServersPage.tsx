import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Boxes,
  Download,
  MoreHorizontal,
  Pencil,
  Plus,
  RefreshCw,
  RotateCw,
  Server,
  Trash2,
  Unlink,
} from "lucide-react";
import { Link } from "react-router";
import { EmptyState, PageHeader, ToneBadge, type Tone } from "@/components/common";
import { ConfirmAction } from "@/components/confirm";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { api } from "@/lib/api";
import { timeAgo } from "@/lib/format";
import { useAction } from "@/lib/mutations";
import type { Agent, ServerItem } from "@/lib/types";
import { cn } from "@/lib/utils";
import { InstallDialog } from "./InstallDialog";
import { ServerDialog } from "./ServerDialog";

type UpdateCheck =
  | { ok: true; status: "current" | "updating"; version: string | null; latestVersion: string }
  | { ok: false; error: string };

const INVALIDATE = [["servers"], ["images"], ["overview"]];

function health(server: ServerItem): { tone: Tone; label: string } {
  if (!server.agent) return { tone: "muted", label: "No agent" };
  if (!server.online) return { tone: "error", label: "Offline" };
  if (server.dockerError) return { tone: "error", label: "Docker unreachable" };
  return { tone: "success", label: "Online" };
}

function AgentLine({ agent }: { agent: Agent }) {
  const updating = agent.updateStatus === "updating" || agent.updateStatus === "restarting";
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      <span className="font-mono text-xs">v{agent.version}</span>
      <Badge variant="outline">{agent.mode === "docker" ? "Docker" : "Binary"}</Badge>
      {updating && <Badge variant="secondary">Updating</Badge>}
      {!updating && agent.updateAvailable && (
        <Badge variant="outline" className="border-info/40 text-info">
          v{agent.latestVersion} available
        </Badge>
      )}
      {agent.updateStatus === "failed" && (
        <Tooltip>
          <TooltipTrigger asChild>
            <Badge variant="outline" className="border-destructive/40 text-destructive">
              Update failed
            </Badge>
          </TooltipTrigger>
          <TooltipContent>{agent.lastUpdateError}</TooltipContent>
        </Tooltip>
      )}
    </span>
  );
}

/** What was allowed on the machine, with the setting that does it. */
function Permissions({ agent }: { agent: Agent }) {
  const permissions = [
    { label: "Updates", on: agent.canUpdate, name: "UPDATES" },
    { label: "Backups", on: agent.canBackup, name: "BACKUPS" },
  ];
  return (
    <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
      {permissions.map(({ label, on, name }) => (
        <Tooltip key={name}>
          <TooltipTrigger asChild>
            <button type="button" className="flex items-center gap-1.5">
              <span className={cn("size-2 rounded-full", on ? "bg-success" : "bg-destructive")} />
              {label}
              <span className="sr-only">{on ? "allowed" : "not allowed"}</span>
            </button>
          </TooltipTrigger>
          <TooltipContent className="max-w-72">
            <p className="font-medium">
              {label} {on ? "allowed" : "not allowed"}
            </p>
            <p>
              {agent.mode === "docker"
                ? `DOCKERUC_ALLOW_${name} is ${on ? "" : "not "}set to "true" on this agent`
                : `Change it with dockeruc-agent allow-${name.toLowerCase()} ${on ? "off" : "on"}`}
            </p>
          </TooltipContent>
        </Tooltip>
      ))}
    </span>
  );
}

/** Folders that scripts may add to backups, with the setting that changes them. */
function ScriptFolders({ paths, mode }: { paths: string[]; mode: Agent["mode"] }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" className="max-w-full text-left">
          {paths.map((path) => (
            <span key={path} className="block wrap-anywhere">
              {path}
            </span>
          ))}
          {!paths.length && "None"}
        </button>
      </TooltipTrigger>
      <TooltipContent className="max-w-72">
        <p className="font-medium">Folders scripts may add to backups</p>
        <p>
          {mode === "docker"
            ? "Change them with DOCKERUC_BACKUP_PATHS on this agent"
            : "Change them with dockeruc-agent allow-backup-paths"}
        </p>
      </TooltipContent>
    </Tooltip>
  );
}

function ServerMenu({ server, onEdit, onInstall }: { server: ServerItem; onEdit: () => void; onInstall: () => void }) {
  const { agent } = server;
  const ready = !!agent?.connected;
  const refresh = useAction(() => api.post(`/servers/${server.id}/refresh`), {
    invalidate: INVALIDATE,
    success: "Images read again",
  });
  const update = useAction(() => api.post<UpdateCheck>(`/servers/${server.id}/check-update`), {
    invalidate: INVALIDATE,
    success: (r) => {
      if (!r.ok) return null;
      return r.status === "current" ? `Agent v${r.version} is up to date` : "Updating the agent";
    },
  });
  const autoUpdate = useAction((enabled: boolean) => api.patch(`/servers/${server.id}/auto-update`, { enabled }), {
    invalidate: INVALIDATE,
  });
  const unpair = useAction(() => api.post(`/servers/${server.id}/unpair`), {
    invalidate: INVALIDATE,
    success: "Agent unpaired",
  });
  const remove = useAction(() => api.delete(`/servers/${server.id}`), {
    invalidate: INVALIDATE,
    success: "Server removed",
  });

  const [menuOpen, setMenuOpen] = useState(false);
  const closeMenu = () => setMenuOpen(false);
  return (
    <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={`Actions for ${server.name}`}>
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        {agent && (
          <DropdownMenuItem onClick={() => refresh.mutate(undefined)} disabled={!ready}>
            <RotateCw />
            Read images again
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onClick={onEdit}>
          <Pencil />
          Edit
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={onInstall}>
          <Download />
          {agent ? "Reinstall agent" : "Install agent"}
        </DropdownMenuItem>
        {agent?.mode === "binary" && (
          <>
            <DropdownMenuItem onClick={() => update.mutate(undefined)} disabled={!ready || update.isPending}>
              <RefreshCw />
              Update agent
            </DropdownMenuItem>
            <DropdownMenuCheckboxItem
              checked={agent.autoUpdate}
              onCheckedChange={(checked) => autoUpdate.mutate(checked === true)}
            >
              Automatic agent updates
            </DropdownMenuCheckboxItem>
          </>
        )}
        {agent && (
          <ConfirmAction
            onClosed={closeMenu}
            trigger={
              <DropdownMenuItem onSelect={(e) => e.preventDefault()}>
                <Unlink />
                Unpair agent
              </DropdownMenuItem>
            }
            title={`Unpair the agent on ${server.name}?`}
            description="Its images stay listed as last reported. Install the agent again to update them."
            confirmLabel="Unpair"
            destructive
            onConfirm={() => unpair.mutateAsync(undefined)}
          />
        )}
        <DropdownMenuSeparator />
        <ConfirmAction
          onClosed={closeMenu}
          trigger={
            <DropdownMenuItem variant="destructive" onSelect={(e) => e.preventDefault()}>
              <Trash2 />
              Remove
            </DropdownMenuItem>
          }
          title={`Remove ${server.name}?`}
          description="Its images are removed from DockerUC and the agent is unpaired. Containers keep running."
          confirmLabel="Remove"
          destructive
          onConfirm={() => remove.mutateAsync(undefined)}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function ServerCard({ server, onEdit, onInstall }: { server: ServerItem; onEdit: () => void; onInstall: () => void }) {
  const { tone, label } = health(server);
  const { agent, counts } = server;
  const facts = [
    ["Host", agent?.hostname ?? "-"],
    ["Docker", server.dockerVersion ? `v${server.dockerVersion}` : "-"],
    ["Last report", timeAgo(server.reportedAt)],
  ];
  return (
    <Card className="gap-4">
      <CardHeader className="flex flex-row items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <CardTitle className="flex flex-wrap items-center gap-2">
            {server.name}
            <ToneBadge tone={tone}>{label}</ToneBadge>
          </CardTitle>
          {server.description && <p className="text-muted-foreground text-xs">{server.description}</p>}
        </div>
        <ServerMenu server={server} onEdit={onEdit} onInstall={onInstall} />
      </CardHeader>
      <CardContent className="grid flex-1 content-start gap-3 text-sm">
        {agent ? (
          <dl className="grid grid-cols-[6.5rem_1fr] gap-x-2 gap-y-1.5">
            <dt className="text-muted-foreground">Agent</dt>
            <dd>
              <AgentLine agent={agent} />
            </dd>
            <dt className="text-muted-foreground">Allowed</dt>
            <dd>
              <Permissions agent={agent} />
            </dd>
            {agent.canBackup && agent.backupPaths && (
              <>
                <dt className="text-muted-foreground">Script folders</dt>
                <dd className="min-w-0">
                  <ScriptFolders paths={agent.backupPaths} mode={agent.mode} />
                </dd>
              </>
            )}
            {facts.map(([name, value]) => (
              <div key={name} className="contents">
                <dt className="text-muted-foreground">{name}</dt>
                <dd className="truncate">{value}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <Button variant="outline" className="justify-self-start" onClick={onInstall}>
            <Download />
            Install agent
          </Button>
        )}
        {server.dockerError && <p className="text-destructive text-xs break-words">{server.dockerError}</p>}
        {counts.services > 0 && (
          <Link
            to={`/images?server=${server.id}`}
            className="hover:bg-accent mt-auto flex flex-wrap items-center gap-2 rounded-md border px-3 py-2"
          >
            <Boxes className="text-muted-foreground size-4" />
            <span className="flex-1">
              {counts.services} {counts.services === 1 ? "service" : "services"}
            </span>
            {counts.updates > 0 && (
              <ToneBadge tone="info">
                {counts.updates} {counts.updates === 1 ? "update" : "updates"}
              </ToneBadge>
            )}
            {counts.errors > 0 && <ToneBadge tone="error">{counts.errors} failed</ToneBadge>}
            {counts.updates + counts.errors === 0 && <ToneBadge tone="success">Up to date</ToneBadge>}
          </Link>
        )}
      </CardContent>
    </Card>
  );
}

export function ServersPage() {
  const { data: servers = [], isPending } = useQuery({
    queryKey: ["servers"],
    queryFn: () => api.get<{ servers: ServerItem[] }>("/servers"),
    select: (d) => d.servers,
    refetchInterval: 5_000,
  });
  const [editing, setEditing] = useState<ServerItem | undefined>();
  const [dialogOpen, setDialogOpen] = useState(false);
  const [installing, setInstalling] = useState<ServerItem | null>(null);
  const openDialog = (server?: ServerItem) => {
    setEditing(server);
    setDialogOpen(true);
  };

  return (
    <>
      <PageHeader title="Servers">
        <Button onClick={() => openDialog()}>
          <Plus />
          Add server
        </Button>
      </PageHeader>
      {!isPending && servers.length === 0 ? (
        <EmptyState icon={Server} title="No servers yet">
          <Button onClick={() => openDialog()}>
            <Plus />
            Add server
          </Button>
        </EmptyState>
      ) : (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {servers.map((server) => (
            <ServerCard
              key={server.id}
              server={server}
              onEdit={() => openDialog(server)}
              onInstall={() => setInstalling(server)}
            />
          ))}
        </div>
      )}
      <ServerDialog open={dialogOpen} onOpenChange={setDialogOpen} server={editing} onCreated={setInstalling} />
      <InstallDialog server={installing} onClose={() => setInstalling(null)} />
    </>
  );
}

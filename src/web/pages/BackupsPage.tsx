import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Archive, Plus, Trash2, Undo2 } from "lucide-react";
import { Link } from "react-router";
import { EmptyState, PageHeader, ToneBadge, type Tone } from "@/components/common";
import { ConfirmAction } from "@/components/confirm";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { api } from "@/lib/api";
import { formatBytes, formatDateTime, timeAgo } from "@/lib/format";
import { useAction } from "@/lib/mutations";
import type { Backup, BackupsResponse } from "@/lib/types";
import { BackupDialog } from "./BackupDialog";

const INVALIDATE = [["backups"], ["images"]];
const isActive = (backup: Backup) => backup.status === "running" || backup.status === "restoring";
const nameOf = (backup: Backup) => backup.project || backup.service;

function state(backup: Backup): { tone: Tone; label: string } {
  if (backup.status === "running") return { tone: "info", label: "Backing up" };
  if (backup.status === "restoring") return { tone: "info", label: "Restoring" };
  if (backup.status === "failed") return { tone: "error", label: "Failed" };
  if (backup.restoreError) return { tone: "error", label: "Restore failed" };
  if (!backup.chunks) return { tone: "warning", label: "Nothing saved" };
  if (backup.skipped.length) return { tone: "warning", label: "Partly saved" };
  return { tone: "success", label: "Done" };
}

function StatusCell({ backup }: { backup: Backup }) {
  const { tone, label } = state(backup);
  const problem = backup.error ?? backup.restoreError;
  const lines = [
    ...(problem ? [problem] : []),
    ...backup.sources.map(({ kind, name }) => `Saved ${kind} ${name}`),
    ...backup.skipped.map((name) => `Left out ${name}`),
    ...(backup.restoredAt ? [`Restored ${formatDateTime(backup.restoredAt)}`] : []),
  ];
  const badge = <ToneBadge tone={tone}>{label}</ToneBadge>;
  if (!lines.length) return badge;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button">{badge}</button>
      </TooltipTrigger>
      <TooltipContent className="max-w-sm">
        {lines.map((line) => (
          <p key={line} className="break-words">
            {line}
          </p>
        ))}
      </TooltipContent>
    </Tooltip>
  );
}

function BackupRow({ backup, locked }: { backup: Backup; locked: boolean }) {
  const name = nameOf(backup);
  const time = formatDateTime(backup.createdAt);
  const restore = useAction(() => api.post(`/backups/${backup.id}/restore`), {
    invalidate: INVALIDATE,
    success: `Restoring ${name}`,
  });
  const remove = useAction(() => api.delete(`/backups/${backup.id}`), {
    invalidate: INVALIDATE,
    success: "Backup deleted",
  });
  const reason = backup.update ? `Before updating ${backup.update.service}` : "By hand";
  return (
    <TableRow>
      <TableCell className="pl-6">
        <p className="truncate font-medium">{name}</p>
        <p className="text-muted-foreground truncate text-xs">{backup.serverName}</p>
      </TableCell>
      <TableCell>
        <p title={time}>{timeAgo(backup.createdAt)}</p>
        <p className="text-muted-foreground hidden truncate text-xs sm:block">{reason}</p>
        <div className="mt-1 sm:hidden">
          <StatusCell backup={backup} />
        </div>
      </TableCell>
      <TableCell className="hidden sm:table-cell">{backup.size ? formatBytes(backup.size) : "-"}</TableCell>
      <TableCell className="hidden sm:table-cell">
        <StatusCell backup={backup} />
      </TableCell>
      <TableCell className="pr-4 text-right whitespace-nowrap">
        {backup.status === "done" && backup.chunks > 0 && backup.serverId && (
          <ConfirmAction
            title={`Restore ${name}?`}
            description={
              `This replaces the data of ${name} on ${backup.serverName} with the backup of ${time} and puts back ` +
              "the versions it ran then. Everything written since is lost. Its containers stop meanwhile."
            }
            confirmLabel="Restore"
            destructive
            onConfirm={() => restore.mutateAsync(undefined)}
            trigger={
              <Button variant="ghost" size="icon" disabled={locked} aria-label={`Restore ${name}`}>
                <Undo2 />
              </Button>
            }
          />
        )}
        <ConfirmAction
          title="Delete this backup?"
          description={`The backup of ${name} from ${time} is deleted from the storage for good.`}
          confirmLabel="Delete"
          destructive
          onConfirm={() => remove.mutateAsync(undefined)}
          trigger={
            <Button
              variant="ghost"
              size="icon"
              className="text-destructive"
              aria-label={`Delete the backup of ${name}`}
            >
              <Trash2 />
            </Button>
          }
        />
      </TableCell>
    </TableRow>
  );
}

export function BackupsPage() {
  const { data } = useQuery({
    queryKey: ["backups"],
    queryFn: () => api.get<BackupsResponse>("/backups"),
    refetchInterval: ({ state: { data } }) => (data?.backups.some(isActive) ? 2_000 : 15_000),
  });
  const [open, setOpen] = useState(false);
  if (!data) return <Skeleton className="h-64" />;
  const { backups, storage } = data;
  if (!storage && backups.length === 0) {
    return (
      <EmptyState icon={Archive} title="Backups need an S3 storage">
        <Button asChild>
          <Link to="/settings?tab=backups">Set up storage</Link>
        </Button>
      </EmptyState>
    );
  }
  const busyServers = new Set(backups.filter(isActive).map((backup) => backup.serverId));
  return (
    <>
      <PageHeader title="Backups">
        <Button onClick={() => setOpen(true)} disabled={!storage}>
          <Plus />
          Back up now
        </Button>
      </PageHeader>
      {backups.length === 0 ? (
        <EmptyState icon={Archive} title="No backups yet" />
      ) : (
        <Card className="py-0">
          <Table className="table-fixed">
            <TableHeader>
              <TableRow>
                <TableHead className="pl-6">Project</TableHead>
                <TableHead>Created</TableHead>
                <TableHead className="hidden w-24 sm:table-cell">Size</TableHead>
                <TableHead className="hidden w-36 sm:table-cell">Status</TableHead>
                <TableHead className="w-28" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {backups.map((backup) => (
                <BackupRow key={backup.id} backup={backup} locked={!storage || busyServers.has(backup.serverId)} />
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
      <BackupDialog open={open} onOpenChange={setOpen} />
    </>
  );
}

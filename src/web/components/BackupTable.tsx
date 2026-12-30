import { useState } from "react";
import { ChevronRight, FileText, FolderTree, ShieldCheck, Trash2, Undo2 } from "lucide-react";
import { ToneBadge, type Tone } from "@/components/common";
import { ConfirmAction } from "@/components/confirm";
import { HintButton } from "@/components/HintButton";
import { VersionChanges } from "@/components/VersionChanges";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { compareNames } from "@shared/sort";
import { api } from "@/lib/api";
import { formatBytes, formatDateTime, formatDuration, timeAgo } from "@/lib/format";
import { useAction } from "@/lib/mutations";
import type { Backup } from "@/lib/types";
import { cn } from "@/lib/utils";
import { BackupBrowserDialog } from "@/pages/BackupBrowserDialog";
import { BackupFilesDialog } from "@/pages/BackupFilesDialog";

const INVALIDATE = [["backups"], ["images"]];
export const isActive = (backup: Backup) => backup.status === "running" || backup.status === "restoring";

function state(backup: Backup): { tone: Tone; label: string } {
  const { status, verifying } = backup;
  if (status === "running") return { tone: "info", label: "Backing up" };
  if (status === "restoring") return { tone: "info", label: "Restoring" };
  if (verifying) return { tone: "info", label: `Verifying ${Math.floor((100 * verifying.done) / verifying.total)}%` };
  if (status === "failed") return { tone: "error", label: "Failed" };
  if (backup.verifyResult === "damaged") return { tone: "error", label: "Damaged" };
  if (backup.restoreError) return { tone: "error", label: "Restore failed" };
  if (!backup.chunks) return { tone: "warning", label: "Nothing saved" };
  if (backup.skipped.length) return { tone: "warning", label: "Partly saved" };
  if (!backup.sources.length) return { tone: "success", label: "Compose only" };
  if (backup.verifyResult === "ok") return { tone: "success", label: "Verified" };
  return { tone: "success", label: "Done" };
}

/** When the backup was last verified and how that went. */
function verifiedText({ verifiedAt, verifyResult, verifyError }: Backup): string {
  if (!verifiedAt) return "Not yet";
  const time = formatDateTime(verifiedAt);
  return verifyResult === "ok" ? `Complete and readable, ${time}` : `${time}: ${verifyError}`;
}

const listOf = (items: string[]) => items.join(", ") || "Nothing";

const versionList = ({ versions }: Backup) => versions.map(({ name, then }) => `${name} ${then}`).join(", ");

/** What a backup was made for, or the versions in it. */
function aboutText(backup: Backup): string {
  const { update, updateName, versions } = backup;
  if (!update) return versionList(backup);
  const from = versions.find(({ service }) => service === update.service)?.then;
  return `Before updating ${updateName}${from ? ` from ${from}` : ""}`;
}

type FactsProps = { backup: Backup; versions?: boolean; className?: string };

/** What is in a backup, for the status and before a restore, which lists the versions on its own. */
function Facts({ backup, versions = true, className }: FactsProps) {
  const saved = [...backup.sources.map(({ kind, name }) => `${kind} ${name}`), ...backup.files];
  const facts: [string, string | null | false][] = [
    ["Problem", backup.error ?? backup.restoreError],
    ["Saved", backup.status !== "running" && listOf(saved)],
    ["Left out", listOf(backup.skipped)],
    ["By script", backup.exclude.length > 0 && `Leaves out ${backup.exclude.join(", ")}`],
    ["Versions", versions && (versionList(backup) || "Nothing")],
    ["Containers", backup.stop ? "Stopped during the backup" : "Kept running during the backup"],
    ["Verified", backup.chunks > 0 && verifiedText(backup)],
    ["Restored", backup.restoredAt && formatDateTime(backup.restoredAt)],
    ["Encryption", "AES-256-GCM"],
  ];
  return (
    <dl className={cn("grid grid-cols-[5.5rem_1fr] gap-x-3 gap-y-1 text-left", className)}>
      {facts.map(([name, value]) =>
        value ? (
          <div key={name} className="contents">
            <dt className="opacity-70">{name}</dt>
            <dd className="min-w-0 break-words">{value}</dd>
          </div>
        ) : null,
      )}
    </dl>
  );
}

function StatusCell({ backup }: { backup: Backup }) {
  const { tone, label } = state(backup);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button">
          <ToneBadge tone={tone}>{label}</ToneBadge>
        </button>
      </TooltipTrigger>
      <TooltipContent className="w-80 max-w-[90vw]">
        <Facts backup={backup} />
      </TooltipContent>
    </Tooltip>
  );
}

function RestoreButton({ backup, blocked }: { backup: Backup; blocked: string | null }) {
  const { name, serverName } = backup;
  const [understood, setUnderstood] = useState(false);
  const restore = useAction(() => api.post(`/backups/${backup.id}/restore`), {
    invalidate: INVALIDATE,
    success: `Restoring ${name}`,
  });
  return (
    <ConfirmAction
      title={`Restore ${name} on ${serverName}?`}
      description={
        `Its containers stop, and its data is replaced with the backup of ${formatDateTime(backup.createdAt)}. ` +
        "The versions it ran then start again."
      }
      confirmLabel="Restore"
      destructive
      disabled={!understood}
      onClosed={() => setUnderstood(false)}
      onConfirm={() => restore.mutateAsync(undefined)}
      trigger={
        <HintButton
          title="Restore"
          hint="Replaces the current data with this backup and starts the versions it ran then. Asks first."
          blocked={blocked}
          aria-label={`Restore ${name}`}
        >
          <Undo2 />
        </HintButton>
      }
    >
      <VersionChanges versions={backup.versions} />
      <Facts
        backup={backup}
        versions={false}
        className="bg-muted/50 max-h-60 overflow-y-auto rounded-md border p-3 text-sm"
      />
      {backup.verifyResult === "damaged" && (
        <p className="text-destructive text-sm">This backup is damaged, so the restore will most likely fail.</p>
      )}
      <Label className="items-start leading-snug">
        <Checkbox checked={understood} onCheckedChange={(checked) => setUnderstood(checked === true)} />
        Everything {name} saved since this backup is lost
      </Label>
    </ConfirmAction>
  );
}

function VerifyButton({ backup, blocked }: { backup: Backup; blocked: string | null }) {
  const { name } = backup;
  const verify = useAction(() => api.post(`/backups/${backup.id}/verify`), {
    invalidate: [["backups"]],
    success: `Verifying the backup of ${name}`,
  });
  return (
    <HintButton
      title="Verify"
      hint={
        `Downloads all ${formatBytes(backup.size)} to DockerUC and checks that it is complete and can be decrypted. ` +
        "Changes nothing on the server."
      }
      blocked={blocked}
      aria-label={`Verify the backup of ${name}`}
      onClick={() => verify.mutate(undefined)}
    >
      <ShieldCheck />
    </HintButton>
  );
}

function FilesButton({ backup, blocked }: { backup: Backup; blocked: string | null }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <HintButton
        title="Compose files"
        hint="Shows the compose file the project had, without its secrets."
        blocked={blocked}
        aria-label={`Compose files of ${backup.name}`}
        onClick={() => setOpen(true)}
      >
        <FileText />
      </HintButton>
      <BackupFilesDialog backup={backup} open={open} onOpenChange={setOpen} />
    </>
  );
}

function BrowseButton({ backup, blocked }: { backup: Backup; blocked: string | null }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <HintButton
        title="Browse files"
        hint="Shows the names and sizes of all saved files."
        blocked={blocked}
        aria-label={`Browse the files of ${backup.name}`}
        onClick={() => setOpen(true)}
      >
        <FolderTree />
      </HintButton>
      {open && <BackupBrowserDialog backup={backup} onClose={() => setOpen(false)} />}
    </>
  );
}

function DeleteButton({ backup }: { backup: Backup }) {
  const { name } = backup;
  const remove = useAction(() => api.delete(`/backups/${backup.id}`), {
    invalidate: INVALIDATE,
    success: "Backup deleted",
  });
  return (
    <ConfirmAction
      title="Delete this backup?"
      description={
        `The backup of ${name} from ${formatDateTime(backup.createdAt)} is deleted from the storage for good. ` +
        "The project itself is not touched."
      }
      confirmLabel="Delete"
      destructive
      onConfirm={() => remove.mutateAsync(undefined)}
      trigger={
        <HintButton
          title="Delete"
          hint="Deletes this backup from the storage. The project itself is not touched. Asks first."
          className="text-destructive"
          aria-label={`Delete the backup of ${name}`}
        >
          <Trash2 />
        </HintButton>
      }
    />
  );
}

export type Blocked = { storage: boolean; busyServers: Set<string | null>; verifying: boolean };

type RowProps = { backup: Backup; blocked: Blocked; grouped?: boolean };

/** In a group, the project is left out. */
function BackupRow({ backup, blocked, grouped }: RowProps) {
  const { name, serverId, createdAt, finishedAt, size, unpackedSize } = backup;
  const usable = backup.chunks > 0 && (backup.status === "done" || backup.status === "restoring");
  const noStorage = blocked.storage ? null : "No backup storage is set up";
  const busy = blocked.busyServers.has(serverId) ? "A backup or restore is running on this server" : null;
  const noData = backup.sources.length ? null : "It holds no data, only the compose files";
  const verifying = blocked.verifying ? "A backup is being verified" : null;
  const took = finishedAt ? Date.parse(finishedAt) - Date.parse(createdAt) : null;
  return (
    <TableRow className={cn(grouped && "bg-muted/30")}>
      {!grouped && (
        <TableCell className="pl-6">
          <p className="truncate font-medium">{name}</p>
          <p className="text-muted-foreground truncate text-xs">{backup.serverName}</p>
        </TableCell>
      )}
      <TableCell colSpan={grouped ? 2 : 1} className={cn(grouped && "pl-10")}>
        <Tooltip>
          <TooltipTrigger asChild>
            <button type="button">{timeAgo(createdAt)}</button>
          </TooltipTrigger>
          <TooltipContent>
            {formatDateTime(createdAt)}
            {took !== null && `, took ${formatDuration(took)}`}
          </TooltipContent>
        </Tooltip>
        <p className="text-muted-foreground hidden truncate text-xs sm:block" title={aboutText(backup)}>
          {aboutText(backup)}
        </p>
        <div className="mt-1 sm:hidden">
          <StatusCell backup={backup} />
        </div>
      </TableCell>
      <TableCell className="hidden sm:table-cell">
        <p>{size ? formatBytes(size) : "-"}</p>
        {unpackedSize !== null && (
          <p className="text-muted-foreground truncate text-xs">{formatBytes(unpackedSize)} unpacked</p>
        )}
      </TableCell>
      <TableCell className="hidden sm:table-cell">
        <StatusCell backup={backup} />
      </TableCell>
      <TableCell className="pr-2 text-right whitespace-nowrap sm:pr-4">
        <div className="ml-auto flex w-18 flex-wrap justify-end sm:w-auto">
          {usable && backup.indexChunks > 0 && <BrowseButton backup={backup} blocked={noStorage} />}
          {usable && backup.files.length > 0 && <FilesButton backup={backup} blocked={noStorage} />}
          {usable && <VerifyButton backup={backup} blocked={noStorage ?? verifying} />}
          {usable && serverId && <RestoreButton backup={backup} blocked={noData ?? noStorage ?? busy} />}
          <DeleteButton backup={backup} />
        </div>
      </TableCell>
    </TableRow>
  );
}

const ALL = "all";
const PAGE = 50;

const projectOf = ({ serverId, serverName, project, service }: Backup) =>
  JSON.stringify([serverId ?? serverName, project, service]);

/** The backups of each project, sorted by its name. They stay newest first. */
function groupByProject(backups: Backup[]) {
  const groups = Map.groupBy(backups, projectOf);
  return [...groups].sort(([, [a]], [, [b]]) => {
    return compareNames(a!.name, b!.name) || compareNames(a!.serverName, b!.serverName);
  });
}

/** One project with its newest backup. A click lists all of them. */
function ProjectRows({ backups, blocked }: { backups: Backup[]; blocked: Blocked }) {
  const [open, setOpen] = useState(false);
  const newest = backups[0]!;
  const current = backups.find((backup) => isActive(backup) || backup.verifying) ?? newest;
  const problems = backups.filter((backup) => backup !== current && state(backup).tone === "error").length;
  const size = backups.reduce((sum, backup) => sum + backup.size, 0);
  const status = (
    <>
      <StatusCell backup={current} />
      {problems > 0 && <p className="text-destructive mt-1 text-xs">{problems} older with problems</p>}
    </>
  );
  return (
    <>
      <TableRow className="cursor-pointer" onClick={() => setOpen(!open)}>
        <TableCell className="pl-4">
          <button type="button" aria-expanded={open} className="flex w-full min-w-0 items-center gap-2 text-left">
            <ChevronRight
              className={cn("text-muted-foreground size-4 shrink-0 transition-transform", open && "rotate-90")}
            />
            <span className="min-w-0">
              <span className="block truncate font-medium" title={newest.name}>
                {newest.name}
              </span>
              <span className="text-muted-foreground block truncate text-xs">{newest.serverName}</span>
            </span>
          </button>
        </TableCell>
        <TableCell>
          <p>{timeAgo(newest.createdAt)}</p>
          <p className="text-muted-foreground hidden truncate text-xs sm:block" title={aboutText(newest)}>
            {aboutText(newest)}
          </p>
          <div className="mt-1 sm:hidden">{status}</div>
        </TableCell>
        <TableCell className="hidden sm:table-cell">{size ? formatBytes(size) : "-"}</TableCell>
        <TableCell className="hidden sm:table-cell">{status}</TableCell>
        <TableCell className="text-muted-foreground pr-4 text-right text-xs sm:pr-6">
          {backups.length} {backups.length === 1 ? "backup" : "backups"}
        </TableCell>
      </TableRow>
      {open && backups.map((backup) => <BackupRow key={backup.id} backup={backup} blocked={blocked} grouped />)}
    </>
  );
}

type TableProps = { backups: Backup[]; blocked: Blocked; grouped?: boolean };

/** Backups of one kind, newest first. They can be grouped by project or limited to one. */
export function BackupTable({ backups, blocked, grouped }: TableProps) {
  const [project, setProject] = useState(ALL);
  const [limit, setLimit] = useState(PAGE);
  const groups = groupByProject(backups);
  // The last backup of the chosen project may have been deleted.
  const chosen = groups.some(([id]) => id === project) ? project : ALL;
  const shown = backups.filter((backup) => chosen === ALL || projectOf(backup) === chosen);
  return (
    <div className="grid gap-3">
      {!grouped && groups.length > 1 && (
        <Select value={chosen} onValueChange={setProject}>
          <SelectTrigger className="w-full sm:w-72" aria-label="Project">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All projects</SelectItem>
            {groups.map(([id, [newest]]) => (
              <SelectItem key={id} value={id}>
                {newest!.name} on {newest!.serverName}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      <Card className="py-0">
        <Table className="table-fixed">
          <TableHeader>
            <TableRow>
              <TableHead className="pl-6">Project</TableHead>
              <TableHead>Created</TableHead>
              <TableHead className="hidden w-28 sm:table-cell">Size</TableHead>
              <TableHead className="hidden w-36 sm:table-cell">Status</TableHead>
              <TableHead className="w-24 sm:w-52" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {grouped
              ? groups.map(([id, group]) => <ProjectRows key={id} backups={group} blocked={blocked} />)
              : shown
                  .slice(0, limit)
                  .map((backup) => <BackupRow key={backup.id} backup={backup} blocked={blocked} />)}
          </TableBody>
        </Table>
      </Card>
      {!grouped && shown.length > limit && (
        <Button variant="outline" className="justify-self-center" onClick={() => setLimit(limit + PAGE)}>
          Show more ({shown.length - limit})
        </Button>
      )}
    </div>
  );
}

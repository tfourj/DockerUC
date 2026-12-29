import { Fragment, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { ChevronRight, File, Folder, FolderSymlink } from "lucide-react";
import type { BackupTree, TreeEntry } from "@shared/backups";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/lib/api";
import { formatBytes, formatDateTime } from "@/lib/format";
import type { Backup } from "@/lib/types";
import { cn } from "@/lib/utils";

const ICONS = { folder: Folder, file: File, link: FolderSymlink, other: File };

type EntryProps = { entry: TreeEntry; name: string; onOpen: () => void };

function EntryRow({ entry, name, onOpen }: EntryProps) {
  const { type, size, files, modifiedAt } = entry;
  const Icon = ICONS[type];
  const isFolder = type === "folder";
  return (
    <button
      type="button"
      disabled={!isFolder}
      onClick={onOpen}
      className={cn("flex w-full items-center gap-3 px-3 py-2 text-left text-sm", isFolder && "hover:bg-accent")}
    >
      <Icon className={cn("size-4 shrink-0", isFolder ? "text-info" : "text-muted-foreground")} />
      <span className="min-w-0 flex-1 truncate" title={name}>
        {name}
      </span>
      {isFolder && (
        <span className="text-muted-foreground hidden shrink-0 text-xs sm:inline">
          {files} {files === 1 ? "file" : "files"}
        </span>
      )}
      <span className="text-muted-foreground w-16 shrink-0 text-right text-xs">
        {isFolder || type === "file" ? formatBytes(size) : "-"}
      </span>
      <span className="text-muted-foreground hidden w-40 shrink-0 text-right text-xs sm:inline">
        {modifiedAt ? formatDateTime(modifiedAt) : ""}
      </span>
    </button>
  );
}

/** Lists what a backup holds, folder by folder. The first level are its volumes and mounted folders. */
export function BackupBrowserDialog({ backup, onClose }: { backup: Backup; onClose: () => void }) {
  const [path, setPath] = useState<string[]>([]);
  const folder = path.join("/");
  const { data, error, isPlaceholderData } = useQuery({
    queryKey: ["backup-tree", backup.id, folder],
    queryFn: () => api.get<BackupTree>(`/backups/${backup.id}/tree?path=${encodeURIComponent(folder)}`),
    placeholderData: keepPreviousData,
    staleTime: Infinity,
    retry: false,
  });
  // The files of a source are saved under its number.
  const nameAt = (depth: number, name: string) => (depth ? name : (backup.sources[Number(name)]?.name ?? name));
  const depth = path.length;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex h-[80vh] flex-col sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Files of {backup.name}</DialogTitle>
          <DialogDescription>
            {backup.serverName}, {formatDateTime(backup.createdAt)}
          </DialogDescription>
        </DialogHeader>
        <nav aria-label="Folder" className="flex flex-wrap items-center gap-1 text-sm">
          <button type="button" className="hover:underline" onClick={() => setPath([])}>
            Backup
          </button>
          {path.map((name, index) => (
            <Fragment key={index}>
              <ChevronRight className="text-muted-foreground size-3.5" />
              <button
                type="button"
                className="break-all hover:underline"
                onClick={() => setPath(path.slice(0, index + 1))}
              >
                {nameAt(index, name)}
              </button>
            </Fragment>
          ))}
        </nav>
        {error && <p className="text-destructive text-sm">{error.message}</p>}
        {!data && !error && <Skeleton className="flex-1" />}
        {data && !error && (
          <div
            className={cn(
              "min-h-0 flex-1 divide-y overflow-y-auto rounded-md border",
              isPlaceholderData && "pointer-events-none opacity-50",
            )}
          >
            {data.entries.map((entry) => (
              <EntryRow
                key={entry.name}
                entry={entry}
                // Until the next folder is there, the previous one stays with its own names.
                name={nameAt(isPlaceholderData ? 1 : depth, entry.name)}
                onOpen={() => setPath([...path, entry.name])}
              />
            ))}
            {!data.entries.length && <p className="text-muted-foreground p-3 text-sm">Empty folder</p>}
            {data.hidden > 0 && <p className="text-muted-foreground p-3 text-sm">{data.hidden} more not shown</p>}
          </div>
        )}
        {data?.incomplete && (
          <p className="text-muted-foreground text-xs">
            The backup holds more files than its list. All of them are saved, but not all are shown.
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}

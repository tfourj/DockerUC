import { useQuery } from "@tanstack/react-query";
import { CopyField } from "@/components/CopyField";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import type { Backup } from "@/lib/types";
import type { BackupFile } from "../../shared/backups";

/** Prints the original on the machine that runs DockerUC. */
function originalCommand(id: string, path: string): string {
  const quoted = `'${path.replaceAll("'", `'\\''`)}'`;
  return `docker exec dockeruc bun src/server/cli.ts backup-file ${id} ${quoted}`;
}

type Props = { backup: Backup; open: boolean; onOpenChange: (open: boolean) => void };

/** Shows the compose files in a backup. The server leaves out their secrets. */
export function BackupFilesDialog({ backup, open, onOpenChange }: Props) {
  const { data, error } = useQuery({
    queryKey: ["backup-files", backup.id],
    queryFn: () => api.get<{ files: BackupFile[] }>(`/backups/${backup.id}/files`),
    enabled: open,
    retry: false,
    gcTime: 0,
  });
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Compose files of {backup.name}</DialogTitle>
          <DialogDescription>
            {backup.serverName}, {formatDateTime(backup.createdAt)}
          </DialogDescription>
        </DialogHeader>
        {error && <p className="text-destructive text-sm">{error.message}</p>}
        {!data && !error && <Skeleton className="h-40" />}
        {data?.files.map((file) => (
          <div key={file.path} className="grid min-w-0 gap-2">
            <p className="font-mono text-xs break-all">{file.path}</p>
            {file.content === null ? (
              <p className="text-muted-foreground text-sm">Not shown, it can hold secrets</p>
            ) : (
              <CopyField value={file.content} />
            )}
            <p className="text-muted-foreground text-xs">Original, on the machine that runs DockerUC:</p>
            <CopyField value={originalCommand(backup.id, file.path)} />
          </div>
        ))}
      </DialogContent>
    </Dialog>
  );
}

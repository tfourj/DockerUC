import { useQuery } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { CopyField } from "@/components/CopyField";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import type { Backup } from "@/lib/types";
import type { BackupFile } from "../../shared/backups";

function download({ path, content }: BackupFile) {
  const url = URL.createObjectURL(new Blob([content], { type: "text/plain" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = path.split("/").at(-1)!;
  link.click();
  URL.revokeObjectURL(url);
}

type Props = { backup: Backup; open: boolean; onOpenChange: (open: boolean) => void };

/** Shows the compose files in a backup. They hold passwords, so they are only loaded while it is open. */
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
            <div className="flex items-center justify-between gap-2">
              <p className="min-w-0 font-mono text-xs break-all">{file.path}</p>
              <Button variant="outline" size="sm" onClick={() => download(file)}>
                <Download />
                Download
              </Button>
            </div>
            <CopyField value={file.content} />
          </div>
        ))}
      </DialogContent>
    </Dialog>
  );
}

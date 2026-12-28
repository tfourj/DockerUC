import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { BackupSwitches } from "@/components/BackupSwitches";
import { Field } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { api } from "@/lib/api";
import { useAction } from "@/lib/mutations";
import type { ImageItem, ImagesResponse } from "@/lib/types";
import { useOnOpen } from "@/lib/use-on-open";

type Scope = { serverId: string; serverName: string; project: string; service: string; name: string };

const idOf = ({ serverId, project, service }: Scope) => JSON.stringify([serverId, project, service]);

/** Compose projects, and containers without Compose, on servers that allow backups. */
function scopesOf(images: ImageItem[]): Scope[] {
  const scopes = new Map<string, Scope>();
  for (const { serverId, serverName, project, service, projectName, serviceName, canBackup } of images) {
    const name = projectName || serviceName;
    const scope = { serverId, serverName, project, service: project ? "" : service, name };
    if (canBackup) scopes.set(idOf(scope), scope);
  }
  return [...scopes.values()];
}

/** Backs up a project now. */
export function BackupDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (o: boolean) => void }) {
  const { data } = useQuery({
    queryKey: ["images"],
    queryFn: () => api.get<ImagesResponse>("/images"),
    enabled: open,
  });
  const [selected, setSelected] = useState("");
  const [stop, setStop] = useState(false);
  const [folders, setFolders] = useState(false);
  useOnOpen(open, () => setSelected(""));
  const scopes = scopesOf(data?.images ?? []);
  const scope = scopes.find((s) => idOf(s) === selected);
  const start = useAction(
    () => {
      const { serverId, project, service } = scope!;
      return api.post("/backups", { serverId, project, service, stop, folders });
    },
    { invalidate: [["backups"], ["images"]], success: "Backup started" },
  );
  const help = data && !scopes.length ? "Allow backups on a server first, see Install agent in its menu" : undefined;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Back up now</DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            await start.mutateAsync(undefined);
            onOpenChange(false);
          }}
        >
          <Field label="Project" htmlFor="backup-project" help={help}>
            <Select value={selected} onValueChange={setSelected}>
              <SelectTrigger id="backup-project" className="w-full">
                <SelectValue placeholder="Select a project" />
              </SelectTrigger>
              <SelectContent>
                {scopes.map((s) => (
                  <SelectItem key={idOf(s)} value={idOf(s)}>
                    {s.name} on {s.serverName}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <BackupSwitches stop={stop} onStop={setStop} folders={folders} onFolders={setFolders} />
          <DialogFooter>
            <Button type="submit" disabled={!scope || start.isPending}>
              Back up
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

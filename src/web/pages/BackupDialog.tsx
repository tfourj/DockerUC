import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { BackupSwitches } from "@/components/BackupSwitches";
import { Field } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { api } from "@/lib/api";
import { idOf, NO_SCOPES, scopesOf } from "@/lib/backups";
import { useAction } from "@/lib/mutations";
import type { ImagesResponse } from "@/lib/types";
import { useOnOpen } from "@/lib/use-on-open";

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
  const help = data && !scopes.length ? NO_SCOPES : undefined;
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

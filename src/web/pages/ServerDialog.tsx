import { useState } from "react";
import { Field } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { api } from "@/lib/api";
import { useAction } from "@/lib/mutations";
import type { ServerItem } from "@/lib/types";
import { useOnOpen } from "@/lib/use-on-open";

/** Create or edit a server. Creating one opens the agent install dialog afterwards. */
export function ServerDialog({
  open,
  onOpenChange,
  server,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  server?: ServerItem;
  onCreated: (server: ServerItem) => void;
}) {
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  useOnOpen(open, () => {
    setName(server?.name ?? "");
    setDescription(server?.description ?? "");
  });

  const save = useAction(
    () => {
      const body = { name, description: description.trim() || null };
      return server
        ? api.patch<{ server: ServerItem }>(`/servers/${server.id}`, body)
        : api.post<{ server: ServerItem }>("/servers", body);
    },
    { invalidate: [["servers"], ["images"], ["overview"]], success: server ? "Server saved" : undefined },
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{server ? `Edit ${server.name}` : "Add server"}</DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            const result = await save.mutateAsync(undefined);
            onOpenChange(false);
            if (!server) onCreated(result.server);
          }}
        >
          <Field label="Name" htmlFor="server-name">
            <Input
              id="server-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              maxLength={64}
              required
              autoFocus
            />
          </Field>
          <Field label="Description" htmlFor="server-description">
            <Input
              id="server-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              maxLength={300}
            />
          </Field>
          <DialogFooter>
            <Button type="submit" disabled={save.isPending || !name.trim()}>
              {server ? "Save" : "Add server"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

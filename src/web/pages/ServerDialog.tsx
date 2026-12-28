import { useState } from "react";
import { COOLIFY_EXCLUSIONS } from "@shared/exclude";
import { Field, SwitchRow } from "@/components/common";
import { BackupSwitches } from "@/components/BackupSwitches";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { useAction } from "@/lib/mutations";
import type { ServerItem } from "@/lib/types";
import { useOnOpen } from "@/lib/use-on-open";

const toLines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);
const addLines = (text: string, lines: string[]) => [...new Set([...toLines(text), ...lines])].join("\n");

/** How to allow container updates, which only works on the machine itself. */
function autoUpdateHelp(server?: ServerItem): string {
  const agent = server?.agent;
  if (!agent || agent.canUpdate) return "Installs new builds of the tag in use, once old enough";
  if (agent.mode === "binary") return "Run on the server first: dockeruc-agent allow-updates on";
  return 'Set DOCKERUC_ALLOW_UPDATES: "true" in the agent\'s compose file first';
}

/** Likewise for backups. */
function backupHelp(server?: ServerItem): string {
  const agent = server?.agent;
  if (!agent || agent.canBackup) return "Saves the whole Compose project. If that fails, nothing is updated";
  if (agent.mode === "binary") return "Run on the server first: dockeruc-agent allow-backups on";
  return 'Set DOCKERUC_ALLOW_BACKUPS: "true" in the agent\'s compose file first';
}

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
  const [excludedImages, setExcludedImages] = useState("");
  const [excludedContainers, setExcludedContainers] = useState("");
  const [autoUpdate, setAutoUpdate] = useState(false);
  const [backup, setBackup] = useState(false);
  const [stop, setStop] = useState(false);
  const [folders, setFolders] = useState(false);
  useOnOpen(open, () => {
    setAutoUpdate(server?.autoUpdate ?? false);
    setBackup((server?.backupMode ?? "off") !== "off");
    setStop(server?.backupMode === "stop");
    setFolders(server?.backupFolders ?? false);
    setExcludedImages(server?.excludedImages.join("\n") ?? "");
    setExcludedContainers(server?.excludedContainers.join("\n") ?? "");
    setName(server?.name ?? "");
    setDescription(server?.description ?? "");
  });

  const addCoolify = () => {
    setExcludedImages(addLines(excludedImages, COOLIFY_EXCLUSIONS.excludedImages));
    setExcludedContainers(addLines(excludedContainers, COOLIFY_EXCLUSIONS.excludedContainers));
  };

  const save = useAction(
    () => {
      const body = {
        name,
        description: description.trim() || null,
        autoUpdate,
        backupMode: backup ? (stop ? "stop" : "live") : "off",
        backupFolders: folders,
        excludedImages: toLines(excludedImages),
        excludedContainers: toLines(excludedContainers),
      };
      return server
        ? api.patch<{ server: ServerItem }>(`/servers/${server.id}`, body)
        : api.post<{ server: ServerItem }>("/servers", body);
    },
    { invalidate: [["servers"], ["images"], ["overview"]], success: server ? "Server saved" : undefined },
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90svh] overflow-y-auto">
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
          <SwitchRow label="Update containers automatically" help={autoUpdateHelp(server)}>
            <Switch checked={autoUpdate} onCheckedChange={setAutoUpdate} />
          </SwitchRow>
          <SwitchRow label="Back up before updates" help={backupHelp(server)}>
            <Switch checked={backup} onCheckedChange={setBackup} />
          </SwitchRow>
          {backup && <BackupSwitches stop={stop} onStop={setStop} folders={folders} onFolders={setFolders} />}
          <Field
            label="Exclude containers"
            htmlFor="server-excluded-containers"
            help="Container or Compose project names, one per line, * matches any text"
          >
            <Textarea
              id="server-excluded-containers"
              value={excludedContainers}
              onChange={(e) => setExcludedContainers(e.target.value)}
              placeholder="my-project"
              className="max-h-40 font-mono text-xs"
              spellCheck={false}
            />
          </Field>
          <Field
            label="Exclude images"
            htmlFor="server-excluded-images"
            help="One per line, without a tag for all tags"
          >
            <Textarea
              id="server-excluded-images"
              value={excludedImages}
              onChange={(e) => setExcludedImages(e.target.value)}
              placeholder="ghcr.io/owner/*"
              className="max-h-40 font-mono text-xs"
              spellCheck={false}
            />
          </Field>
          <Button type="button" variant="outline" size="sm" className="justify-self-start" onClick={addCoolify}>
            Exclude Coolify
          </Button>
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

import { useState } from "react";
import { COOLIFY_EXCLUSIONS } from "@shared/exclude";
import { Field } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { useAction } from "@/lib/mutations";
import type { ServerItem } from "@/lib/types";
import { useOnOpen } from "@/lib/use-on-open";

const toLines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);
const addLines = (text: string, lines: string[]) => [...new Set([...toLines(text), ...lines])].join("\n");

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
  useOnOpen(open, () => {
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

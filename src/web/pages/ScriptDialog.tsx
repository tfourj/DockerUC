import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Sparkles } from "lucide-react";
import { describeScript, parseScript, SCRIPT_REFERENCE, scriptWarnings, type PromptContext } from "@shared/scripts";
import { Field } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { idOf, scopesOf } from "@/lib/backups";
import { useAction } from "@/lib/mutations";
import type { ImagesResponse, ScriptItem } from "@/lib/types";
import { PromptDialog } from "./PromptDialog";

const STARTER = `{
  "on": "update",
  "services": ["db"],
  "after": [{ "restart": "@others" }]
}`;

const NO_PROJECTS = "Allow updates or backups on a server first, see Install agent in its menu";

/** Says what a script does, or what is wrong with it. */
function Meaning({ content, context }: { content: string; context?: PromptContext }) {
  const { script, error } = parseScript(content);
  if (!script) return <p className="text-destructive text-sm whitespace-pre-wrap">{error}</p>;
  const lines = describeScript(script);
  const warnings = context ? scriptWarnings(script, context) : [];
  return (
    <div className="bg-muted/50 grid gap-1 rounded-md border p-3 text-sm break-words">
      {lines.map((line) => (
        <p key={line}>{line}</p>
      ))}
      {!lines.length && <p className="text-muted-foreground">It does nothing yet</p>}
      {warnings.map((warning) => (
        <p key={warning} className="text-warning">
          {warning}
        </p>
      ))}
    </div>
  );
}

type Props = { script?: ScriptItem; onClose: () => void };

/** Adds or edits a script. Shown while it is mounted. */
export function ScriptDialog({ script, onClose }: Props) {
  const [name, setName] = useState(script?.name ?? "");
  const [content, setContent] = useState(script?.content ?? STARTER);
  const [selected, setSelected] = useState(script ? idOf(script) : "");
  const [prompting, setPrompting] = useState(false);
  const { data } = useQuery({ queryKey: ["images"], queryFn: () => api.get<ImagesResponse>("/images") });
  const scopes = scopesOf(data?.images ?? [], true);
  if (script && !scopes.some((scope) => idOf(scope) === idOf(script))) {
    scopes.unshift({ ...script, name: script.projectName });
  }
  const scope = scopes.find((entry) => idOf(entry) === selected);
  const context = useQuery({
    queryKey: ["script-context", selected],
    queryFn: () => {
      const { serverId, project, service } = scope!;
      return api.get<PromptContext>(`/scripts/context?${new URLSearchParams({ serverId, project, service })}`);
    },
    enabled: !!scope,
  });
  const save = useAction(
    () => {
      const { serverId, project, service } = scope!;
      const body = { name, content, enabled: script?.enabled ?? true, serverId, project, service };
      return script ? api.put(`/scripts/${script.id}`, body) : api.post("/scripts", body);
    },
    { invalidate: [["scripts"]], success: script ? "Script saved" : "Script added" },
  );
  const valid = !parseScript(content).error;
  // The starter is only an example, so it is nothing to change.
  const current = script || content !== STARTER ? content : undefined;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{script ? `Edit ${script.name}` : "Add script"}</DialogTitle>
        </DialogHeader>
        <form
          className="grid min-w-0 gap-4"
          onSubmit={async (event) => {
            event.preventDefault();
            await save.mutateAsync(undefined).then(onClose, () => {});
          }}
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Name" htmlFor="script-name">
              <Input
                id="script-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={60}
                required
              />
            </Field>
            <Field label="Project" htmlFor="script-project" help={data && !scopes.length ? NO_PROJECTS : undefined}>
              <Select value={selected} onValueChange={setSelected}>
                <SelectTrigger id="script-project" className="w-full">
                  <SelectValue placeholder="Select a project" />
                </SelectTrigger>
                <SelectContent>
                  {scopes.map((entry) => (
                    <SelectItem key={idOf(entry)} value={idOf(entry)}>
                      {entry.name} on {entry.serverName}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          </div>
          <div className="grid gap-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="script-content" className="text-sm font-medium">
                Script
              </label>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!context.data}
                onClick={() => setPrompting(true)}
              >
                <Sparkles />
                Generate prompt
              </Button>
            </div>
            <Textarea
              id="script-content"
              className="max-h-80 min-h-40 font-mono text-xs md:text-xs"
              value={content}
              onChange={(event) => setContent(event.target.value)}
              aria-invalid={!valid}
              spellCheck={false}
            />
          </div>
          <Meaning content={content} context={context.data} />
          <details className="text-sm">
            <summary className="text-muted-foreground cursor-pointer">Format</summary>
            <pre className="bg-muted mt-2 max-h-72 overflow-y-auto rounded-md border p-3 text-xs whitespace-pre-wrap">
              {SCRIPT_REFERENCE}
            </pre>
          </details>
          <DialogFooter>
            <Button type="submit" disabled={save.isPending || !valid || !scope}>
              {script ? "Save" : "Add"}
            </Button>
          </DialogFooter>
        </form>
        {prompting && context.data && (
          <PromptDialog context={context.data} current={current} onClose={() => setPrompting(false)} />
        )}
      </DialogContent>
    </Dialog>
  );
}

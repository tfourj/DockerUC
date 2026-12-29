import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { FileCode, Pencil, Plus, Trash2 } from "lucide-react";
import { describeScript, parseScript } from "@shared/scripts";
import { EmptyState, PageHeader } from "@/components/common";
import { ConfirmAction } from "@/components/confirm";
import { HintButton } from "@/components/HintButton";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { api } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { useAction } from "@/lib/mutations";
import type { ScriptItem } from "@/lib/types";
import { ScriptDialog } from "./ScriptDialog";

function RemoveButton({ script }: { script: ScriptItem }) {
  const remove = useAction(() => api.delete(`/scripts/${script.id}`), {
    invalidate: [["scripts"]],
    success: "Script removed",
  });
  return (
    <ConfirmAction
      title={`Remove ${script.name}?`}
      description={`Updates and backups of ${script.projectName} go on without it.`}
      confirmLabel="Remove"
      destructive
      onConfirm={() => remove.mutateAsync(undefined).catch(() => {})}
      trigger={
        <HintButton
          title="Remove"
          hint="Deletes the script. Asks first."
          className="text-destructive"
          aria-label={`Remove ${script.name}`}
        >
          <Trash2 />
        </HintButton>
      }
    />
  );
}

function ScriptRow({ script, onEdit }: { script: ScriptItem; onEdit: () => void }) {
  const { id, name, projectName, serverName, lastRunAt, lastError } = script;
  const toggle = useAction((enabled: boolean) => api.put(`/scripts/${id}`, { ...script, enabled }), {
    invalidate: [["scripts"]],
  });
  const parsed = parseScript(script.content);
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 py-3 first:pt-0 last:pb-0">
      <div className="min-w-0 flex-1 basis-48 space-y-0.5">
        <p className="truncate text-sm font-medium">
          {name}{" "}
          <span className="text-muted-foreground font-normal">
            {projectName} on {serverName}
          </span>
        </p>
        <p className="text-muted-foreground text-xs break-words">
          {parsed.script ? describeScript(parsed.script).join(". ") : parsed.error}
        </p>
        <p className={lastError ? "text-destructive text-xs break-words" : "text-muted-foreground text-xs"}>
          {lastRunAt ? `Last run ${formatDateTime(lastRunAt)}` : "Not run yet"}
          {lastError && `, ${lastError}`}
        </p>
      </div>
      <div className="flex items-center">
        <Switch
          className="mr-2"
          checked={script.enabled}
          disabled={toggle.isPending}
          onCheckedChange={(next) => toggle.mutate(next)}
          aria-label={name}
        />
        <HintButton title="Edit" hint="Name, project and steps" aria-label={`Edit ${name}`} onClick={onEdit}>
          <Pencil />
        </HintButton>
        <RemoveButton script={script} />
      </div>
    </div>
  );
}

export function ScriptsPage() {
  const [editing, setEditing] = useState<ScriptItem | "new" | null>(null);
  const { data } = useQuery({
    queryKey: ["scripts"],
    queryFn: () => api.get<{ scripts: ScriptItem[] }>("/scripts"),
    refetchInterval: 15_000,
  });
  if (!data) return <Skeleton className="h-64" />;
  const add = (
    <Button onClick={() => setEditing("new")}>
      <Plus />
      Add script
    </Button>
  );
  return (
    <>
      {data.scripts.length > 0 ? (
        <>
          <PageHeader title="Scripts">{add}</PageHeader>
          <Card>
            <CardContent className="divide-y">
              {data.scripts.map((script) => (
                <ScriptRow key={script.id} script={script} onEdit={() => setEditing(script)} />
              ))}
            </CardContent>
          </Card>
        </>
      ) : (
        <EmptyState icon={FileCode} title="No scripts yet">
          {add}
        </EmptyState>
      )}
      {editing && (
        <ScriptDialog script={editing === "new" ? undefined : editing} onClose={() => setEditing(null)} />
      )}
    </>
  );
}

import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Group, Pencil, Plus, Trash2 } from "lucide-react";
import { EmptyState } from "@/components/common";
import { ConfirmAction } from "@/components/confirm";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardFooter } from "@/components/ui/card";
import { api } from "@/lib/api";
import { describeSettings } from "@/lib/images";
import { useAction } from "@/lib/mutations";
import type { GroupsResponse, ImageItem, ImagesResponse, SettingsGroup } from "@/lib/types";
import { GroupDialog } from "./GroupDialog";

function GroupRow({ group, members, onEdit }: { group: SettingsGroup; members: ImageItem[]; onEdit: () => void }) {
  const remove = useAction(() => api.delete(`/groups/${group.id}`), {
    invalidate: [["groups"], ["images"], ["servers"], ["overview"]],
    success: "Group removed",
  });
  const settings = describeSettings(group);
  const names = members.map((image) => `${image.serviceName} on ${image.serverName}`);
  return (
    <div className="flex items-center gap-3 py-3 first:pt-0 last:pb-0">
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="truncate text-sm font-medium">{group.name}</p>
        <p className="text-muted-foreground line-clamp-2 text-xs">{names.join(", ") || "No services"}</p>
        <p className="text-muted-foreground text-xs">{settings.join(" · ") || "Default settings"}</p>
      </div>
      <Button variant="ghost" size="icon" onClick={onEdit} aria-label={`Edit ${group.name}`}>
        <Pencil />
      </Button>
      <ConfirmAction
        title={`Remove ${group.name}?`}
        description="Its services go back to the settings they had before."
        confirmLabel="Remove"
        destructive
        onConfirm={() => remove.mutateAsync(undefined).catch(() => {})}
        trigger={
          <Button variant="ghost" size="icon" className="text-destructive" aria-label={`Remove ${group.name}`}>
            <Trash2 />
          </Button>
        }
      />
    </div>
  );
}

/** Groups of services that share their update settings. */
export function GroupsTab() {
  const { data, isPending } = useQuery({ queryKey: ["groups"], queryFn: () => api.get<GroupsResponse>("/groups") });
  const images = useQuery({ queryKey: ["images"], queryFn: () => api.get<ImagesResponse>("/images") });
  const [editing, setEditing] = useState<SettingsGroup | "new" | null>(null);
  const groups = data?.groups ?? [];
  const add = (
    <Button onClick={() => setEditing("new")}>
      <Plus />
      Add group
    </Button>
  );
  return (
    <>
      {!isPending && groups.length === 0 ? (
        <EmptyState icon={Group} title="Services in a group share their update settings">
          {add}
        </EmptyState>
      ) : (
        <Card>
          <CardContent className="divide-y">
            {groups.map((group) => (
              <GroupRow
                key={group.id}
                group={group}
                members={images.data?.images.filter((image) => image.group?.id === group.id) ?? []}
                onEdit={() => setEditing(group)}
              />
            ))}
          </CardContent>
          <CardFooter>{add}</CardFooter>
        </Card>
      )}
      {editing && (
        <GroupDialog group={editing === "new" ? undefined : editing} onClose={() => setEditing(null)} />
      )}
    </>
  );
}

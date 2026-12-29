import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { KeyRound, Pencil, Plus, Trash2 } from "lucide-react";
import { EmptyState, Field, SwitchRow } from "@/components/common";
import { ConfirmAction } from "@/components/confirm";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardFooter } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { api } from "@/lib/api";
import { useAction } from "@/lib/mutations";
import type { Registry } from "@/lib/types";
import { useOnOpen } from "@/lib/use-on-open";

const INVALIDATE = [["registries"], ["images"]];
const EMPTY = { host: "", username: "", password: "", insecure: false };

function RegistryDialog({
  open,
  onOpenChange,
  registry,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  registry?: Registry;
}) {
  const [form, setForm] = useState(EMPTY);
  useOnOpen(open, () => {
    if (!registry) return setForm(EMPTY);
    const { host, username, insecure } = registry;
    setForm({ host, username: username ?? "", password: "", insecure });
  });
  const body = { ...form, username: form.username.trim() || null };
  const test = useAction(() => api.post<{ signedIn: boolean }>("/registries/test", { ...body, id: registry?.id }), {
    success: ({ signedIn }) => (signedIn ? "Sign-in works" : "This registry does not ask for a sign-in"),
  });
  const hasPassword = form.password !== "" || (registry?.hasPassword && form.host.trim() === registry.host);
  const save = useAction(
    () => {
      return registry ? api.put(`/registries/${registry.id}`, body) : api.post("/registries", body);
    },
    { invalidate: INVALIDATE, success: registry ? "Registry saved" : "Registry added" },
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{registry ? `Edit ${registry.host}` : "Add registry"}</DialogTitle>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={async (e) => {
            e.preventDefault();
            await save.mutateAsync(undefined);
            onOpenChange(false);
          }}
        >
          <Field label="Host" htmlFor="registry-host" help="docker.io for Docker Hub">
            <Input
              id="registry-host"
              value={form.host}
              onChange={(e) => setForm({ ...form, host: e.target.value })}
              placeholder="ghcr.io"
              required
              autoFocus
            />
          </Field>
          <Field label="Username" htmlFor="registry-username">
            <Input
              id="registry-username"
              value={form.username}
              onChange={(e) => setForm({ ...form, username: e.target.value })}
              autoComplete="off"
            />
          </Field>
          <Field label="Password or access token" htmlFor="registry-password" help="Read access is enough">
            <Input
              id="registry-password"
              type="password"
              value={form.password}
              onChange={(e) => setForm({ ...form, password: e.target.value })}
              placeholder={registry?.hasPassword ? "Saved, leave empty to keep" : undefined}
              autoComplete="new-password"
            />
          </Field>
          <SwitchRow label="Plain HTTP" help="Sends the password unencrypted, only for a registry on your network">
            <Switch
              checked={form.insecure}
              onCheckedChange={(insecure) => setForm({ ...form, insecure })}
              aria-label="Plain HTTP"
            />
          </SwitchRow>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={!form.host.trim() || !hasPassword || test.isPending}
              onClick={() => test.mutate(undefined)}
            >
              {test.isPending ? "Testing" : "Test"}
            </Button>
            <Button type="submit" disabled={save.isPending}>
              {registry ? "Save" : "Add registry"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Sign-ins for private registries. Public images need none. */
export function RegistriesTab() {
  const { data = [], isPending } = useQuery({
    queryKey: ["registries"],
    queryFn: () => api.get<{ registries: Registry[] }>("/registries"),
    select: (d) => d.registries,
  });
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<Registry | undefined>();
  const remove = useAction((r: Registry) => api.delete(`/registries/${r.id}`), {
    invalidate: INVALIDATE,
    success: "Registry removed",
  });
  const openDialog = (registry?: Registry) => {
    setEditing(registry);
    setOpen(true);
  };
  const add = (
    <Button onClick={() => openDialog()}>
      <Plus />
      Add registry
    </Button>
  );

  return (
    <>
      {!isPending && data.length === 0 ? (
        <EmptyState icon={KeyRound} title="Private images need a sign-in, public ones do not">
          {add}
        </EmptyState>
      ) : (
        <Card>
          <CardContent className="divide-y">
            {data.map((registry) => (
              <div key={registry.id} className="flex items-center gap-3 py-3 first:pt-0 last:pb-0">
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{registry.host}</p>
                  <p className="text-muted-foreground truncate text-xs">{registry.username ?? "No username"}</p>
                </div>
                {registry.insecure && <Badge variant="outline">Plain HTTP</Badge>}
                <Button variant="ghost" size="icon" onClick={() => openDialog(registry)} aria-label="Edit">
                  <Pencil />
                </Button>
                <ConfirmAction
                  title={`Remove ${registry.host}?`}
                  description="Its images are checked without a sign-in from then on."
                  confirmLabel="Remove"
                  destructive
                  onConfirm={() => remove.mutateAsync(registry)}
                  trigger={
                    <Button variant="ghost" size="icon" className="text-destructive" aria-label="Remove">
                      <Trash2 />
                    </Button>
                  }
                />
              </div>
            ))}
          </CardContent>
          <CardFooter>{add}</CardFooter>
        </Card>
      )}
      <RegistryDialog open={open} onOpenChange={setOpen} registry={editing} />
    </>
  );
}

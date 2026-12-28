import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { CircleCheck, Loader2, RefreshCw } from "lucide-react";
import { SwitchRow } from "@/components/common";
import { CopyField } from "@/components/CopyField";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { useAction } from "@/lib/mutations";
import type { Enrollment, ServerItem } from "@/lib/types";

/** Shows how to install the agent on a server and waits until it connects. */
export function InstallDialog({ server, onClose }: { server: ServerItem | null; onClose: () => void }) {
  const serverId = server?.id;
  const enroll = useAction((id: string) => api.post<Enrollment>(`/servers/${id}/enroll`));
  const { mutate, reset } = enroll;
  const [allowUpdates, setAllowUpdates] = useState(false);
  const [allowBackups, setAllowBackups] = useState(false);
  useEffect(() => {
    reset();
    setAllowUpdates(server?.agent?.canUpdate ?? server?.autoUpdate ?? false);
    setAllowBackups(server?.agent?.canBackup ?? false);
    if (serverId) mutate(serverId);
  }, [serverId, mutate, reset]);

  const { data: agent } = useQuery({
    queryKey: ["servers", serverId, "install"],
    queryFn: () => api.get<{ server: ServerItem }>(`/servers/${serverId}`),
    select: (d) => d.server.agent,
    enabled: !!serverId,
    refetchInterval: 2_000,
  });
  // Reinstalling keeps the old agent listed until the new one paired, so its id tells them apart.
  const connected = !!agent?.connected && agent.id !== server?.agent?.id;
  const install = enroll.data;
  const withUpdates = allowBackups ? install?.withBoth : install?.withUpdates;
  const methods = allowUpdates ? withUpdates : allowBackups ? install?.withBackups : install;

  return (
    <Dialog open={!!server} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Install the agent on {server?.name}</DialogTitle>
        </DialogHeader>
        {!install && !enroll.isError && <Loader2 className="text-muted-foreground mx-auto my-8 size-5 animate-spin" />}
        {install && methods && (
          <Tabs defaultValue="docker" className="min-w-0">
            <TabsList className="mb-2">
              <TabsTrigger value="docker">Docker Compose</TabsTrigger>
              <TabsTrigger value="binary">Binary</TabsTrigger>
            </TabsList>
            <TabsContent value="docker" className="grid min-w-0 gap-3 text-sm">
              <p>Save as compose.yaml on the server, then run docker compose up -d in that folder.</p>
              <CopyField value={methods.compose} />
            </TabsContent>
            <TabsContent value="binary" className="grid min-w-0 gap-3 text-sm">
              <p>Run as root on the server. It needs Linux with systemd.</p>
              <CopyField value={methods.command} />
            </TabsContent>
          </Tabs>
        )}
        {install && (
          <>
            <SwitchRow
              label="Allow container updates"
              help="Lets DockerUC install newer builds, and start and stop containers on this server"
            >
              <Switch checked={allowUpdates} onCheckedChange={setAllowUpdates} />
            </SwitchRow>
            <SwitchRow label="Allow backups" help="Lets DockerUC copy and restore the data of containers">
              <Switch checked={allowBackups} onCheckedChange={setAllowBackups} />
            </SwitchRow>
          </>
        )}
        <DialogFooter className="items-center gap-3 sm:justify-between">
          {connected ? (
            <span className="text-success flex items-center gap-2 text-sm font-medium">
              <CircleCheck className="size-4" />
              Agent connected
            </span>
          ) : (
            <span className="text-muted-foreground flex items-center gap-2 text-sm">
              {install && (
                <>
                  <Loader2 className="size-4 animate-spin" />
                  Waiting for the agent. The token works until {formatDateTime(install.expiresAt)}.
                </>
              )}
            </span>
          )}
          {connected ? (
            <Button onClick={onClose}>Done</Button>
          ) : (
            <Button variant="outline" onClick={() => serverId && mutate(serverId)} disabled={enroll.isPending}>
              <RefreshCw />
              New token
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

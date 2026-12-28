import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Boxes, RefreshCw, Server } from "lucide-react";
import { useSearchParams } from "react-router";
import type { ImageStatus } from "@shared/images";
import { EmptyState, PageHeader, ToneBadge } from "@/components/common";
import { ImageTable } from "@/components/ImageTable";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/lib/api";
import { STATUS_LABELS } from "@/lib/images";
import { useAction } from "@/lib/mutations";
import type { ImageItem, ImagesResponse } from "@/lib/types";

const ALL = "all";
const STATUSES: ImageStatus[] = [
  "update",
  "major",
  "waiting",
  "prerelease",
  "current",
  "error",
  "skipped",
  "ignored",
  "pinned",
  "local",
  "unknown",
];

/** Images by server, keeping the order from the API. */
function byServer(images: ImageItem[]) {
  const groups = new Map<string, { id: string; name: string; images: ImageItem[] }>();
  for (const image of images) {
    const group = groups.get(image.serverId) ?? { id: image.serverId, name: image.serverName, images: [] };
    group.images.push(image);
    groups.set(image.serverId, group);
  }
  return [...groups.values()];
}

export function ImagesPage() {
  const { data, isPending } = useQuery({
    queryKey: ["images"],
    queryFn: () => api.get<ImagesResponse>("/images"),
    refetchInterval: ({ state: { data } }) => {
      const busy = data?.check.running || data?.images.some((image) => image.updating || image.busy);
      return busy ? 1_500 : 15_000;
    },
  });
  const [params, setParams] = useSearchParams();
  const [q, setQ] = useState("");
  const serverId = params.get("server") ?? ALL;
  const status = params.get("status") ?? ALL;
  const setFilter = (key: string, value: string) => {
    if (value === ALL) params.delete(key);
    else params.set(key, value);
    setParams(params, { replace: true });
  };

  const check = useAction(
    () => api.post("/images/check", serverId === ALL ? {} : { serverId }),
    { invalidate: [["images"]] },
  );

  if (isPending || !data) return <Skeleton className="h-64" />;
  const { images, check: progress } = data;
  if (images.length === 0) {
    return <EmptyState icon={Boxes} title="No images yet. They appear once an agent is connected." />;
  }

  const search = q.trim().toLowerCase();
  const shown = images.filter(
    (image) =>
      (serverId === ALL || image.serverId === serverId) &&
      (status === ALL || image.status === status) &&
      `${image.project} ${image.service} ${image.image}`.toLowerCase().includes(search),
  );

  return (
    <>
      <PageHeader title="Images">
        <Button onClick={() => check.mutate(undefined)} disabled={progress.running || check.isPending}>
          <RefreshCw className={progress.running ? "animate-spin" : ""} />
          {progress.running ? `Checking ${progress.done} of ${progress.total}` : "Check now"}
        </Button>
      </PageHeader>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search images"
          className="w-full sm:w-64"
        />
        <Select value={serverId} onValueChange={(v) => setFilter("server", v)}>
          <SelectTrigger className="w-full sm:w-44" aria-label="Server">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All servers</SelectItem>
            {byServer(images).map((server) => (
              <SelectItem key={server.id} value={server.id}>
                {server.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Select value={status} onValueChange={(v) => setFilter("status", v)}>
          <SelectTrigger className="w-full sm:w-44" aria-label="Status">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>Any status</SelectItem>
            {STATUSES.map((value) => (
              <SelectItem key={value} value={value}>
                {STATUS_LABELS[value]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <span className="text-muted-foreground ml-auto text-sm">
          {shown.length} {shown.length === 1 ? "service" : "services"}
        </span>
      </div>

      {shown.length === 0 && <EmptyState icon={Boxes} title="No images match" />}
      {byServer(shown).map((server) => {
        const updates = server.images.filter((image) => image.status === "update").length;
        return (
          <Card key={server.id} className="gap-3 pb-0">
            <CardHeader>
              <CardTitle className="flex items-center gap-2">
                <Server className="text-muted-foreground size-4" />
                {server.name}
              </CardTitle>
              {updates > 0 && (
                <CardAction>
                  <ToneBadge tone="info">
                    {updates} {updates === 1 ? "update" : "updates"}
                  </ToneBadge>
                </CardAction>
              )}
            </CardHeader>
            <ImageTable images={server.images} />
          </Card>
        );
      })}
    </>
  );
}

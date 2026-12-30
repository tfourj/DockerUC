import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Boxes, RefreshCw, Server } from "lucide-react";
import { Link, useSearchParams } from "react-router";
import type { ImageStatus } from "@shared/images";
import { updatesFirst } from "@shared/sort";
import { AutoUpdateBadge } from "@/components/AutoUpdate";
import { EmptyState, PageHeader, ToneBadge } from "@/components/common";
import { ImageTable } from "@/components/ImageTable";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/lib/api";
import { formatDateTime, timeAgo } from "@/lib/format";
import { changedSettings, STATUS_LABELS } from "@/lib/images";
import { useAction } from "@/lib/mutations";
import type { ImageItem, ImagesResponse } from "@/lib/types";
import { cn } from "@/lib/utils";

const ALL = "all";
/** Shows images with settings of their own instead of a status. */
const CHANGED = "changed";
const STATUSES: ImageStatus[] = [
  "update",
  "suggestion",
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

type ServerImages = { id: string; name: string; images: ImageItem[] };

/** Images by server, keeping the order from the API. */
function byServer(images: ImageItem[]): ServerImages[] {
  const groups = new Map<string, ServerImages>();
  for (const image of images) {
    const group = groups.get(image.serverId) ?? { id: image.serverId, name: image.serverName, images: [] };
    group.images.push(image);
    groups.set(image.serverId, group);
  }
  return [...groups.values()];
}

const countOf = (images: ImageItem[], status: ImageStatus) => images.filter((i) => i.status === status).length;

const autoOf = (images: ImageItem[]) => images.filter((image) => image.auto).length;

/** When images were last checked. Goes by the oldest check, as one image can be checked on its own. */
function CheckTimes({ images, next }: { images: ImageItem[]; next: string | null }) {
  const times = images.flatMap((image) => (image.checkedAt && !image.ignored ? [Date.parse(image.checkedAt)] : []));
  if (!times.length) return null;
  const last = Math.min(...times);
  const soon = next && Date.parse(next) < Date.now() + 60_000;
  return (
    <span className="text-muted-foreground text-sm">
      <span title={formatDateTime(last)}>Last check {timeAgo(last)}</span>
      {next && <span title={formatDateTime(next)}>, next {soon ? "soon" : timeAgo(next)}</span>}
    </span>
  );
}

/** A server with its numbers, which opens its services. */
function ServerBox({ server }: { server: ServerImages }) {
  const { images } = server;
  const updates = countOf(images, "update");
  const suggestions = countOf(images, "suggestion");
  const failed = countOf(images, "error");
  const stats = [
    { label: "Services", value: images.length },
    { label: "Updates", value: updates, color: "text-info" },
    { label: "Suggestions", value: suggestions },
    { label: "Failed", value: failed, color: "text-destructive" },
  ];
  return (
    <Link to={`/images?server=${server.id}`} className="group rounded-xl">
      <Card className="group-hover:bg-accent/50 h-full gap-4 transition-colors">
        <CardHeader>
          <CardTitle className="flex min-w-0 items-center gap-2 leading-6">
            <Server className="text-muted-foreground size-4 shrink-0" />
            <span className="truncate">{server.name}</span>
          </CardTitle>
          <CardAction className="flex items-center gap-1.5">
            <AutoUpdateBadge auto={autoOf(images)} services={images.length} />
            {updates + failed === 0 && <ToneBadge tone="success">Up to date</ToneBadge>}
          </CardAction>
        </CardHeader>
        <CardContent>
          <dl className="flex justify-between gap-2">
            {stats.map(({ label, value, color }) => (
              <div key={label}>
                <dt className="text-muted-foreground text-xs">{label}</dt>
                <dd className={cn("text-2xl font-semibold tabular-nums", value > 0 && color)}>{value}</dd>
              </div>
            ))}
          </dl>
        </CardContent>
      </Card>
    </Link>
  );
}

/** The services of a server. The name is left out where the page already shows it. */
function ServerServices({ server, named }: { server: ServerImages; named: boolean }) {
  const updates = countOf(server.images, "update");
  return (
    <Card className={named ? "gap-3 pb-0" : "py-0"}>
      {named && (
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
      )}
      <ImageTable images={updatesFirst(server.images)} />
    </Card>
  );
}

export function ImagesPage() {
  const [params] = useSearchParams();
  const serverId = params.get("server");
  // Each server starts with an empty search.
  return <ImagesView key={serverId} serverId={serverId} />;
}

function ImagesView({ serverId }: { serverId: string | null }) {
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
  const status = params.get("status") ?? ALL;
  const setStatus = (value: string) => {
    if (value === ALL) params.delete("status");
    else params.set("status", value);
    setParams(params, { replace: true });
  };

  const check = useAction(() => api.post("/images/check", serverId ? { serverId } : {}), {
    invalidate: [["images"]],
  });

  if (isPending || !data) return <Skeleton className="h-64" />;
  const { check: progress } = data;
  if (data.images.length === 0) {
    return <EmptyState icon={Boxes} title="No images yet. They appear once an agent is connected." />;
  }

  const images = serverId ? data.images.filter((image) => image.serverId === serverId) : data.images;
  const search = q.trim().toLowerCase();
  const shown = images.filter((image) => {
    const texts = [image.projectName, image.serviceName, image.project, image.service, image.image];
    const matches = status === CHANGED ? changedSettings(image).length > 0 : image.status === status;
    return (status === ALL || matches) && texts.some((text) => text.toLowerCase().includes(search));
  });
  // Without a server, a search or status looks through all of them.
  const boxes = !serverId && !search && status === ALL;

  return (
    <>
      <PageHeader
        title={
          serverId ? (
            <span className="flex items-center gap-2">
              <Button asChild variant="ghost" size="icon" aria-label="Back to all servers">
                <Link to="/images">
                  <ArrowLeft />
                </Link>
              </Button>
              {images[0]?.serverName ?? "Images"}
              <AutoUpdateBadge auto={autoOf(images)} services={images.length} />
            </span>
          ) : (
            "Images"
          )
        }
      >
        <Button onClick={() => check.mutate(undefined)} disabled={progress.running || check.isPending}>
          <RefreshCw className={progress.running ? "animate-spin" : ""} />
          {progress.running ? `Checking ${progress.done} of ${progress.total}` : "Check now"}
        </Button>
      </PageHeader>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={serverId ? "Search images" : "Search all servers"}
          className="w-full sm:w-64"
        />
        <Select value={status} onValueChange={setStatus}>
          <SelectTrigger className="w-full sm:w-44" aria-label="Status">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>Any status</SelectItem>
            <SelectItem value={CHANGED}>Changed settings</SelectItem>
            <SelectSeparator />
            {STATUSES.map((value) => (
              <SelectItem key={value} value={value}>
                {STATUS_LABELS[value]}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <div className="ml-auto flex flex-wrap justify-end gap-x-4">
          <CheckTimes images={images} next={serverId ? null : data.nextCheckAt} />
          <span className="text-muted-foreground text-sm">
            {shown.length} {shown.length === 1 ? "service" : "services"}
          </span>
        </div>
      </div>

      {shown.length === 0 && <EmptyState icon={Boxes} title="No images match" />}
      {boxes ? (
        <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
          {byServer(shown).map((server) => (
            <ServerBox key={server.id} server={server} />
          ))}
        </div>
      ) : (
        byServer(shown).map((server) => <ServerServices key={server.id} server={server} named={!serverId} />)
      )}
    </>
  );
}

import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { Activity, Boxes, CircleArrowUp, Server } from "lucide-react";
import { serviceLabel } from "@shared/names";
import { EmptyState, StatCard, ToneBadge, type Tone } from "@/components/common";
import { EventSummary } from "@/components/EventRow";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { UpdatesChart } from "@/components/UpdatesChart";
import { api } from "@/lib/api";
import { formatDateTime, timeAgo } from "@/lib/format";
import { latestLabel, LEVEL_LABELS } from "@/lib/images";
import type { ImageItem, Overview } from "@/lib/types";

type Alert = { key: string; tone: Tone; label: string; text: string };

/** Everything that keeps updates from being seen, most serious first. */
function alerts({ servers, failed }: Overview): Alert[] {
  const out: Alert[] = [];
  for (const server of servers) {
    if (!server.hasAgent) out.push({ key: server.id, tone: "muted", label: "No agent", text: server.name });
    else if (!server.online) out.push({ key: server.id, tone: "error", label: "Offline", text: server.name });
    else if (server.dockerError) {
      const text = `${server.name} · ${server.dockerError}`;
      out.push({ key: server.id, tone: "error", label: "Docker", text });
    }
  }
  // An image used on several servers fails once.
  const images = new Map(failed.map((image) => [image.image, image]));
  for (const { image, checkError } of images.values()) {
    out.push({ key: image, tone: "warning", label: "Check failed", text: `${image} · ${checkError}` });
  }
  return out;
}

function UpdateRow({ image }: { image: ImageItem }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2.5 text-sm">
      <div className="min-w-0">
        <p className="truncate font-medium">{serviceLabel(image)}</p>
        <p className="text-muted-foreground truncate text-xs">{image.serverName}</p>
      </div>
      <div className="flex items-center gap-2">
        <span className="font-mono text-xs">
          <span className="text-muted-foreground">{image.current ?? "-"} → </span>
          <span className="font-semibold">{latestLabel(image)}</span>
        </span>
        {image.level && <Badge variant="outline">{LEVEL_LABELS[image.level]}</Badge>}
      </div>
    </div>
  );
}

function WaitingHint({ waiting: { count, readyAt } }: Pick<Overview, "waiting">) {
  if (!count) return null;
  return (
    <Link
      to="/images?status=waiting"
      className="hover:text-foreground hover:underline"
      title={readyAt ? `Next one is old enough ${formatDateTime(readyAt)}` : undefined}
    >
      {count} waiting{readyAt && `, next ${timeAgo(readyAt)}`}
    </Link>
  );
}

const MAX_UPDATES = 12;

export function DashboardPage() {
  const { data, isPending } = useQuery({
    queryKey: ["overview"],
    queryFn: () => api.get<Overview>("/overview"),
    refetchInterval: 10_000,
  });

  if (isPending || !data) {
    return (
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {Array.from({ length: 4 }, (_, i) => (
          <Skeleton key={i} className="h-24" />
        ))}
      </div>
    );
  }

  const { counts, servers, updates, waiting } = data;
  if (servers.length === 0) {
    return (
      <EmptyState icon={Server} title="No servers yet">
        <Button asChild>
          <Link to="/servers">Add a server</Link>
        </Button>
      </EmptyState>
    );
  }

  const list = alerts(data);
  const online = servers.filter((s) => s.online).length;
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard
          label="Updates"
          value={updates.length}
          hint={waiting.count > 0 && <WaitingHint waiting={waiting} />}
          icon={CircleArrowUp}
          tone={updates.length ? "info" : "success"}
        />
        <StatCard label="Services" value={counts.services} hint={`${counts.projects} projects`} icon={Boxes} />
        <StatCard
          label="Servers online"
          value={`${online}/${servers.length}`}
          icon={Server}
          tone={online < servers.length ? "warning" : "success"}
        />
        <StatCard label="Events today" value={counts.eventsToday} icon={Activity} tone="info" />
      </div>

      {list.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle>Needs attention</CardTitle>
          </CardHeader>
          <CardContent className="grid gap-2">
            {list.map((a) => (
              <div key={a.key} className="flex min-w-0 items-center gap-3 text-sm">
                <ToneBadge tone={a.tone} className="shrink-0">
                  {a.label}
                </ToneBadge>
                <span className="min-w-0 truncate" title={a.text}>
                  {a.text}
                </span>
              </div>
            ))}
          </CardContent>
        </Card>
      )}

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-5">
        <Card className="min-w-0 self-start xl:col-span-3">
          <CardHeader>
            <CardTitle>Available updates</CardTitle>
            <CardAction>
              <Button variant="ghost" size="sm" asChild>
                <Link to="/images?status=update">View all</Link>
              </Button>
            </CardAction>
          </CardHeader>
          <CardContent>
            {updates.length === 0 && (
              <p className="text-muted-foreground text-sm">
                {waiting.count ? "No update is old enough yet" : "Everything is up to date"}
              </p>
            )}
            <div className="divide-y">
              {updates.slice(0, MAX_UPDATES).map((image) => (
                <UpdateRow key={image.id} image={image} />
              ))}
            </div>
            {updates.length > MAX_UPDATES && (
              <p className="text-muted-foreground pt-3 text-xs">{updates.length - MAX_UPDATES} more</p>
            )}
          </CardContent>
        </Card>

        <div className="grid min-w-0 grid-cols-1 content-start gap-4 xl:col-span-2">
          <Card>
            <CardHeader>
              <CardTitle>Updates installed</CardTitle>
            </CardHeader>
            <CardContent>
              <UpdatesChart data={data.history} />
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>Recent events</CardTitle>
              <CardAction>
                <Button variant="ghost" size="sm" asChild>
                  <Link to="/events">View all</Link>
                </Button>
              </CardAction>
            </CardHeader>
            <CardContent>
              {data.recentEvents.length === 0 ? (
                <p className="text-muted-foreground text-sm">No events yet</p>
              ) : (
                <div className="divide-y">
                  {data.recentEvents.map((e) => (
                    <EventSummary key={e.id} event={e} />
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    </>
  );
}

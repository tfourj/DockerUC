import { useQuery } from "@tanstack/react-query";
import { CircleCheck, CircleX, Clock, EyeOff, ListChecks, RefreshCw } from "lucide-react";
import { CHECK_REASON_LABELS } from "@shared/checks";
import { serviceLabel } from "@shared/names";
import { EmptyState, PageHeader, StatCard, ToneBadge } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { api } from "@/lib/api";
import { formatDateTime, formatDuration, timeAgo } from "@/lib/format";
import { STATUS_LABELS } from "@/lib/images";
import { useAction } from "@/lib/mutations";
import type { CheckRun, ChecksResponse } from "@/lib/types";

/** Failures listed per run. */
const MAX_FAILURES = 5;

/** The latest result of each image, whichever run it was in. */
function CheckStats({ data: { images, unchecked, runs, nextCheckAt } }: { data: ChecksResponse }) {
  const failed = images.filter((image) => image.error).length;
  const good = images.filter((image) => image.checkedAt && !image.error).length;
  const next = nextCheckAt && (Date.parse(nextCheckAt) < Date.now() + 60_000 ? "soon" : timeAgo(nextCheckAt));
  // Images were checked before runs were recorded.
  const checkedAt = images.map((image) => image.checkedAt ?? "").toSorted();
  const last = runs[0]?.finishedAt ?? checkedAt.at(-1);
  return (
    <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
      <StatCard label="Last check" value={timeAgo(last)} hint={next && `Next ${next}`} icon={Clock} />
      <StatCard
        label="Successful"
        value={good}
        hint={`of ${images.length} images`}
        icon={CircleCheck}
        tone={good ? "success" : "muted"}
      />
      <StatCard label="Failed" value={failed} icon={CircleX} tone={failed ? "error" : "muted"} />
      <StatCard label="Not checked" value={unchecked.length} hint="services" icon={EyeOff} />
    </div>
  );
}

function FailedImages({ images }: Pick<ChecksResponse, "images">) {
  const failed = images.filter((image) => image.error);
  if (!failed.length) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Failed</CardTitle>
      </CardHeader>
      <CardContent className="divide-y">
        {failed.map((image) => (
          <div key={image.key} className="py-2.5 text-sm first:pt-0 last:pb-0">
            <p className="font-mono text-xs break-all">{image.key}</p>
            <p className="text-destructive mt-0.5 break-words">{image.error}</p>
            <p className="text-muted-foreground text-xs" title={formatDateTime(image.checkedAt)}>
              {image.failures > 1 ? `${image.failures} times in a row, last ` : ""}
              {timeAgo(image.checkedAt)}
            </p>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

function UncheckedServices({ unchecked }: Pick<ChecksResponse, "unchecked">) {
  if (!unchecked.length) return null;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Not checked</CardTitle>
      </CardHeader>
      <CardContent className="divide-y">
        {unchecked.map((service) => (
          <div key={service.id} className="flex items-center gap-3 py-2.5 text-sm first:pt-0 last:pb-0">
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium">{serviceLabel(service)}</p>
              <p className="text-muted-foreground truncate text-xs">
                {service.serverName} · {service.image}
              </p>
            </div>
            <ToneBadge tone="muted">{STATUS_LABELS[service.status]}</ToneBadge>
          </div>
        ))}
      </CardContent>
    </Card>
  );
}

function RunResult({ run: { images, failures } }: { run: CheckRun }) {
  if (!failures.length) return <ToneBadge tone="success">Successful</ToneBadge>;
  const more = failures.length - MAX_FAILURES;
  return (
    <>
      <ToneBadge tone={failures.length === images ? "error" : "warning"}>{failures.length} failed</ToneBadge>
      <div className="text-muted-foreground mt-1 space-y-0.5 text-xs break-words">
        {failures.slice(0, MAX_FAILURES).map(({ key, error }) => (
          <p key={key}>
            {key}: {error}
          </p>
        ))}
        {more > 0 && <p>and {more} more</p>}
      </div>
    </>
  );
}

function RecentRuns({ runs }: Pick<ChecksResponse, "runs">) {
  return (
    <Card className="py-0">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="pl-4">Time</TableHead>
            <TableHead className="hidden sm:table-cell">Reason</TableHead>
            <TableHead>Images</TableHead>
            <TableHead title="Images with a new build or version">New</TableHead>
            <TableHead>Result</TableHead>
            <TableHead className="hidden pr-4 md:table-cell">Duration</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {runs.map((run) => (
            <TableRow key={run.id} className="[&>td]:align-top">
              <TableCell className="text-muted-foreground pl-4 text-xs" title={formatDateTime(run.finishedAt)}>
                {timeAgo(run.finishedAt)}
              </TableCell>
              <TableCell className="hidden sm:table-cell">{CHECK_REASON_LABELS[run.reason]}</TableCell>
              <TableCell>{run.images}</TableCell>
              <TableCell>{run.changed}</TableCell>
              <TableCell className="whitespace-normal">
                <RunResult run={run} />
              </TableCell>
              <TableCell className="text-muted-foreground hidden pr-4 md:table-cell">
                {formatDuration(Date.parse(run.finishedAt) - Date.parse(run.startedAt))}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Card>
  );
}

export function ChecksPage() {
  const { data } = useQuery({
    queryKey: ["checks"],
    queryFn: () => api.get<ChecksResponse>("/checks"),
    refetchInterval: ({ state: { data } }) => (data?.check.running ? 1_500 : 15_000),
  });
  const check = useAction(() => api.post("/images/check"), { invalidate: [["checks"], ["images"]] });
  if (!data) return <Skeleton className="h-64" />;
  const { check: progress, images, unchecked, runs } = data;
  return (
    <>
      <PageHeader title="Checks">
        <Button
          onClick={() => check.mutate(undefined)}
          disabled={progress.running || check.isPending || !images.length}
        >
          <RefreshCw className={progress.running ? "animate-spin" : ""} />
          {progress.running ? `Checking ${progress.done} of ${progress.total}` : "Check now"}
        </Button>
      </PageHeader>
      <CheckStats data={data} />
      <FailedImages images={images} />
      {runs.length ? <RecentRuns runs={runs} /> : <EmptyState icon={ListChecks} title="No checks recorded yet" />}
      <UncheckedServices unchecked={unchecked} />
    </>
  );
}

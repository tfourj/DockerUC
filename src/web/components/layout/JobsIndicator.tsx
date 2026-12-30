import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronUp, Loader2 } from "lucide-react";
import { Link } from "react-router";
import type { Job, JobKind, JobsResponse } from "@shared/jobs";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { api } from "@/lib/api";
import { formatDuration } from "@/lib/format";
import { cn } from "@/lib/utils";

const LABELS: Record<JobKind, string> = {
  update: "Updating",
  backup: "Backing up",
  restore: "Restoring",
  verify: "Verifying the backup of",
  check: "Checking images",
  script: "Running scripts of",
  agent: "Updating the agent on",
};

const titleOf = ({ kind, name }: Job) => `${LABELS[kind]} ${name}`.trim();

/** The page that shows more about a job. */
function pageOf({ kind, serverId, backupKind }: Job): string {
  if (kind === "update") return `/images?server=${serverId}`;
  if (kind === "check") return "/checks";
  if (kind === "script") return "/scripts";
  if (kind === "agent") return "/servers";
  return `/backups?tab=${backupKind}`;
}

function JobRow({ job, now, onOpen }: { job: Job; now: number; onOpen: () => void }) {
  const { serverName, detail, startedAt, progress } = job;
  const about = [serverName, detail].filter(Boolean).join(", ");
  const side = progress ? `${progress.done} of ${progress.total}` : startedAt && formatDuration(now - startedAt);
  return (
    <li>
      <Link to={pageOf(job)} onClick={onOpen} className="hover:bg-accent block px-4 py-2.5">
        <span className="flex items-baseline justify-between gap-3 text-sm">
          <span className="min-w-0 font-medium break-words">{titleOf(job)}</span>
          {side && <span className="text-muted-foreground shrink-0 text-xs tabular-nums">{side}</span>}
        </span>
        {about && <span className="text-muted-foreground block text-xs">{about}</span>}
        {progress && (
          <span className="bg-muted mt-1.5 block h-1 overflow-hidden rounded-full">
            <span
              className="bg-info block h-full rounded-full transition-[width]"
              style={{ width: `${(100 * progress.done) / Math.max(1, progress.total)}%` }}
            />
          </span>
        )}
      </Link>
    </li>
  );
}

/** Floats over every page while something is running. A click lists all of it. */
export function JobsIndicator() {
  const [open, setOpen] = useState(false);
  const { data } = useQuery({
    queryKey: ["jobs"],
    queryFn: () => api.get<JobsResponse>("/jobs"),
    refetchInterval: ({ state }) => (state.data?.jobs.length ? 2_000 : 5_000),
  });
  const jobs = data?.jobs ?? [];
  // An open list stays, so that it does not vanish while it is read.
  if (!data || (!jobs.length && !open)) return null;
  const label = jobs.length === 1 ? titleOf(jobs[0]!) : `${jobs.length} jobs running`;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="outline"
          className={cn(
            "bg-popover dark:bg-popover fixed right-4 bottom-4 z-30",
            "max-w-[calc(100vw-2rem)] rounded-full shadow-lg",
          )}
        >
          {jobs.length > 0 && <Loader2 className="text-info animate-spin" />}
          <span className="truncate">{jobs.length ? label : "Nothing is running"}</span>
          <ChevronUp className={cn("text-muted-foreground transition-transform", open && "rotate-180")} />
        </Button>
      </PopoverTrigger>
      <PopoverContent side="top" align="end" sideOffset={8} className="w-80 max-w-[calc(100vw-2rem)] p-0">
        {jobs.length ? (
          <ul className="max-h-[50vh] divide-y overflow-y-auto" aria-label="Running jobs">
            {jobs.map((job) => (
              <JobRow key={job.id} job={job} now={data.now} onOpen={() => setOpen(false)} />
            ))}
          </ul>
        ) : (
          <p className="text-muted-foreground px-4 py-3 text-sm">Everything is done</p>
        )}
        {data.queued > 0 && (
          <Link
            to="/images?status=update"
            onClick={() => setOpen(false)}
            className="text-muted-foreground hover:bg-accent block border-t px-4 py-2 text-xs"
          >
            {data.queued} {data.queued === 1 ? "update" : "updates"} queued
          </Link>
        )}
      </PopoverContent>
    </Popover>
  );
}

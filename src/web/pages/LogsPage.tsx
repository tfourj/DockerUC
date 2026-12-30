import { useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Download, Pause, Play, ScrollText } from "lucide-react";
import type { LogEntry, LogLevel } from "@shared/log-buffer";
import { EmptyState, ToneBadge, type Tone } from "@/components/common";
import { Pager } from "@/components/Pager";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { api } from "@/lib/api";
import { withTimePreferences } from "@/lib/format";
import { useAction } from "@/lib/mutations";

type LogsResponse = {
  entries: LogEntry[];
  total: number;
  page: number;
  pages: number;
  lastId: number;
  scopes: string[];
};

const POLL_MS = 3_000;
const PAGE_SIZE = 50;
const ALL = "all";
const LEVEL_TONE: Record<LogLevel, Tone> = { debug: "muted", info: "info", warn: "warning", error: "error" };

const timeOf = (iso: string) =>
  new Date(iso).toLocaleString(undefined, withTimePreferences({ dateStyle: "medium", timeStyle: "medium" }));

export function LogsPage() {
  const [page, setPage] = useState(1);
  const [level, setLevel] = useState(ALL);
  const [scope, setScope] = useState(ALL);
  const [q, setQ] = useState("");
  /** The newest line when it was paused. Later ones are left out, so that the pages stay in place. */
  const [until, setUntil] = useState<number | null>(null);
  const paused = until !== null;

  const filters = new URLSearchParams();
  if (level !== ALL) filters.set("level", level);
  if (scope !== ALL) filters.set("scope", scope);
  if (q.trim()) filters.set("q", q.trim());
  if (until) filters.set("until", String(until));
  const params = new URLSearchParams(filters);
  params.set("page", String(page));
  params.set("pageSize", String(PAGE_SIZE));

  const { data, isPending } = useQuery({
    queryKey: ["logs", params.toString()],
    queryFn: () => api.get<LogsResponse>(`/logs?${params}`),
    placeholderData: keepPreviousData,
    refetchInterval: paused ? false : POLL_MS,
  });
  const reset = <T,>(fn: (v: T) => void) => (v: T) => {
    fn(v);
    setPage(1);
  };

  const download = useAction(async () => {
    const { entries } = await api.get<LogsResponse>(`/logs?${filters}`);
    const lines = entries.reverse().map((e) => JSON.stringify(e));
    const url = URL.createObjectURL(new Blob([lines.join("\n")], { type: "application/x-ndjson" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `dockeruc-logs-${new Date().toISOString().slice(0, 19)}.jsonl`;
    a.click();
    URL.revokeObjectURL(url);
  });

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Select value={level} onValueChange={reset(setLevel)}>
          <SelectTrigger className="w-36">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All levels</SelectItem>
            <SelectItem value="info">Info and up</SelectItem>
            <SelectItem value="warn">Warnings and up</SelectItem>
            <SelectItem value="error">Errors</SelectItem>
          </SelectContent>
        </Select>
        <Select value={scope} onValueChange={reset(setScope)}>
          <SelectTrigger className="w-40">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>All areas</SelectItem>
            {data?.scopes.map((s) => (
              <SelectItem key={s} value={s}>
                {s}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Input className="w-56" placeholder="Search" value={q} onChange={(e) => reset(setQ)(e.target.value)} />
        <div className="ml-auto flex items-center gap-2">
          <span className="text-muted-foreground text-sm">{data?.total ?? 0} lines</span>
          <Button variant="outline" onClick={() => setUntil(paused ? null : data!.lastId)} disabled={!data}>
            {paused ? <Play /> : <Pause />}
            {paused ? "Resume" : "Pause"}
          </Button>
          <Button variant="outline" onClick={() => download.mutate(undefined)} disabled={!data?.total}>
            <Download />
            Download
          </Button>
        </div>
      </div>
      {!isPending && !data?.entries.length ? (
        <EmptyState icon={ScrollText} title="No log lines" />
      ) : (
        <Card className="gap-0 overflow-hidden py-0">
          <div className="divide-y font-mono text-xs">
            {data?.entries.map((e) => (
              <div key={e.id} className="grid gap-1 px-4 py-2 sm:grid-cols-[12rem_4.5rem_6rem_1fr] sm:gap-3">
                <time className="text-muted-foreground">{timeOf(e.time)}</time>
                <span>
                  <ToneBadge tone={LEVEL_TONE[e.level]}>{e.level}</ToneBadge>
                </span>
                <span className="text-muted-foreground truncate">{e.scope}</span>
                <span className="min-w-0 break-words">
                  {e.msg}
                  {Object.keys(e.fields).length > 0 && (
                    <span className="text-muted-foreground"> {JSON.stringify(e.fields)}</span>
                  )}
                </span>
              </div>
            ))}
          </div>
        </Card>
      )}
      <Pager page={data?.page ?? page} pages={data?.pages ?? 1} onChange={setPage} />
    </>
  );
}

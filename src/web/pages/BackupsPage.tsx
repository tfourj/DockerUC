import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Archive, Plus } from "lucide-react";
import { Link, useSearchParams } from "react-router";
import { BACKUP_KINDS, type BackupKind } from "@shared/backups";
import { BackupTable, isActive, type Blocked } from "@/components/BackupTable";
import { EmptyState } from "@/components/common";
import { ScheduleList } from "@/components/ScheduleList";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { api } from "@/lib/api";
import type { Backup, BackupSchedule, BackupsResponse, SchedulesResponse } from "@/lib/types";
import { BackupDialog } from "./BackupDialog";
import { ScheduleDialog } from "./ScheduleDialog";

const TAB_LABELS: Record<BackupKind, string> = { daily: "Daily", update: "Updates", manual: "By hand" };

type DailyProps = {
  backups: Backup[];
  schedules: BackupSchedule[];
  blocked: Blocked;
  onEdit: (schedule: BackupSchedule) => void;
};

function DailyTab({ backups, schedules, blocked, onEdit }: DailyProps) {
  if (!schedules.length && !backups.length) return <EmptyState icon={Archive} title="No daily backups yet" />;
  return (
    <div className="grid gap-4">
      {schedules.length > 0 && <ScheduleList schedules={schedules} blocked={blocked} onEdit={onEdit} />}
      {backups.length > 0 && <BackupTable backups={backups} blocked={blocked} grouped />}
    </div>
  );
}

function PlainTab({ backups, blocked }: { backups: Backup[]; blocked: Blocked }) {
  if (!backups.length) return <EmptyState icon={Archive} title="No backups yet" />;
  return <BackupTable backups={backups} blocked={blocked} />;
}

export function BackupsPage() {
  const [params, setParams] = useSearchParams();
  const [manualOpen, setManualOpen] = useState(false);
  const [editing, setEditing] = useState<BackupSchedule | "new" | null>(null);
  const { data } = useQuery({
    queryKey: ["backups"],
    queryFn: () => api.get<BackupsResponse>("/backups"),
    refetchInterval: ({ state: { data } }) => (data?.backups.some((b) => isActive(b) || b.verifying) ? 2_000 : 15_000),
  });
  const daily = useQuery({
    queryKey: ["schedules"],
    queryFn: () => api.get<SchedulesResponse>("/backups/schedules"),
    refetchInterval: 15_000,
  });
  if (!data || !daily.data) return <Skeleton className="h-64" />;
  const { backups, storage } = data;
  const { schedules, timezone } = daily.data;
  if (!storage && backups.length === 0 && schedules.length === 0) {
    return (
      <EmptyState icon={Archive} title="Backups need an S3 storage">
        <Button asChild>
          <Link to="/settings?tab=backups">Set up storage</Link>
        </Button>
      </EmptyState>
    );
  }
  const tab = BACKUP_KINDS.find((kind) => kind === params.get("tab")) ?? "daily";
  const busyServers = new Set(backups.filter(isActive).map((backup) => backup.serverId));
  const blocked = { storage: !!storage, busyServers, verifying: backups.some((backup) => backup.verifying) };
  const ofKind = (kind: BackupKind) => backups.filter((backup) => backup.kind === kind);
  return (
    <>
      <Tabs value={tab} onValueChange={(next) => setParams({ tab: next }, { replace: true })} className="gap-4">
        <div className="flex min-h-9 flex-wrap items-center justify-between gap-3">
          <TabsList>
            {BACKUP_KINDS.map((kind) => (
              <TabsTrigger key={kind} value={kind}>
                {TAB_LABELS[kind]}
              </TabsTrigger>
            ))}
          </TabsList>
          {tab === "daily" && (
            <Button onClick={() => setEditing("new")} disabled={!storage}>
              <Plus />
              Add daily backup
            </Button>
          )}
          {tab === "manual" && (
            <Button onClick={() => setManualOpen(true)} disabled={!storage}>
              <Plus />
              Back up now
            </Button>
          )}
        </div>
        <TabsContent value="daily">
          <DailyTab backups={ofKind("daily")} schedules={schedules} blocked={blocked} onEdit={setEditing} />
        </TabsContent>
        <TabsContent value="update">
          <PlainTab backups={ofKind("update")} blocked={blocked} />
        </TabsContent>
        <TabsContent value="manual">
          <PlainTab backups={ofKind("manual")} blocked={blocked} />
        </TabsContent>
      </Tabs>
      <BackupDialog open={manualOpen} onOpenChange={setManualOpen} />
      {editing && (
        <ScheduleDialog
          schedule={editing === "new" ? undefined : editing}
          schedules={schedules}
          timezone={timezone}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}

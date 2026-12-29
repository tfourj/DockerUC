import { Pencil, Play, Trash2 } from "lucide-react";
import { ConfirmAction } from "@/components/confirm";
import { HintButton } from "@/components/HintButton";
import { Card, CardContent } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import { api } from "@/lib/api";
import { formatDateTime } from "@/lib/format";
import { useAction } from "@/lib/mutations";
import type { BackupSchedule } from "@/lib/types";
import type { Blocked } from "./BackupTable";

function keeps({ keepLast, keepDaily, keepWeekly, keepMonthly }: BackupSchedule): string {
  const rules: [number, string][] = [
    [keepLast, "latest"],
    [keepDaily, "daily"],
    [keepWeekly, "weekly"],
    [keepMonthly, "monthly"],
  ];
  return `Keeps ${rules.flatMap(([count, name]) => (count ? `${count} ${name}` : [])).join(", ")}`;
}

function RunButton({ schedule, blocked }: { schedule: BackupSchedule; blocked: string | null }) {
  const run = useAction(() => api.post(`/backups/schedules/${schedule.id}/run`), {
    invalidate: [["backups"], ["schedules"], ["images"]],
    success: "Backup started",
  });
  return (
    <HintButton
      title="Back up now"
      hint="Makes a daily backup now. It counts for what is kept."
      blocked={blocked}
      aria-label={`Back up ${schedule.name} now`}
      onClick={() => run.mutate(undefined)}
    >
      <Play />
    </HintButton>
  );
}

function RemoveButton({ schedule }: { schedule: BackupSchedule }) {
  const remove = useAction(() => api.delete(`/backups/schedules/${schedule.id}`), {
    invalidate: [["schedules"]],
    success: "Daily backup removed",
  });
  return (
    <ConfirmAction
      title={`Stop daily backups of ${schedule.name}?`}
      description="The backups made so far stay until you delete them."
      confirmLabel="Remove"
      destructive
      onConfirm={() => remove.mutateAsync(undefined).catch(() => {})}
      trigger={
        <HintButton
          title="Remove"
          hint="Stops the daily backups. Those made so far stay. Asks first."
          className="text-destructive"
          aria-label={`Remove the daily backup of ${schedule.name}`}
        >
          <Trash2 />
        </HintButton>
      }
    />
  );
}

type RowProps = { schedule: BackupSchedule; blocked: Blocked; onEdit: () => void };

function ScheduleRow({ schedule, blocked, onEdit }: RowProps) {
  const { name, serverName, serverId, enabled, time, stop, folders, keepLast, keepDaily, keepWeekly, keepMonthly } =
    schedule;
  const toggle = useAction(
    (next: boolean) => {
      const settings = { time, stop, folders, keepLast, keepDaily, keepWeekly, keepMonthly };
      return api.put(`/backups/schedules/${schedule.id}`, { ...settings, enabled: next });
    },
    { invalidate: [["schedules"]] },
  );
  const noStorage = blocked.storage ? null : "No backup storage is set up";
  const busy = blocked.busyServers.has(serverId) ? "A backup or restore is running on this server" : null;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 py-3 first:pt-0 last:pb-0">
      <div className="min-w-0 flex-1 basis-48 space-y-0.5">
        <p className="truncate text-sm font-medium">
          {name} <span className="text-muted-foreground font-normal">on {serverName}</span>
        </p>
        <p className="text-muted-foreground text-xs">{keeps(schedule)}</p>
        {schedule.waiting ? (
          <p className="text-warning text-xs">Waiting: {schedule.waiting}</p>
        ) : (
          <p className="text-muted-foreground text-xs">
            {schedule.nextRunAt ? `Next ${formatDateTime(schedule.nextRunAt)}` : "Paused"}
          </p>
        )}
      </div>
      <div className="flex items-center">
        <Switch
          className="mr-2"
          checked={enabled}
          disabled={toggle.isPending}
          onCheckedChange={(next) => toggle.mutate(next)}
          aria-label={`Daily backup of ${name}`}
        />
        <RunButton schedule={schedule} blocked={noStorage ?? busy} />
        <HintButton title="Edit" hint="Time, options and what is kept" aria-label={`Edit ${name}`} onClick={onEdit}>
          <Pencil />
        </HintButton>
        <RemoveButton schedule={schedule} />
      </div>
    </div>
  );
}

type Props = { schedules: BackupSchedule[]; blocked: Blocked; onEdit: (schedule: BackupSchedule) => void };

/** Projects with daily backups. */
export function ScheduleList({ schedules, blocked, onEdit }: Props) {
  return (
    <Card>
      <CardContent className="divide-y">
        {schedules.map((schedule) => (
          <ScheduleRow key={schedule.id} schedule={schedule} blocked={blocked} onEdit={() => onEdit(schedule)} />
        ))}
      </CardContent>
    </Card>
  );
}

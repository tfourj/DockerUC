import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { DEFAULT_RETENTION, type Retention } from "@shared/backups";
import { BackupSwitches } from "@/components/BackupSwitches";
import { Field } from "@/components/common";
import { NumberInput } from "@/components/NumberInput";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { api } from "@/lib/api";
import { idOf, NO_SCOPES, scopesOf, type Scope } from "@/lib/backups";
import { useAction } from "@/lib/mutations";
import type { BackupSchedule, ImagesResponse, ScheduleSettings } from "@/lib/types";

const DEFAULTS: ScheduleSettings = { enabled: true, time: "03:00", stop: false, folders: true, ...DEFAULT_RETENTION };

const RULES: { key: keyof Retention; label: string; max: number }[] = [
  { key: "keepLast", label: "Latest", max: 100 },
  { key: "keepDaily", label: "Daily", max: 366 },
  { key: "keepWeekly", label: "Weekly", max: 520 },
  { key: "keepMonthly", label: "Monthly", max: 120 },
];

function settingsOf(schedule: BackupSchedule): ScheduleSettings {
  const { enabled, time, stop, folders, keepLast, keepDaily, keepWeekly, keepMonthly } = schedule;
  return { enabled, time, stop, folders, keepLast, keepDaily, keepWeekly, keepMonthly };
}

type PickerProps = { scopes: Scope[]; value: string[]; onChange: (value: string[]) => void };

function ProjectPicker({ scopes, value, onChange }: PickerProps) {
  const all = scopes.length > 0 && value.length === scopes.length;
  return (
    <div className="max-h-56 overflow-y-auto rounded-md border p-3">
      {scopes.length > 1 && (
        <label className="mb-3 flex cursor-pointer items-center gap-2 text-sm font-medium">
          <Checkbox checked={all} onCheckedChange={(on) => onChange(on === true ? scopes.map(idOf) : [])} />
          All projects
        </label>
      )}
      {[...Map.groupBy(scopes, (scope) => scope.serverId)].map(([serverId, onServer]) => (
        <div key={serverId} className="grid gap-2 not-first:mt-4">
          <p className="text-muted-foreground text-xs">{onServer[0]!.serverName}</p>
          {onServer.map((scope) => {
            const id = idOf(scope);
            return (
              <label key={id} className="flex cursor-pointer items-center gap-2 text-sm">
                <Checkbox
                  checked={value.includes(id)}
                  onCheckedChange={(on) => onChange(on === true ? [...value, id] : value.filter((v) => v !== id))}
                />
                <span className="min-w-0 truncate">{scope.name}</span>
              </label>
            );
          })}
        </div>
      ))}
    </div>
  );
}

type FormProps = { schedule?: BackupSchedule; free: Scope[]; timezone: string; onClose: () => void };

function ScheduleForm({ schedule, free, timezone, onClose }: FormProps) {
  const [settings, setSettings] = useState(schedule ? settingsOf(schedule) : DEFAULTS);
  const [selected, setSelected] = useState<string[]>([]);
  const set = (patch: Partial<ScheduleSettings>) => setSettings({ ...settings, ...patch });
  const save = useAction(
    () => {
      if (schedule) return api.put(`/backups/schedules/${schedule.id}`, settings);
      const scopes = free.filter((scope) => selected.includes(idOf(scope)));
      const body = scopes.map(({ serverId, project, service }) => ({ serverId, project, service }));
      return api.post("/backups/schedules", { scopes: body, settings });
    },
    { invalidate: [["schedules"]], success: schedule ? "Daily backup saved" : "Daily backup added" },
  );
  const keepsNone = RULES.every(({ key }) => !settings[key]);
  const keepHelp = keepsNone
    ? "Keep at least one backup"
    : "Daily, weekly and monthly keep the newest backup of each period. The rest are deleted after the next backup";
  return (
    <form
      className="grid min-w-0 gap-4"
      onSubmit={async (event) => {
        event.preventDefault();
        await save.mutateAsync(undefined).then(onClose, () => {});
      }}
    >
      {!schedule && (
        <Field label={`Projects (${selected.length} selected)`} help={free.length ? undefined : NO_SCOPES}>
          {free.length > 0 && <ProjectPicker scopes={free} value={selected} onChange={setSelected} />}
        </Field>
      )}
      <Field label="Time" htmlFor="schedule-time" help={timezone.replaceAll("_", " ")}>
        <Input
          id="schedule-time"
          type="time"
          className="w-32"
          value={settings.time}
          onChange={(event) => set({ time: event.target.value })}
          required
        />
      </Field>
      <Field label="Backups to keep" help={keepHelp}>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {RULES.map(({ key, label, max }) => (
            <div key={key} className="grid gap-1">
              <label htmlFor={`schedule-${key}`} className="text-muted-foreground text-xs">
                {label}
              </label>
              <NumberInput
                id={`schedule-${key}`}
                min={0}
                max={max}
                value={settings[key]}
                onChange={(value) => set({ [key]: value })}
              />
            </div>
          ))}
        </div>
      </Field>
      <BackupSwitches
        stop={settings.stop}
        onStop={(stop) => set({ stop })}
        folders={settings.folders}
        onFolders={(folders) => set({ folders })}
      />
      <DialogFooter>
        <Button type="submit" disabled={save.isPending || keepsNone || (!schedule && !selected.length)}>
          {schedule ? "Save" : "Add"}
        </Button>
      </DialogFooter>
    </form>
  );
}

type Props = { schedule?: BackupSchedule; schedules: BackupSchedule[]; timezone: string; onClose: () => void };

/** Adds daily backups to projects without them, or edits those of one. Shown while it is mounted. */
export function ScheduleDialog({ schedule, schedules, timezone, onClose }: Props) {
  const { data } = useQuery({ queryKey: ["images"], queryFn: () => api.get<ImagesResponse>("/images") });
  const taken = new Set(schedules.map(idOf));
  const free = scopesOf(data?.images ?? []).filter((scope) => !taken.has(idOf(scope)));
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{schedule ? `Daily backup of ${schedule.name}` : "Add daily backup"}</DialogTitle>
        </DialogHeader>
        {!data && <Skeleton className="h-64" />}
        {data && <ScheduleForm schedule={schedule} free={free} timezone={timezone} onClose={onClose} />}
      </DialogContent>
    </Dialog>
  );
}

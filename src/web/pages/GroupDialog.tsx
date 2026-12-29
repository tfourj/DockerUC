import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { BACKUP_MODE_LABELS, BACKUP_MODES, type BackupMode } from "@shared/backups";
import { TAG_POLICIES, TAG_POLICY_LABELS, type TagPolicy } from "@shared/images";
import { AgeInput } from "@/components/AgeInput";
import { Field, SwitchRow } from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { api } from "@/lib/api";
import { useAction } from "@/lib/mutations";
import type { ImageItem, ImagesResponse, ServiceSettings, SettingsGroup } from "@/lib/types";

/** Value for "use the setting". Radix does not allow an empty value. */
const DEFAULT = "default";

type ChoiceProps = {
  id: string;
  label: string;
  value: string | null;
  options: [value: string, label: string][];
  onChange: (value: string | null) => void;
};

function Choice({ id, label, value, options, onChange }: ChoiceProps) {
  return (
    <Field label={label} htmlFor={id}>
      <Select value={value ?? DEFAULT} onValueChange={(next) => onChange(next === DEFAULT ? null : next)}>
        <SelectTrigger id={id} className="w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={DEFAULT}>Default</SelectItem>
          {options.map(([option, text]) => (
            <SelectItem key={option} value={option}>
              {text}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );
}

type FieldsProps = { value: ServiceSettings; onChange: (value: ServiceSettings) => void };

function SettingsFields({ value, onChange }: FieldsProps) {
  const set = (patch: Partial<ServiceSettings>) => onChange({ ...value, ...patch });
  const { autoUpdate, minAgeMinutes, showDigest } = value;
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2">
        <Choice
          id="group-auto-update"
          label="Auto-update"
          value={autoUpdate === null ? null : autoUpdate ? "on" : "off"}
          options={[["on", "On"], ["off", "Off"]]}
          onChange={(next) => set({ autoUpdate: next === null ? null : next === "on" })}
        />
        <Choice
          id="group-backup"
          label="Back up first"
          value={value.backupMode}
          options={BACKUP_MODES.map((mode) => [mode, BACKUP_MODE_LABELS[mode]])}
          onChange={(next) => set({ backupMode: next as BackupMode | null })}
        />
        <Choice
          id="group-policy"
          label="Update suggestions"
          value={value.policy}
          options={TAG_POLICIES.map((policy) => [policy, TAG_POLICY_LABELS[policy]])}
          onChange={(next) => set({ policy: next as TagPolicy | null })}
        />
        <div className="grid content-start gap-2">
          <Choice
            id="group-age"
            label="Minimum age"
            value={minAgeMinutes === null ? null : "own"}
            options={[["own", "Custom"]]}
            onChange={(next) => set({ minAgeMinutes: next === null ? null : 1440 })}
          />
          {minAgeMinutes !== null && (
            <AgeInput label="Minimum age" value={minAgeMinutes} onChange={(next) => set({ minAgeMinutes: next })} />
          )}
        </div>
        <Choice
          id="group-digest"
          label="Show digest"
          value={showDigest === null ? null : showDigest ? "on" : "off"}
          options={[["on", "On"], ["off", "Off"]]}
          onChange={(next) => set({ showDigest: next === null ? null : next === "on" })}
        />
      </div>
      <SwitchRow label="Include pre-releases">
        <Switch
          checked={value.prereleases}
          onCheckedChange={(prereleases) => set({ prereleases })}
          aria-label="Include pre-releases"
        />
      </SwitchRow>
      <SwitchRow label="Ignore updates">
        <Switch
          checked={value.ignored}
          onCheckedChange={(ignored) => set({ ignored })}
          aria-label="Ignore updates"
        />
      </SwitchRow>
    </>
  );
}

type PickerProps = {
  images: ImageItem[];
  groupId?: string;
  value: string[];
  onChange: (value: string[]) => void;
};

/** Services by server. One that is in another group moves to this one. */
function ServicePicker({ images, groupId, value, onChange }: PickerProps) {
  const [q, setQ] = useState("");
  const search = q.trim().toLowerCase();
  const shown = images.filter((image) => {
    const texts = [image.serverName, image.projectName, image.serviceName, image.image];
    return texts.some((text) => text.toLowerCase().includes(search));
  });
  const ids = shown.map(({ id }) => id);
  const all = ids.length > 0 && ids.every((id) => value.includes(id));
  const others = value.filter((id) => !ids.includes(id));
  return (
    <div className="grid gap-2">
      <div className="flex items-center gap-2">
        <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search services" aria-label="Search" />
        <Button
          type="button"
          variant="outline"
          disabled={!ids.length}
          onClick={() => onChange(all ? others : [...others, ...ids])}
        >
          {all ? "Clear shown" : "Select shown"}
        </Button>
      </div>
      <div className="max-h-64 overflow-y-auto rounded-md border p-3">
        {!shown.length && <p className="text-muted-foreground text-sm">No services match</p>}
        {[...Map.groupBy(shown, (image) => image.serverId)].map(([serverId, services]) => (
          <div key={serverId} className="grid grid-cols-1 gap-2 not-first:mt-4">
            <p className="text-muted-foreground text-xs">{services[0]!.serverName}</p>
            {services.map((image) => (
              <label key={image.id} className="flex cursor-pointer items-center gap-2 text-sm">
                <Checkbox
                  checked={value.includes(image.id)}
                  onCheckedChange={(on) => {
                    onChange(on === true ? [...value, image.id] : value.filter((id) => id !== image.id));
                  }}
                />
                <span className="min-w-0 flex-1 truncate">
                  {image.serviceName}
                  <span className="text-muted-foreground ml-2 font-mono text-xs">{image.image}</span>
                </span>
                {image.group && image.group.id !== groupId && <Badge variant="outline">{image.group.name}</Badge>}
              </label>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}

const NO_SETTINGS: ServiceSettings = {
  autoUpdate: null,
  backupMode: null,
  policy: null,
  minAgeMinutes: null,
  prereleases: false,
  ignored: false,
  showDigest: null,
};

function settingsOf(group: SettingsGroup): ServiceSettings {
  const { autoUpdate, backupMode, policy, minAgeMinutes, prereleases, ignored, showDigest } = group;
  return { autoUpdate, backupMode, policy, minAgeMinutes, prereleases, ignored, showDigest };
}

type FormProps = { group?: SettingsGroup; images: ImageItem[]; onClose: () => void };

function GroupForm({ group, images, onClose }: FormProps) {
  const [name, setName] = useState(group?.name ?? "");
  const [settings, setSettings] = useState(group ? settingsOf(group) : NO_SETTINGS);
  const [services, setServices] = useState(() => {
    return images.filter((image) => group && image.group?.id === group.id).map(({ id }) => id);
  });
  const save = useAction(
    () => {
      const body = { name, services, ...settings };
      return group ? api.put(`/groups/${group.id}`, body) : api.post("/groups", body);
    },
    { invalidate: [["groups"], ["images"], ["servers"], ["overview"]], success: group ? "Group saved" : "Group added" },
  );
  return (
    <form
      className="grid min-w-0 gap-4"
      onSubmit={async (event) => {
        event.preventDefault();
        await save.mutateAsync(undefined).then(onClose, () => {});
      }}
    >
      <Field label="Name" htmlFor="group-name">
        <Input
          id="group-name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={60}
          required
          autoFocus
        />
      </Field>
      <Field label={`Services (${services.length} selected)`}>
        <ServicePicker images={images} groupId={group?.id} value={services} onChange={setServices} />
      </Field>
      <SettingsFields value={settings} onChange={setSettings} />
      <DialogFooter>
        <Button type="submit" disabled={save.isPending}>
          {group ? "Save" : "Add group"}
        </Button>
      </DialogFooter>
    </form>
  );
}

type Props = { group?: SettingsGroup; onClose: () => void };

/** Adds or edits a group of services with shared settings. Shown while it is mounted. */
export function GroupDialog({ group, onClose }: Props) {
  const { data } = useQuery({ queryKey: ["images"], queryFn: () => api.get<ImagesResponse>("/images") });
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{group ? `Edit ${group.name}` : "Add group"}</DialogTitle>
        </DialogHeader>
        {data && (
          <GroupForm group={group} images={data.images.filter((image) => image.imageKey)} onClose={onClose} />
        )}
      </DialogContent>
    </Dialog>
  );
}

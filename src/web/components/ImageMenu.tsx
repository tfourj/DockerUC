import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  BellOff,
  CircleArrowUp,
  Clock,
  Code,
  ExternalLink,
  EyeOff,
  Group,
  Hash,
  MoreHorizontal,
  Play,
  RefreshCw,
  Repeat,
  RotateCw,
  SkipForward,
  Square,
  Tag,
  Undo2,
} from "lucide-react";
import { Link } from "react-router";
import { toast } from "sonner";
import { BACKUP_MODE_LABELS, BACKUP_MODES, type BackupMode } from "@shared/backups";
import { imagePattern } from "@shared/exclude";
import { ageLabel, parseTag, shortDigest, TAG_POLICIES, TAG_POLICY_LABELS, type TagPolicy } from "@shared/images";
import { AgeDialog } from "@/components/AgeDialog";
import { ConfirmAction } from "@/components/confirm";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { api } from "@/lib/api";
import { changedSettings, latestLabel } from "@/lib/images";
import { useAction } from "@/lib/mutations";
import type { GroupsResponse, ImageItem, ImageOffer, InstallableBuild, ServiceSettings } from "@/lib/types";

/** Radio value for "use the setting". Radix does not allow an empty value. */
const DEFAULT = "default";

/** Radio value that opens the dialog for any other age. */
const CUSTOM = "custom";

/** Minimum ages to pick from, in minutes. */
const AGES = [0, 30, 60, 360, 720, 1440, 3 * 1440, 7 * 1440, 14 * 1440, 30 * 1440];

/** The usual ages, and the one in use when it is another. */
function ageOptions(current: number | null): [string, string][] {
  const ages = current === null || AGES.includes(current) ? AGES : [...AGES, current].sort((a, b) => a - b);
  return [...ages.map((age): [string, string] => [String(age), ageLabel(age)]), [CUSTOM, "Custom..."]];
}

type SettingsChange = Partial<ServiceSettings> & {
  skip?: { target: string; skipped: boolean };
  groupId?: string | null;
};

/** Submenu that picks one value, or null for the default. */
function ChoiceMenu({
  icon: Icon,
  label,
  value,
  options,
  onChange,
  none = "Default",
}: {
  icon: typeof Tag;
  label: string;
  value: string | null;
  options: [value: string, label: string][];
  onChange: (value: string | null) => void;
  /** Name of the choice that gives null. */
  none?: string;
}) {
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <Icon />
        <span className="truncate">{label}</span>
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        <DropdownMenuRadioGroup
          value={value ?? DEFAULT}
          onValueChange={(next) => onChange(next === DEFAULT ? null : next)}
        >
          <DropdownMenuRadioItem value={DEFAULT}>{none}</DropdownMenuRadioItem>
          {options.map(([option, text]) => (
            <DropdownMenuRadioItem key={option} value={option}>
              {text}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  );
}

function LinkItem({ href, icon: Icon, label }: { href: string; icon: typeof Tag; label: string }) {
  return (
    <DropdownMenuItem asChild>
      <a href={href} target="_blank" rel="noreferrer">
        <Icon />
        {label}
      </a>
    </DropdownMenuItem>
  );
}

const CONTROL_DONE = { start: "Started", stop: "Stopped", restart: "Restarted" };
type ControlAction = keyof typeof CONTROL_DONE;

/** Starts, stops or restarts the containers of a service. */
function ControlItems({ image }: { image: ImageItem }) {
  const control = useMutation({
    mutationFn: (action: ControlAction) => api.post(`/images/${image.id}/control`, { action }),
  });
  const queryClient = useQueryClient();
  const run = (action: ControlAction) => {
    const work = control.mutateAsync(action);
    // The menu is closed by then, so the message has to show that something happens.
    toast.promise(work, {
      loading: `${{ start: "Starting", stop: "Stopping", restart: "Restarting" }[action]} ${image.serviceName}`,
      success: `${CONTROL_DONE[action]} ${image.serviceName} on ${image.serverName}`,
      error: (error) => (error instanceof Error ? error.message : String(error)),
      finally: () => void queryClient.invalidateQueries({ queryKey: ["images"] }),
    });
  };
  const stopped = ["exited", "created", "dead"].includes(image.state);
  const disabled = image.updating || image.busy === "restoring" || control.isPending;
  if (stopped) {
    return (
      <DropdownMenuItem onClick={() => run("start")} disabled={disabled}>
        <Play />
        Start
      </DropdownMenuItem>
    );
  }
  return (
    <>
      <DropdownMenuItem onClick={() => run("restart")} disabled={disabled}>
        <RotateCw />
        Restart
      </DropdownMenuItem>
      <DropdownMenuItem onClick={() => run("stop")} disabled={disabled}>
        <Square />
        Stop
      </DropdownMenuItem>
    </>
  );
}

/** Says what happens first after an update was started. */
function startedText({ serviceName, serverName, backupFirst }: ImageItem, version?: string): string {
  const to = version ? ` to ${version}` : "";
  if (backupFirst) return `Backing up ${serviceName} on ${serverName} before the update${to}`;
  return `Updating ${serviceName} on ${serverName}${to}`;
}

const canInstall = ({ updating, busy, needsServer }: ImageItem) => !updating && !busy && !needsServer;

/** Installs a newer version after a confirmation, since going back can need a backup. */
function VersionItem({ image, version, onClosed }: { image: ImageItem; version: string; onClosed: () => void }) {
  const install = useAction(() => api.post(`/images/${image.id}/version`, { tag: version }), {
    invalidate: [["images"], ["servers"], ["overview"]],
    success: startedText(image, version),
  });
  const compose = image.project ? ", also in the compose file" : "";
  return (
    <ConfirmAction
      onClosed={onClosed}
      trigger={
        <DropdownMenuItem onSelect={(e) => e.preventDefault()} disabled={!canInstall(image)}>
          <CircleArrowUp />
          <span className="truncate">Update to {version}</span>
        </DropdownMenuItem>
      }
      title={`Update ${image.serviceName} to ${version}?`}
      description={
        `This changes the version from ${image.tag} to ${version}${compose}. ` +
        "Read its release notes first: once it changed its data, going back can need a backup."
      }
      confirmLabel="Update"
      onConfirm={() => install.mutateAsync(undefined).catch(() => {})}
    />
  );
}

function SkipItem({ offer, onSkip }: { offer: ImageOffer; onSkip: (skipped: boolean) => void }) {
  const skipped = offer.status === "skipped";
  return (
    <DropdownMenuItem onClick={() => onSkip(!skipped)}>
      <SkipForward />
      <span className="truncate">
        {skipped ? "Stop skipping" : "Skip"} {latestLabel(offer)}
      </span>
    </DropdownMenuItem>
  );
}

function ResetItem({ image, onClosed }: { image: ImageItem; onClosed: () => void }) {
  const changes = changedSettings(image);
  const reset = useAction(() => api.post(`/images/${image.id}/reset`), {
    invalidate: [["images"], ["servers"], ["overview"]],
    success: `Settings of ${image.serviceName} reset`,
  });
  if (!changes.length || image.group) return null;
  return (
    <ConfirmAction
      onClosed={onClosed}
      trigger={
        <DropdownMenuItem onSelect={(e) => e.preventDefault()}>
          <Undo2 />
          Reset settings
        </DropdownMenuItem>
      }
      title={`Reset the settings of ${image.serviceName}?`}
      description={`The defaults apply again on ${image.serverName}.`}
      confirmLabel="Reset"
      onConfirm={() => reset.mutateAsync(undefined).catch(() => {})}
    >
      <ul className="bg-muted/50 rounded-md border p-3 text-sm">
        {changes.map((change) => (
          <li key={change}>{change}</li>
        ))}
      </ul>
    </ConfirmAction>
  );
}

/** Picks the group whose settings the service uses. */
function GroupMenu({ image, onChange }: { image: ImageItem; onChange: (groupId: string | null) => void }) {
  const { data } = useQuery({ queryKey: ["groups"], queryFn: () => api.get<GroupsResponse>("/groups") });
  if (!data?.groups.length) {
    return (
      <DropdownMenuItem asChild>
        <Link to="/settings?tab=groups">
          <Group />
          Add to a group
        </Link>
      </DropdownMenuItem>
    );
  }
  return (
    <ChoiceMenu
      icon={Group}
      label="Group"
      value={image.group?.id ?? null}
      options={data.groups.map(({ id, name }) => [id, name])}
      onChange={onChange}
      none="None"
    />
  );
}

/** Names the build when there is more than one to choose from. */
function installLabel(image: ImageItem, { digest, latest }: InstallableBuild): string {
  if (image.builds.length > 1) {
    const unique = latest && image.builds.filter((build) => build.latest === latest).length === 1;
    return `Install ${unique ? latest : shortDigest(digest)}`;
  }
  return image.versions.length ? `Install new build of ${image.tag}` : "Update now";
}

/** Actions for a service. Its settings are its own, or those of its group. */
export function ImageMenu({ image }: { image: ImageItem }) {
  const key = image.imageKey;
  const invalidate = [["images"], ["servers"], ["overview"]];
  const check = useAction(() => api.post("/images/check", { key }), { invalidate });
  const change = useAction((set: SettingsChange) => api.patch(`/images/${image.id}/settings`, set), {
    invalidate: [...invalidate, ["groups"]],
  });
  const update = useAction((digest: string) => api.post(`/images/${image.id}/update`, { digest }), {
    invalidate,
    success: startedText(image),
  });
  const [open, setOpen] = useState(false);
  const [customAge, setCustomAge] = useState(false);
  const canSkip = image.offers.filter((offer) => offer.status !== "prerelease");
  const hasLinks = image.registryUrl || image.sourceUrl;
  const exclude = useAction(
    (what: { images?: string[]; containers?: string[] }) => api.post(`/servers/${image.serverId}/exclude`, what),
    { invalidate, success: `Excluded, change it under Edit in the menu of ${image.serverName}` },
  );

  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon" className="size-8" aria-label={`Actions for ${image.serviceName}`}>
            <MoreHorizontal />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          {image.needsServer && (
            <DropdownMenuLabel className="text-muted-foreground text-xs font-normal">
              Update DockerUC to v{image.needsServer} first
            </DropdownMenuLabel>
          )}
          {image.builds.map((build) => (
            <DropdownMenuItem
              key={build.digest}
              onClick={() => update.mutate(build.digest)}
              disabled={!canInstall(image)}
            >
              <CircleArrowUp />
              <span className="truncate">{installLabel(image, build)}</span>
            </DropdownMenuItem>
          ))}
          {image.versions.map((version) => (
            <VersionItem key={version} image={image} version={version} onClosed={() => setOpen(false)} />
          ))}
          {(image.build || image.versions.length > 0) && image.canControl && <DropdownMenuSeparator />}
          {image.canControl && <ControlItems image={image} />}
          {(image.build || image.canControl) && <DropdownMenuSeparator />}
          {key && (
            <>
              <DropdownMenuItem onClick={() => check.mutate(undefined)} disabled={image.ignored}>
                <RefreshCw />
                Check now
              </DropdownMenuItem>
              {canSkip.map((offer) => (
                <SkipItem
                  key={offer.target}
                  offer={offer}
                  onSkip={(skipped) => change.mutate({ skip: { target: offer.target, skipped } })}
                />
              ))}
              <DropdownMenuSeparator />
              {image.group && (
                <DropdownMenuLabel className="text-muted-foreground truncate text-xs font-normal">
                  Settings shared in {image.group.name}
                </DropdownMenuLabel>
              )}
              {image.canUpdate && (
                <ChoiceMenu
                  icon={Repeat}
                  label="Auto-update"
                  value={image.autoUpdate === null ? null : image.autoUpdate ? "on" : "off"}
                  options={[["on", "On"], ["off", "Off"]]}
                  onChange={(value) => change.mutate({ autoUpdate: value === null ? null : value === "on" })}
                />
              )}
              {image.canUpdate && (image.canBackup || image.backupMode) && (
                <ChoiceMenu
                  icon={Archive}
                  label="Back up first"
                  value={image.backupMode}
                  options={BACKUP_MODES.map((mode) => [mode, BACKUP_MODE_LABELS[mode]])}
                  onChange={(mode) => change.mutate({ backupMode: mode as BackupMode | null })}
                />
              )}
              {image.tag && parseTag(image.tag) && (
                <ChoiceMenu
                  icon={Tag}
                  label="Update suggestions"
                  value={image.policy}
                  options={TAG_POLICIES.map((policy) => [policy, TAG_POLICY_LABELS[policy]])}
                  onChange={(policy) => change.mutate({ policy: policy as TagPolicy | null })}
                />
              )}
              <ChoiceMenu
                icon={Clock}
                label="Minimum age"
                value={image.minAgeMinutes === null ? null : String(image.minAgeMinutes)}
                options={ageOptions(image.minAgeMinutes)}
                onChange={(age) => {
                  // Later, or the key that picked it would also submit the dialog.
                  if (age === CUSTOM) setTimeout(() => setCustomAge(true));
                  else change.mutate({ minAgeMinutes: age === null ? null : Number(age) });
                }}
              />
              {(image.version === null || image.showDigest !== null) && (
                <ChoiceMenu
                  icon={Hash}
                  label="Show digest"
                  value={image.showDigest === null ? null : image.showDigest ? "on" : "off"}
                  options={[["on", "On"], ["off", "Off"]]}
                  onChange={(value) => change.mutate({ showDigest: value === null ? null : value === "on" })}
                />
              )}
              <DropdownMenuItem onClick={() => change.mutate({ ignored: !image.ignored })}>
                <BellOff />
                {image.ignored ? "Stop ignoring" : "Ignore updates"}
              </DropdownMenuItem>
              <DropdownMenuCheckboxItem
                checked={image.prereleases}
                onCheckedChange={(checked) => change.mutate({ prereleases: checked === true })}
              >
                Include pre-releases
              </DropdownMenuCheckboxItem>
              <DropdownMenuSeparator />
              <GroupMenu image={image} onChange={(groupId) => change.mutate({ groupId })} />
            </>
          )}
          <ResetItem image={image} onClosed={() => setOpen(false)} />
          {key && <DropdownMenuSeparator />}
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <EyeOff />
              Exclude on {image.serverName}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuItem onClick={() => exclude.mutate({ containers: [image.container] })}>
                This container
              </DropdownMenuItem>
              {image.project && (
                <DropdownMenuItem onClick={() => exclude.mutate({ containers: [image.project] })}>
                  Project {image.projectName}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={() => exclude.mutate({ images: [imagePattern(image.image)] })}>
                Image {imagePattern(image.image)}
              </DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
          {hasLinks && <DropdownMenuSeparator />}
          {image.registryUrl && <LinkItem href={image.registryUrl} icon={ExternalLink} label="Open registry" />}
          {image.sourceUrl && <LinkItem href={image.sourceUrl} icon={Code} label="Open source" />}
        </DropdownMenuContent>
      </DropdownMenu>
      {customAge && (
        <AgeDialog
          name={image.group?.name ?? image.serviceName}
          value={image.minAgeMinutes ?? 1440}
          onSave={(minAgeMinutes) => change.mutate({ minAgeMinutes })}
          onClose={() => setCustomAge(false)}
        />
      )}
    </>
  );
}

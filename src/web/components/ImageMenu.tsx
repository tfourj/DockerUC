import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Archive,
  BellOff,
  CircleArrowUp,
  Clock,
  Code,
  ExternalLink,
  EyeOff,
  MoreHorizontal,
  Play,
  RefreshCw,
  Repeat,
  RotateCw,
  SkipForward,
  Square,
  Tag,
} from "lucide-react";
import { toast } from "sonner";
import { BACKUP_MODE_LABELS, BACKUP_MODES, type BackupMode } from "@shared/backups";
import { imagePattern } from "@shared/exclude";
import { TAG_POLICIES, TAG_POLICY_LABELS, parseTag, type TagPolicy } from "@shared/images";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { api } from "@/lib/api";
import { latestLabel } from "@/lib/images";
import { useAction } from "@/lib/mutations";
import type { ImageItem } from "@/lib/types";

/** Radio value for "use the setting". Radix does not allow an empty value. */
const DEFAULT = "default";

const AGES = [0, 1, 3, 7, 14, 30];
const ageLabel = (days: number) => (days === 0 ? "None" : `${days} ${days === 1 ? "day" : "days"}`);

type ImageSettings = Partial<Pick<ImageItem, "policy" | "ignored" | "skippedTarget" | "prereleases" | "minAgeDays">>;

/** Submenu that picks one value for this image, or null for the one from the settings. */
function ChoiceMenu({
  icon: Icon,
  label,
  value,
  options,
  onChange,
}: {
  icon: typeof Tag;
  label: string;
  value: string | null;
  options: [value: string, label: string][];
  onChange: (value: string | null) => void;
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
          <DropdownMenuRadioItem value={DEFAULT}>Default</DropdownMenuRadioItem>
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
      loading: `${{ start: "Starting", stop: "Stopping", restart: "Restarting" }[action]} ${image.service}`,
      success: `${CONTROL_DONE[action]} ${image.service} on ${image.serverName}`,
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

/** Actions for an image. Except for those on its containers and excluding, they apply on every server that uses it. */
export function ImageMenu({ image }: { image: ImageItem }) {
  const key = image.imageKey;
  const invalidate = [["images"], ["servers"], ["overview"]];
  const check = useAction(() => api.post("/images/check", { key }), { invalidate });
  const change = useAction((set: ImageSettings) => api.patch("/images/settings", { key, ...set }), { invalidate });
  const update = useAction(() => api.post(`/images/${image.id}/update`), {
    invalidate,
    success: `Updating ${image.service} on ${image.serverName}`,
  });
  const autoUpdate = useAction(
    (enabled: boolean | null) => api.patch(`/images/${image.id}/auto-update`, { enabled }),
    { invalidate },
  );
  const backupMode = useAction((mode: BackupMode | null) => api.patch(`/images/${image.id}/backup-mode`, { mode }), {
    invalidate,
  });
  // The update shown is another tag, while DockerUC installs the new build of the one in use.
  const newerTag = image.status === "update" && image.level !== "rebuild";
  const hasLinks = image.registryUrl || image.sourceUrl;
  const exclude = useAction(
    (what: { images?: string[]; containers?: string[] }) => api.post(`/servers/${image.serverId}/exclude`, what),
    { invalidate, success: `Excluded, change it under Edit in the menu of ${image.serverName}` },
  );

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" className="size-8" aria-label={`Actions for ${image.service}`}>
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        {image.build && (
          <DropdownMenuItem onClick={() => update.mutate(undefined)} disabled={image.updating || !!image.busy}>
            <CircleArrowUp />
            {newerTag ? `Install new build of ${image.tag}` : "Update now"}
          </DropdownMenuItem>
        )}
        {image.canControl && <ControlItems image={image} />}
        {(image.build || image.canControl) && <DropdownMenuSeparator />}
        {key && image.canUpdate && (
          <>
            <ChoiceMenu
              icon={Repeat}
              label={`Auto-update on ${image.serverName}`}
              value={image.autoUpdate === null ? null : image.autoUpdate ? "on" : "off"}
              options={[["on", "On"], ["off", "Off"]]}
              onChange={(value) => autoUpdate.mutate(value === null ? null : value === "on")}
            />
            {(image.canBackup || image.backupMode) && (
              <ChoiceMenu
                icon={Archive}
                label="Back up first"
                value={image.backupMode}
                options={BACKUP_MODES.map((mode) => [mode, BACKUP_MODE_LABELS[mode]])}
                onChange={(mode) => backupMode.mutate(mode as BackupMode | null)}
              />
            )}
            <DropdownMenuSeparator />
          </>
        )}
        {key && (
          <>
            <DropdownMenuItem onClick={() => check.mutate(undefined)} disabled={image.ignored}>
              <RefreshCw />
              Check now
            </DropdownMenuItem>
            {(image.status === "update" || image.status === "waiting") && (
              <DropdownMenuItem onClick={() => change.mutate({ skippedTarget: image.target })}>
                <SkipForward />
                <span className="truncate">Skip {latestLabel(image)}</span>
              </DropdownMenuItem>
            )}
            {image.status === "skipped" && (
              <DropdownMenuItem onClick={() => change.mutate({ skippedTarget: null })}>
                <SkipForward />
                Stop skipping
              </DropdownMenuItem>
            )}
            <DropdownMenuItem onClick={() => change.mutate({ ignored: !image.ignored })}>
              <BellOff />
              {image.ignored ? "Stop ignoring" : "Ignore updates"}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            {image.tag && parseTag(image.tag) && (
              <ChoiceMenu
                icon={Tag}
                label="Update to"
                value={image.policy}
                options={TAG_POLICIES.map((policy) => [policy, TAG_POLICY_LABELS[policy]])}
                onChange={(policy) => change.mutate({ policy: policy as TagPolicy | null })}
              />
            )}
            <ChoiceMenu
              icon={Clock}
              label="Minimum age"
              value={image.minAgeDays === null ? null : String(image.minAgeDays)}
              options={AGES.map((days) => [String(days), ageLabel(days)])}
              onChange={(days) => change.mutate({ minAgeDays: days === null ? null : Number(days) })}
            />
            <DropdownMenuCheckboxItem
              checked={image.prereleases}
              onCheckedChange={(checked) => change.mutate({ prereleases: checked === true })}
            >
              Include pre-releases
            </DropdownMenuCheckboxItem>
          </>
        )}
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
                Project {image.project}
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
  );
}

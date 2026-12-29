import { SwitchRow } from "@/components/common";
import { Switch } from "@/components/ui/switch";

/** How a project is backed up. */
export function BackupSwitches({
  stop,
  onStop,
  folders,
  onFolders,
}: {
  stop: boolean;
  onStop: (stop: boolean) => void;
  folders: boolean;
  onFolders: (folders: boolean) => void;
}) {
  return (
    <>
      <SwitchRow
        label="Stop containers during the backup"
        help="Off keeps them running. That is safe for SQLite, but other databases may not start after a restore"
      >
        <Switch checked={stop} onCheckedChange={onStop} />
      </SwitchRow>
      <SwitchRow
        label="Include mounted folders"
        help="Otherwise only Docker volumes and the compose files are saved, not paths like ./data"
      >
        <Switch checked={folders} onCheckedChange={onFolders} />
      </SwitchRow>
    </>
  );
}

import { ArrowRight } from "lucide-react";
import type { BackupVersion } from "@shared/backups";

const NOTES: Partial<Record<BackupVersion["change"], string>> = {
  same: "stays",
  gone: "not on the server any more",
};

/** The version of each service now and after a restore. Those that change come first. */
export function VersionChanges({ versions }: { versions: BackupVersion[] }) {
  if (!versions.length) return null;
  const moves = ({ change }: BackupVersion) => change === "changed" || change === "refused";
  const sorted = [...versions].sort((a, b) => Number(moves(b)) - Number(moves(a)));
  const refused = versions.filter(({ change }) => change === "refused").map(({ name }) => name);
  return (
    <div className="grid gap-2 text-sm">
      <p className="font-medium">Versions after the restore</p>
      <ul className="max-h-48 divide-y overflow-y-auto rounded-md border">
        {sorted.map((version) => (
          <li key={version.service} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
            <span className="min-w-24 flex-1 truncate" title={version.name}>
              {version.name}
            </span>
            <span className="flex flex-wrap items-center gap-1.5 font-mono text-xs break-all">
              {moves(version) && (
                <>
                  <span className="text-muted-foreground">{version.now}</span>
                  <ArrowRight className="size-3.5 shrink-0" aria-label="to" />
                </>
              )}
              <span className={moves(version) ? "font-semibold" : "text-muted-foreground"}>
                {version.change === "same" ? version.now : version.then}
              </span>
            </span>
            {NOTES[version.change] && (
              <span className="text-muted-foreground text-xs">{NOTES[version.change]}</span>
            )}
          </li>
        ))}
      </ul>
      {refused.length > 0 && (
        <p className="text-destructive">
          {refused.join(", ")} {refused.length === 1 ? "uses" : "use"} another image now, so the restore will fail.
          Change the compose file back first.
        </p>
      )}
    </div>
  );
}

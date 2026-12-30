import { db } from "../db/client";
import { containers, images, type backups } from "../db/schema";
import { namesOf } from "../images/names";
import { knownVersion } from "../images/view";
import { getSettings } from "../settings";
import type { BackupImage, BackupVersion } from "../../shared/backups";
import { buildName, imageKey, parseImageRef, shortDigest } from "../../shared/images";
import { compareNames } from "../../shared/sort";

type ContainerRow = typeof containers.$inferSelect;
type Scope = Pick<typeof backups.$inferSelect, "serverId" | "project" | "images">;

const idOf = (serverId: string, project: string, service: string) => JSON.stringify([serverId, project, service]);

function sameRepository(a: string, b: string): boolean {
  const [x, y] = [parseImageRef(a), parseImageRef(b)];
  return a === b || (!!x && !!y && x.registry === y.registry && x.repository === y.repository);
}

/** What a restore does to a service. It follows the checks of the agent. */
function changeOf(saved: BackupImage, current: ContainerRow | undefined): BackupVersion["change"] {
  if (!current) return "gone";
  // Images built on the server have no digest, and the agent leaves them alone.
  if (!saved.digest) return "same";
  if (!sameRepository(saved.image, current.image)) return "refused";
  return saved.image === current.image && current.digests.includes(saved.digest) ? "same" : "changed";
}

/** Reads what is installed once, and then tells the versions in each backup next to those that run now. */
export function versionReader(): (backup: Scope) => BackupVersion[] {
  const installed = db.select().from(containers).all();
  const current = new Map(installed.map((row) => [idOf(row.serverId, row.project, row.service), row]));
  const known = new Map(db.select().from(images).all().map((row) => [row.key, row]));
  const { showDigests } = getSettings();

  /** Backups from before versions were saved, or known, find them by their digest. */
  const versionOf = ({ image, digest, version }: BackupImage) => {
    if (version || !digest) return version ?? null;
    const ref = parseImageRef(image);
    const row = ref && known.get(imageKey(ref) ?? "");
    const running = installed.find((container) => {
      return container.version && container.digests.includes(digest) && sameRepository(container.image, image);
    });
    return (row && knownVersion(row, [digest])) ?? running?.version ?? null;
  };

  return ({ serverId, project, images: saved }) => {
    const versions = saved.map((image): BackupVersion => {
      const row = serverId ? current.get(idOf(serverId, project, image.service)) : undefined;
      const change = changeOf(image, row);
      const tag = parseImageRef(image.image)?.tag ?? null;
      let then = buildName({ version: versionOf(image), tag, digest: image.digest }, showDigests) ?? image.image;
      let now = row ? (buildName({ ...row, digest: row.digests[0] }, showDigests) ?? row.image) : null;
      // Another image is named in full, and builds with the same name are told apart by their digest.
      if (change === "refused") [then, now] = [image.image, row!.image];
      else if (change === "changed" && then === now) {
        [then, now] = [`${then} (${shortDigest(image.digest)})`, `${now} (${shortDigest(row!.digests[0])})`];
      }
      return { service: image.service, name: row ? namesOf(row).serviceName : image.service, then, now, change };
    });
    return versions.sort((a, b) => compareNames(a.name, b.name));
  };
}

import { Fragment } from "react";
import { Layers, SlidersHorizontal } from "lucide-react";
import { shortDigest } from "@shared/images";
import { ToneBadge } from "@/components/common";
import { ImageMenu } from "@/components/ImageMenu";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatDateTime, timeAgo } from "@/lib/format";
import { changedSettings, latestLabel, LEVEL_LABELS, STATUS_LABELS, STATUS_TONES } from "@/lib/images";
import type { ImageItem, ImageOffer } from "@/lib/types";
import { cn } from "@/lib/utils";

function CurrentVersion({ image }: { image: ImageItem }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="font-mono text-xs">{image.current ?? "-"}</span>
      </TooltipTrigger>
      <TooltipContent>
        <p>{image.digests[0] ? `Digest ${shortDigest(image.digests[0])}` : "No registry digest"}</p>
        {image.imageCreatedAt && <p>Built {formatDateTime(image.imageCreatedAt)}</p>}
      </TooltipContent>
    </Tooltip>
  );
}

function OfferLabel({ offer, built, waiting }: { offer: ImageOffer; built: string | null; waiting: boolean }) {
  const title = waiting && offer.readyAt ? `Old enough ${formatDateTime(offer.readyAt)}` : null;
  return (
    <span
      className="flex flex-wrap items-center gap-1.5"
      title={title ?? (built ? `Built ${formatDateTime(built)}` : undefined)}
    >
      <span className={cn("font-mono text-xs", waiting ? "text-muted-foreground" : "font-semibold")}>
        {latestLabel(offer)}
      </span>
      <Badge variant="outline" className={cn(offer.level === "major" && "border-warning/40 text-warning")}>
        {LEVEL_LABELS[offer.level]}
      </Badge>
      {waiting && <Badge variant="secondary">Waiting</Badge>}
    </span>
  );
}

/** The update that matters most, then the others that are ready or not old enough yet. */
function LatestVersion({ image }: { image: ImageItem }) {
  const offers = image.offers.filter(({ target, status }) => {
    return target === image.target || status === "update" || status === "waiting";
  });
  if (!offers.length) return <span className="text-muted-foreground font-mono text-xs">{image.latest ?? "-"}</span>;
  offers.sort((a, b) => Number(b.target === image.target) - Number(a.target === image.target));
  return offers.map((offer) => (
    <OfferLabel
      key={offer.target}
      offer={offer}
      built={offer.target === image.latestDigest ? image.latestCreatedAt : null}
      waiting={offer.status === "waiting" && offer.target !== image.target}
    />
  ));
}

function statusDetail(image: ImageItem): string | null {
  if (image.status === "error") return image.checkError;
  if (image.checkError) return `Last check failed, trying again: ${image.checkError}`;
  if (image.readyAt) return `Old enough ${formatDateTime(image.readyAt)}`;
  if (image.status === "prerelease") return `${image.tag} points at a pre-release now`;
  if (!image.checkedAt) return null;
  const checked = timeAgo(image.checkedAt);
  return image.status === "suggestion" ? `${image.tag} is up to date, checked ${checked}` : `Checked ${checked}`;
}

function StatusBadge({ image }: { image: ImageItem }) {
  if (image.busy === "restoring") return <ToneBadge tone="info">Restoring</ToneBadge>;
  if (image.busy) return <ToneBadge tone="info">Backing up</ToneBadge>;
  if (image.updating) return <ToneBadge tone="info">Updating</ToneBadge>;
  if (image.updateError) return <ToneBadge tone="error">Update failed</ToneBadge>;
  if (image.queued) return <ToneBadge tone="info">Queued</ToneBadge>;
  return <ToneBadge tone={STATUS_TONES[image.status]}>{STATUS_LABELS[image.status]}</ToneBadge>;
}

/** What a hover over the status tells. */
function hoverDetail(image: ImageItem): string | null {
  if (image.updating && image.busy) return "The update starts once the backup is done";
  if (image.updating || image.busy) return null;
  if (image.updateError) return image.updateError;
  if (image.queued) return image.backupFirst ? `${image.queued}, backed up first` : image.queued;
  return statusDetail(image);
}

function StatusCell({ image }: { image: ImageItem }) {
  const detail = hoverDetail(image);
  const badge = <StatusBadge image={image} />;
  if (!detail) return badge;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span>{badge}</span>
      </TooltipTrigger>
      <TooltipContent className="max-w-xs">{detail}</TooltipContent>
    </Tooltip>
  );
}

/** Marks an image whose settings differ from the defaults, and lists them on hover. */
function ChangedMark({ image }: { image: ImageItem }) {
  const changes = changedSettings(image);
  if (!changes.length) return null;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button type="button" aria-label={`Changed settings of ${image.serviceName}`}>
          <SlidersHorizontal className="text-info size-3.5" />
        </button>
      </TooltipTrigger>
      <TooltipContent>
        <p className="font-medium">Changed settings</p>
        {changes.map((change) => (
          <p key={change}>{change}</p>
        ))}
      </TooltipContent>
    </Tooltip>
  );
}

function ImageRow({ image }: { image: ImageItem }) {
  return (
    <TableRow>
      <TableCell className="pl-6">
        <div className="flex flex-wrap items-center gap-2 font-medium">
          <span title={image.service}>{image.serviceName}</span>
          <ChangedMark image={image} />
          {image.replicas > 1 && <span className="text-muted-foreground text-xs">×{image.replicas}</span>}
          {image.state !== "running" && <Badge variant="secondary">{image.state}</Badge>}
        </div>
        <p className="text-muted-foreground mt-0.5 truncate font-mono text-xs" title={image.image}>
          {image.image}
        </p>
      </TableCell>
      <TableCell className="hidden sm:table-cell">
        <CurrentVersion image={image} />
      </TableCell>
      <TableCell className="whitespace-normal">
        <div className="grid justify-items-start gap-1">
          {image.status === "update" && (
            <span className="text-muted-foreground font-mono text-xs sm:hidden">{image.current} →</span>
          )}
          <LatestVersion image={image} />
          {(image.status !== "update" || image.updating || image.busy || image.updateError || image.queued) && (
            <span className="sm:hidden">
              <StatusCell image={image} />
            </span>
          )}
        </div>
      </TableCell>
      <TableCell className="hidden sm:table-cell">
        <StatusCell image={image} />
      </TableCell>
      <TableCell className="pr-2 text-right">
        <ImageMenu image={image} />
      </TableCell>
    </TableRow>
  );
}

/** "2 updates" for a Compose project, or nothing when it has none. */
function updateCount(images: ImageItem[], project: string): string | null {
  const count = images.filter((image) => image.project === project && image.status === "update").length;
  if (!count) return null;
  return `${count} ${count === 1 ? "update" : "updates"}`;
}

/** Services of one server under their Compose project. */
export function ImageTable({ images }: { images: ImageItem[] }) {
  const hasProjects = images.some((image) => image.project);
  return (
    <Table className="table-fixed">
      <TableHeader>
        <TableRow>
          <TableHead className="pl-6">Service</TableHead>
          <TableHead className="hidden w-[17%] sm:table-cell">Current</TableHead>
          <TableHead className="w-2/5 sm:w-[22%]">Latest</TableHead>
          <TableHead className="hidden w-32 sm:table-cell">Status</TableHead>
          <TableHead className="w-12" />
        </TableRow>
      </TableHeader>
      <TableBody>
        {images.map((image, i) => (
          <Fragment key={image.id}>
            {hasProjects && image.project !== images[i - 1]?.project && (
              <TableRow className="bg-muted/40 hover:bg-muted/40">
                <TableCell colSpan={3} className="text-muted-foreground py-1.5 pl-6 text-xs font-medium">
                  <span className="flex items-center gap-1.5">
                    <Layers className="size-3.5" />
                    <span title={image.project}>{image.projectName || "Without Compose"}</span>
                  </span>
                </TableCell>
                <TableCell colSpan={2} className="text-info hidden py-1.5 text-xs font-medium sm:table-cell">
                  {updateCount(images, image.project)}
                </TableCell>
              </TableRow>
            )}
            <ImageRow image={image} />
          </Fragment>
        ))}
      </TableBody>
    </Table>
  );
}

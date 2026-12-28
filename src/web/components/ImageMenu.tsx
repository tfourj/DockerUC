import { BellOff, Code, ExternalLink, MoreHorizontal, RefreshCw, SkipForward, Tag } from "lucide-react";
import { TAG_POLICIES, TAG_POLICY_LABELS, parseTag, type TagPolicy } from "@shared/images";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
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
const DEFAULT_POLICY = "default";

type ImageSettings = { policy?: TagPolicy | null; ignored?: boolean; skippedTarget?: string | null };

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

/** Actions for an image. They apply on every server that uses it. */
export function ImageMenu({ image }: { image: ImageItem }) {
  const key = image.imageKey;
  const invalidate = [["images"], ["servers"], ["overview"]];
  const check = useAction(() => api.post("/images/check", { key }), { invalidate });
  const change = useAction((set: ImageSettings) => api.patch("/images/settings", { key, ...set }), { invalidate });
  const hasLinks = image.registryUrl || image.sourceUrl;
  if (!key && !hasLinks) return null;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" className="size-8" aria-label={`Actions for ${image.service}`}>
          <MoreHorizontal />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        {key && (
          <>
            <DropdownMenuItem onClick={() => check.mutate(undefined)} disabled={image.ignored}>
              <RefreshCw />
              Check now
            </DropdownMenuItem>
            {image.status === "update" && (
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
            {image.tag && parseTag(image.tag) && (
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>
                  <Tag />
                  Update to
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                  <DropdownMenuRadioGroup
                    value={image.policy ?? DEFAULT_POLICY}
                    onValueChange={(v) => change.mutate({ policy: v === DEFAULT_POLICY ? null : (v as TagPolicy) })}
                  >
                    <DropdownMenuRadioItem value={DEFAULT_POLICY}>Default</DropdownMenuRadioItem>
                    {TAG_POLICIES.map((policy) => (
                      <DropdownMenuRadioItem key={policy} value={policy}>
                        {TAG_POLICY_LABELS[policy]}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )}
          </>
        )}
        {key && hasLinks && <DropdownMenuSeparator />}
        {image.registryUrl && <LinkItem href={image.registryUrl} icon={ExternalLink} label="Open registry" />}
        {image.sourceUrl && <LinkItem href={image.sourceUrl} icon={Code} label="Open source" />}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

import type { ComponentProps, ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

type Props = Omit<ComponentProps<typeof Button>, "title" | "disabled"> & {
  title: string;
  hint: ReactNode;
  /** Why it cannot be used now. It is shown instead of the hint, so the button still reacts to the mouse. */
  blocked?: string | null;
};

/** An icon button that explains itself on hover. */
export function HintButton({ title, hint, blocked, onClick, className = "", ...props }: Props) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          {...props}
          aria-disabled={!!blocked}
          className={blocked ? `${className} opacity-50` : className}
          onClick={(event) => (blocked ? event.preventDefault() : onClick?.(event))}
        />
      </TooltipTrigger>
      <TooltipContent className="max-w-64">
        <p className="font-medium">{title}</p>
        <p>{blocked || hint}</p>
      </TooltipContent>
    </Tooltip>
  );
}

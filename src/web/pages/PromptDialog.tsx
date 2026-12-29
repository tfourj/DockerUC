import { useState } from "react";
import { scriptPrompt, type PromptContext } from "@shared/scripts";
import { Field } from "@/components/common";
import { CopyField } from "@/components/CopyField";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";

type Props = { context: PromptContext; current?: string; onClose: () => void };

/** Writes the prompt a language model needs to make a script. DockerUC sends it nowhere. */
export function PromptDialog({ context, current, onClose }: Props) {
  const [instructions, setInstructions] = useState("");
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Generate prompt</DialogTitle>
        </DialogHeader>
        <div className="grid min-w-0 gap-4">
          <Field label="What should the script do?" htmlFor="prompt-instructions">
            <Textarea
              id="prompt-instructions"
              value={instructions}
              onChange={(event) => setInstructions(event.target.value)}
              placeholder="Restart everything else after the database was updated"
              autoFocus
            />
          </Field>
          <Field
            label="Prompt"
            help="Paste it into an AI chat, and its answer into the script. It names your containers and folders"
          >
            <div className="max-h-72 overflow-y-auto">
              <CopyField value={scriptPrompt(context, instructions, current)} />
            </div>
          </Field>
        </div>
      </DialogContent>
    </Dialog>
  );
}

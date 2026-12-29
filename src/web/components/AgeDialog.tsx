import { useState } from "react";
import { AgeInput } from "@/components/AgeInput";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

type Props = { name: string; value: number; onSave: (minutes: number) => void; onClose: () => void };

/** Sets any minimum age for an image. Shown while it is mounted. */
export function AgeDialog({ name, value, onSave, onClose }: Props) {
  const [minutes, setMinutes] = useState(value);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-sm">
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            onSave(minutes);
            onClose();
          }}
        >
          <DialogHeader>
            <DialogTitle className="leading-snug break-all">Minimum age of {name}</DialogTitle>
          </DialogHeader>
          <AgeInput label="Minimum age" value={minutes} onChange={setMinutes} />
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit">Save</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

import { useState, type ComponentProps } from "react";
import { Input } from "@/components/ui/input";

type Props = Omit<ComponentProps<typeof Input>, "type" | "value" | "onChange" | "onBlur"> & {
  value: number;
  onChange: (value: number) => void;
};

/** A number that can be cleared while typing. Left empty, it goes back to the last value. */
export function NumberInput({ value, onChange, ...props }: Props) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <Input
      {...props}
      type="number"
      required
      value={draft ?? String(value)}
      onChange={(e) => {
        // Typing behind a 0 replaces it.
        const text = e.target.value.replace(/^0+(?=\d)/, "");
        setDraft(text);
        if (text !== "") onChange(Number(text));
      }}
      onBlur={() => setDraft(null)}
    />
  );
}

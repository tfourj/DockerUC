import { useState } from "react";
import { AGE_UNITS, ageUnit, MAX_AGE_MINUTES, type AgeUnit } from "@shared/images";
import { NumberInput } from "@/components/NumberInput";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

type Props = { id?: string; label?: string; value: number; onChange: (minutes: number) => void };

/** An age as a number and its unit. The value is always in minutes. */
export function AgeInput({ id, label, value, onChange }: Props) {
  const [unit, setUnit] = useState<AgeUnit>(() => ageUnit(value));
  const change = (amount: number, next: AgeUnit) => {
    onChange(Math.min(Math.max(0, Math.round(amount * AGE_UNITS[next])), MAX_AGE_MINUTES));
  };
  const amount = value / AGE_UNITS[unit];
  return (
    <div className="flex gap-2">
      <NumberInput
        id={id}
        aria-label={label}
        min={0}
        max={MAX_AGE_MINUTES / AGE_UNITS[unit]}
        step="any"
        className="min-w-0 flex-1"
        value={Number(amount.toFixed(4))}
        onChange={(next) => change(next, unit)}
      />
      <Select
        value={unit}
        onValueChange={(next) => {
          setUnit(next as AgeUnit);
          change(amount, next as AgeUnit);
        }}
      >
        <SelectTrigger className="w-28 capitalize" aria-label="Unit">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {(Object.keys(AGE_UNITS) as AgeUnit[]).map((name) => (
            <SelectItem key={name} value={name} className="capitalize">
              {name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

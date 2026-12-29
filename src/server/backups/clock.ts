const DAY = 86_400_000;

/** The calendar date and time of day in a timezone. Undefined is the one of the server. */
export function zonedParts(date: Date, timeZone: string | undefined) {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  });
  const parts = Object.fromEntries(format.formatToParts(date).map(({ type, value }) => [type, Number(value)]));
  const { year, month, day, hour, minute } = parts as Record<"year" | "month" | "day" | "hour" | "minute", number>;
  return { year, month, day, hour, minute };
}

/** The moment a clock in the timezone shows this time. `local` holds the clock's time as if it was UTC. */
function fromLocal(local: number, timeZone: string | undefined): number {
  let result = local;
  // The second pass uses the offset at the result, which differs around a change of the clocks.
  for (let pass = 0; pass < 2; pass++) {
    const { year, month, day, hour, minute } = zonedParts(new Date(result), timeZone);
    result += local - Date.UTC(year, month - 1, day, hour, minute);
  }
  return result;
}

/** The last time a clock showed HH:MM, and the next time it will. */
export function dailyTimes(time: string, timeZone: string | undefined, now: number): { last: number; next: number } {
  const [hours, minutes] = time.split(":").map(Number) as [number, number];
  const { year, month, day } = zonedParts(new Date(now), timeZone);
  const today = Date.UTC(year, month - 1, day, hours, minutes);
  const [before, at, after] = [today - DAY, today, today + DAY].map((local) => fromLocal(local, timeZone));
  return at! <= now ? { last: at!, next: after! } : { last: before!, next: at! };
}

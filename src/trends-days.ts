import { dayKey } from "@dustinedwards/site-runtime/time";
import { DAY_MS } from "./time";

/** The Monday (UTC) of the week a day falls in, as YYYY-MM-DD. */
export function mondayOf(day: string): string {
  const t = Date.parse(`${day}T00:00:00Z`);
  const dow = (new Date(t).getUTCDay() + 6) % 7;
  return dayKey(new Date(t - dow * DAY_MS), "UTC");
}

/** The Mondays of the last `weeks` weeks, oldest first, ending with this week's. */
export function weekStarts(now: Date, weeks: number): string[] {
  const thisMonday = Date.parse(`${mondayOf(dayKey(new Date(now.getTime()), "UTC"))}T00:00:00Z`);
  return Array.from({ length: weeks }, (_, i) =>
    dayKey(new Date(thisMonday - (weeks - 1 - i) * 7 * DAY_MS), "UTC"),
  );
}

/** The last `days` days, oldest first, ending today. */
export function lastDays(now: Date, days: number): string[] {
  const today = Date.parse(`${dayKey(new Date(now.getTime()), "UTC")}T00:00:00Z`);
  return Array.from({ length: days }, (_, i) =>
    dayKey(new Date(today - (days - 1 - i) * DAY_MS), "UTC"),
  );
}

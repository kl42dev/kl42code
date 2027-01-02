import { INDEFINITE_SNOOZE_UNTIL } from "@t3tools/contracts/settings";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

const DATE_TIME_WITH_ZONE =
  /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u;

/**
 * `Date.parse` alone accepts a bare year, rolls February 31 into March and reads a time without a
 * zone in the server's own. Returns undefined for those, and for a time that is not after `now`.
 */
export function parseSnoozeUntil(value: string, now: DateTime.Utc): DateTime.Utc | undefined {
  const day = DATE_TIME_WITH_ZONE.exec(value)?.[1];
  if (day === undefined) return undefined;
  const midnight = DateTime.make(`${day}T00:00:00Z`);
  if (Option.isNone(midnight) || !DateTime.formatIso(midnight.value).startsWith(day)) {
    return undefined;
  }
  // An offset can push the last day of 9999 into a year ISO strings no longer sort by.
  const wakeAtMs = Math.min(Date.parse(value), Date.parse(INDEFINITE_SNOOZE_UNTIL));
  return wakeAtMs > DateTime.toEpochMillis(now) ? DateTime.makeUnsafe(wakeAtMs) : undefined;
}

export const invalidSnoozeUntil = (value: string) =>
  `snooze wake time ${value} must be a future date and time with a time zone, such as 2030-01-31T09:00:00Z.`;

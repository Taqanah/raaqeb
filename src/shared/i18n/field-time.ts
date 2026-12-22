/**
 * The text a form's time field holds: the zone's wall-clock minute, and in the hour a clock change
 * repeats its offset too (`2026-10-25T02:30+01:00`), so the text always names one instant.
 */
import { isoTimestamp } from "./format.ts";
import type { MessageId } from "./messages.ts";
import { readingsOf, wallTime } from "./timezone.ts";

const minuteLength = "2026-10-25T02:30".length;
const secondsLength = "2026-10-25T02:30:00".length;

/** Both instants the field's minute could be, each with the text that names it; none unless a clock change repeats it. */
export function fieldChoices(
  value: string,
  timeZone: string
): { readonly at: number; readonly value: string }[] {
  const minute = value.slice(0, minuteLength);
  const instants = readingsOf(minute, timeZone)?.instants ?? [];
  return instants.length < 2
    ? []
    : instants.map((at) => ({
        at,
        value: `${minute}${isoTimestamp(at, timeZone).slice(secondsLength)}`,
      }));
}

/** An instant as the field holds it, to the minute. */
export function fieldTime(ms: number, timeZone: string): string {
  const minute = wallTime(ms, timeZone);
  const whole = Math.floor(ms / 60_000) * 60_000;
  return (
    fieldChoices(minute, timeZone).find(({ at }) => at === whole)?.value ??
    minute
  );
}

/** What a time field's text names: an instant; or the reason a clock change leaves it without one; or neither, when it is no time. */
export interface FieldReading {
  readonly at?: number;
  readonly refusal?: MessageId;
}

export function readField(value: string, timeZone: string): FieldReading {
  const instants = readingsOf(value.slice(0, minuteLength), timeZone)?.instants;
  if (instants?.length === 0) {
    return { refusal: "maintenance_refused_skipped" };
  }
  if (instants?.length === 2) {
    const chosen = fieldChoices(value, timeZone).find(
      (each) => each.value === value
    );
    return chosen
      ? { at: chosen.at }
      : { refusal: "maintenance_refused_repeated" };
  }
  return instants ? { at: instants[0] } : {};
}

/**
 * Whether a monitor's operator notification goes now (CONTEXT.md "Outage", "Dependency"). Every
 * path that notifies asks here: a check, a parent's recovery, a window's end, a restart, a warning
 * and a reminder. No I/O.
 */

import type { Check, CheckResult } from "@/shared/schemas/check.ts";
import type { MonitorFields } from "@/shared/schemas/monitor.ts";

/** What holds a monitor's notifications now. */
export interface Held {
  /** Its latest checks in a row are fewer than its threshold asks: failing ones for a down notification, good ones for a recovered one. */
  readonly counting?: boolean;
  /** A maintenance window in progress covers it. */
  readonly covered: boolean;
  /** When a monitor it depends on last stopped holding it, in this run; nothing when none has. */
  readonly freedAt?: number;
  /** A monitor it depends on is known to be down now. */
  readonly parentDown: boolean;
}

/** What withholds a monitor's notifications now, which its page names; a window first, since its end is known. */
export type Hold = "counting" | "parent" | "window";

/** The hold that withholds them, by the facts; nothing when none does. */
export function holdOf(held: Held): Hold | undefined {
  if (held.covered) {
    return "window";
  }
  if (held.parentDown) {
    return "parent";
  }
  return held.counting ? "counting" : undefined;
}

/** What an open outage's down notification needs now: to be sent, or a check begun after its parents let go, since an older one may only repeat their fault. Nothing when it went already or is held. */
export function downNeeds(
  announced: boolean,
  held: Held,
  checkedAt: number
): "check" | "send" | undefined {
  if (announced || holdOf(held)) {
    return;
  }
  return held.freedAt === undefined || checkedAt >= held.freedAt
    ? "send"
    : "check";
}

/**
 * Whether a notification other than a down one is due. A degraded end goes even behind a down parent, so
 * an on-call tool's alert never stays open; a recovered one waits in the queue for a window's end.
 */
export function goes(
  kind:
    | "certificate_expiring"
    | "degraded_ended"
    | "degraded_started"
    | "domain_expiring"
    | "recovered"
    | "reminder",
  held: Held,
  announced: boolean
): boolean {
  if (kind === "recovered") {
    return announced && !held.counting;
  }
  if (held.covered) {
    return false;
  }
  if (kind === "degraded_ended") {
    return true;
  }
  return !held.parentDown && (kind !== "reminder" || announced);
}

/** How many of a monitor's latest checks in a row were each of these: the one count its thresholds are held to. */
export interface InARow {
  readonly failing: number;
  readonly good: number;
  readonly notSlow: number;
  /** Slow checks succeeded, so they are good ones too. */
  readonly slow: number;
}

export const noChecks: InARow = { failing: 0, good: 0, notSlow: 0, slow: 0 };

/** The counts once one more check settled. */
export function countOn(before: InARow, result: CheckResult): InARow {
  const next = (is: boolean, count: number) => (is ? count + 1 : 0);
  return {
    failing: next(result === "down", before.failing),
    good: next(result !== "down", before.good),
    notSlow: next(result !== "degraded", before.notSlow),
    slow: next(result === "degraded", before.slow),
  };
}

type Thresholds = Pick<MonitorFields, "failureThreshold" | "successThreshold">;

/** One slow check is not news, whatever a monitor's thresholds; nor, in a slow period, is one that is not slow. */
const slowChecksMin = 2;

/** How many slow checks in a row start a slow period, by the failure threshold; or, not slow, end one, by the success threshold. */
export function slowNeeded(threshold = 1): number {
  return Math.max(slowChecksMin, threshold);
}

/** Which of the degraded pair the counts call for; `told` when a start went and nothing since said its end. */
export function slowNeeds(
  told: boolean,
  { failing, notSlow, slow }: InARow,
  { failureThreshold = 1, successThreshold }: Thresholds
): "degraded_ended" | "degraded_started" | undefined {
  if (!told) {
    return slow >= slowNeeded(failureThreshold)
      ? "degraded_started"
      : undefined;
  }
  // While failing checks are still counted, a down notification may be about to say it.
  const counting = failing > 0 && failing < failureThreshold;
  return notSlow >= slowNeeded(successThreshold) && !counting
    ? "degraded_ended"
    : undefined;
}

/** When the check began that started the slow period a monitor's stored checks, oldest first, leave told; nothing when they leave none. After a restart, what they called for is taken to have gone, so its end goes rather than leave an alert open. */
export function slowSince(
  checks: readonly Pick<Check, "result" | "startedAt">[],
  thresholds: Thresholds
): number | undefined {
  let row = noChecks;
  let since: number | undefined;
  for (const { result, startedAt } of checks) {
    row = countOn(row, result);
    if (row.failing >= (thresholds.failureThreshold ?? 1)) {
      since = undefined;
    } else if (slowNeeds(since !== undefined, row, thresholds)) {
      since = since === undefined ? startedAt : undefined;
    }
  }
  return since;
}

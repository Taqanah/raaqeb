/**
 * Whether a monitor's operator notification goes now (CONTEXT.md "Outage", "Dependency"). Every
 * path that notifies asks here: a check, a parent's recovery, a window's end, a restart, a warning
 * and a reminder. No I/O.
 */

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
 * Whether a notification other than a down one goes. A degraded end goes even behind a down parent, so
 * an on-call tool's alert never stays open.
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
  if (held.covered) {
    return false;
  }
  if (kind === "recovered" || kind === "degraded_ended") {
    return kind === "degraded_ended" || (announced && !held.counting);
  }
  return !held.parentDown && (kind !== "reminder" || announced);
}

/**
 * Whether a monitor's operator notification goes now (CONTEXT.md "Outage", "Dependency"). Every
 * path that notifies asks here: a check, a parent's recovery, a window's end, a restart, a warning
 * and a reminder. No I/O.
 */

/** What holds a monitor's notifications now. */
export interface Held {
  /** A maintenance window in progress covers it. */
  readonly covered: boolean;
  /** When a monitor it depends on last stopped holding it, in this run; nothing when none has. */
  readonly freedAt?: number;
  /** A monitor it depends on is known to be down now. */
  readonly parentDown: boolean;
}

/** What an open outage's down notification needs now: to be sent, or a check begun after its parents let go, since an older one may only repeat their fault. Nothing when it went already or is held. */
export function downNeeds(
  announced: boolean,
  held: Held,
  checkedAt: number
): "check" | "send" | undefined {
  if (announced || held.covered || held.parentDown) {
    return;
  }
  return held.freedAt === undefined || checkedAt >= held.freedAt
    ? "send"
    : "check";
}

/**
 * Whether a notification other than a down one goes. A recovered one follows its outage's down
 * notification, and a degraded end always goes, even behind a down parent, so an on-call tool's
 * alert never stays open. A reminder repeats only a down notification that went.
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
    return kind === "degraded_ended" || announced;
  }
  return !held.parentDown && (kind !== "reminder" || announced);
}

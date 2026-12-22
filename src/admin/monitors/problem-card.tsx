/** What is wrong with the monitor now, first on its page while it is down or degraded: why, since when, the monitor's description, and what the operator may do. */
import { Link } from "@tanstack/react-router";
import { type ReactNode, useCallback, useRef, useState } from "react";
import { useAllows } from "@/admin/shell/role.tsx";
import {
  formatDateTimeWithZone,
  formatDuration,
  type TimeOptions,
} from "@/shared/i18n/format.ts";
import { useMessages } from "@/shared/i18n/react.tsx";
import type { Check } from "@/shared/schemas/check.ts";
import {
  type MonitorDetail,
  recentChecksShown,
} from "@/shared/schemas/detail.ts";
import { type CheckType, checkTypeOf } from "@/shared/schemas/monitor.ts";
import type { Outage } from "@/shared/schemas/outage.ts";
import {
  type ReasonCode,
  type ReasonParams,
  reasonMessageId,
  reasonName,
  reasons,
} from "@/shared/schemas/reason.ts";
import { Button, buttonVariants } from "@/shared/ui/button.tsx";
import { Card, CardContent } from "@/shared/ui/card.tsx";
import { CheckIcon } from "@/shared/ui/icons.tsx";
import { LinkedText } from "@/shared/ui/linked-text.tsx";
import { Token } from "@/shared/ui/token.tsx";
import { detailOf, FailureError } from "./check-parts.tsx";
import { TellingLine } from "./telling-line.tsx";

interface Problem {
  /** The oldest check read already had it: it began then or earlier. */
  readonly earlier?: boolean;
  /** What the check saw, with the assertion it failed. */
  readonly failure?: Parameters<typeof detailOf>[1] & {
    readonly error?: string | undefined;
  };
  /** The latest check, when it failed for another reason, or with another status, than the outage opened with. */
  readonly latest?: Check | undefined;
  /** None for a degraded monitor, which has no outage. */
  readonly outage?: Outage;
  readonly reason: ReasonCode;
  readonly since: number;
}

/** The open outage as the check that opened it saw it, as its notification says it; or the latest checks' slow answers. */
function problemOf({
  failure,
  monitor,
  outages,
  recent,
  state,
}: MonitorDetail): Problem | undefined {
  const [outage] = outages;
  const [latest] = recent;
  if (outage && outage.endedAt === undefined) {
    return {
      failure,
      latest:
        latest?.result === "down" &&
        (latest.reason !== outage.reason ||
          (failure?.params.reason === "unexpected_status" &&
            failure.params.observed !== latest.statusCode))
          ? latest
          : undefined,
      outage,
      reason: outage.reason,
      since: outage.startedAt,
    };
  }
  if (monitor.paused || state !== "degraded" || !latest) {
    return;
  }
  const before = recent.findIndex((check) => check.result !== "degraded");
  const first = before === -1 ? recent.at(-1) : recent[before - 1];
  return {
    earlier: before === -1 && recent.length === recentChecksShown,
    failure:
      monitor.degradedMs === undefined || latest.responseMs === undefined
        ? undefined
        : {
            params: {
              limitMs: monitor.degradedMs,
              observedMs: latest.responseMs,
              reason: "slow",
            },
          },
    // The check itself passed, and is stored so: what makes it degraded is its time.
    reason: reasons.slow,
    since: (first ?? latest).startedAt,
  };
}

/** The reasons whose words say all that the driver's own text does. */
const saysAll: ReadonlySet<ReasonParams["reason"]> = new Set([
  "certificate_expired",
  "connection_refused",
  "dns_failed",
  "timeout",
  "too_many_redirects",
]);

export function ProblemCard({
  clock,
  detail,
  onAcknowledge,
}: {
  readonly clock: TimeOptions;
  readonly detail: MonitorDetail;
  readonly onAcknowledge: () => Promise<void>;
}): ReactNode {
  const messages = useMessages();
  const { locale, t } = messages;
  const allowed = useAllows();
  const [sending, setSending] = useState(false);
  const headline = useRef<HTMLParagraphElement>(null);
  const acknowledge = useCallback(async () => {
    if (sending) {
      return;
    }
    setSending(true);
    await onAcknowledge().finally(() => setSending(false));
  }, [onAcknowledge, sending]);
  // The button leaves once its outage is acknowledged: the focus it had stays in the block rather than fall to the top of the page.
  const handOver = useCallback(
    (button: HTMLElement | null) => () => {
      if (document.activeElement === button) {
        headline.current?.focus({ preventScroll: true });
      }
    },
    []
  );
  const problem = problemOf(detail);
  if (!problem) {
    return null;
  }
  const { monitor, now } = detail;
  const { failure, latest, outage, since } = problem;
  const reason = reasonName(problem.reason) ?? "unknown";
  const { expected, observed } = detailOf(messages, failure);
  // A header or a path that was not there: "An assertion failed empty" would say nothing.
  const absent =
    failure && "observed" in failure.params && failure.params.observed === "";
  const when = formatDateTimeWithZone(locale, since, clock);
  return (
    <Card data-problem={reason} data-slot="problem">
      <CardContent className="flex flex-col gap-4">
        {/* The actions come before the description, so its length never moves them. */}
        <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-4">
          <div className="flex min-w-0 flex-1 basis-80 flex-col gap-1">
            <p
              className="wrap-anywhere line-clamp-3 font-semibold text-lg outline-none"
              ref={headline}
              tabIndex={-1}
            >
              {t(reasonMessageId(reason, checkTypeOf(monitor)))}
              {observed === undefined || absent ? null : <> {observed}</>}
            </p>
            {failure?.error && !saysAll.has(failure.params.reason) ? (
              <FailureError
                error={failure.error}
                reason={failure.params.reason}
              />
            ) : null}
            <p className="flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
              {expected === undefined ? null : (
                <span className="wrap-anywhere">
                  {t("monitor_test_expected")} {expected}
                </span>
              )}
              {absent ? (
                <span>
                  {t("monitor_test_observed")} {observed}
                </span>
              ) : null}
              <time dateTime={new Date(since).toISOString()}>
                {problem.earlier
                  ? t("monitor_problem_since_or_earlier", { when })
                  : t("monitor_problem_since", {
                      duration: formatDuration(locale, now - since),
                      when,
                    })}
              </time>
            </p>
            {latest ? (
              <LatestCheck check={latest} checkType={checkTypeOf(monitor)} />
            ) : null}
          </div>
          <div className="flex flex-wrap gap-2">
            {outage &&
            outage.acknowledgedAt === undefined &&
            allowed("acknowledge") ? (
              <Button
                aria-disabled={sending}
                data-slot="acknowledge-outage"
                onClick={acknowledge}
                ref={handOver}
                type="button"
              >
                <CheckIcon />
                {t("monitor_acknowledge")}
              </Button>
            ) : null}
            {allowed("incidents") ? (
              <Link
                className={buttonVariants({ variant: "outline" })}
                data-slot="open-incident"
                search={{ monitor: monitor.id }}
                to="/admin/incidents/new"
              >
                {t("channel_link_open_incident")}
              </Link>
            ) : null}
          </div>
        </div>
        {detail.telling ? (
          <TellingLine clock={clock} now={now} telling={detail.telling} />
        ) : null}
        {monitor.description ? (
          <p
            className="wrap-anywhere max-h-48 overflow-y-auto whitespace-pre-line"
            data-slot="monitor-description"
            dir="auto"
          >
            <LinkedText text={monitor.description} />
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

/** Why the latest check failed, where that is no longer why the outage opened. */
function LatestCheck({
  check,
  checkType,
}: {
  readonly check: Check;
  readonly checkType: CheckType | undefined;
}): ReactNode {
  const { t } = useMessages();
  const reason = reasonName(check.reason) ?? "unknown";
  return (
    <p data-latest={reason}>
      {t("monitor_problem_latest", {
        reason: t(reasonMessageId(reason, checkType)),
      })}
      {reason !== "unexpected_status" ||
      check.statusCode === undefined ? null : (
        <>
          {" "}
          <Token>{String(check.statusCode)}</Token>
        </>
      )}
    </p>
  );
}

/**
 * Every relative time counts from the moment the server read the page, never from the browser's
 * clock, so hydration sees the same text.
 */
import { Link } from "@tanstack/react-router";
import {
  type ComponentProps,
  type ReactNode,
  useCallback,
  useState,
} from "react";
import { useCan } from "@/admin/shell/role.tsx";
import {
  type CertificateLife,
  certificateExpiresWithin,
  expiryDaysOf,
  intermediateShare,
} from "@/shared/domain/certificates.ts";
import { dayZoom, zoomedChart } from "@/shared/domain/chart.ts";
import { spanChecksShown } from "@/shared/domain/checks.ts";
import { registrationExpiring } from "@/shared/domain/registrations.ts";
import { displayedUptime, type UptimeReading } from "@/shared/domain/uptime.ts";
import {
  formatDateTime,
  formatDateTimeWithZone,
  formatDuration,
  formatNumber,
  formatResponseTime,
  formatRunTime,
  formatSpanTime,
  formatTimeSpan,
  formatUnit,
  formatUptime,
  formatWhen,
  type TimeOptions,
} from "@/shared/i18n/format.ts";
import type { Locale } from "@/shared/i18n/locale.ts";
import type { MessageId } from "@/shared/i18n/messages.ts";
import { useMessages } from "@/shared/i18n/react.tsx";
import type { CertificateRecord } from "@/shared/schemas/certificate.ts";
import { tlsExpiryDefaultDays } from "@/shared/schemas/certificate.ts";
import type { Check } from "@/shared/schemas/check.ts";
import {
  type ChartRange,
  type ChartSpan,
  type CheckRecordResult,
  chartRanges,
  type HistoryRefusal,
  type MonitorDay,
  type MonitorDetail,
  type SpanChecksPage,
  type SpanChecksResult,
} from "@/shared/schemas/detail.ts";
import {
  type CaptureMode,
  type CheckType,
  checkTypeOf,
  isCalled,
  isReadable,
  probesOnly,
  type StoredMonitor,
} from "@/shared/schemas/monitor.ts";
import type { Outage } from "@/shared/schemas/outage.ts";
import { reasonMessageId, reasonName } from "@/shared/schemas/reason.ts";
import type { DomainRegistration } from "@/shared/schemas/registration.ts";
import { Alert, AlertDescription } from "@/shared/ui/alert.tsx";
import { Badge } from "@/shared/ui/badge.tsx";
import { Button, buttonVariants } from "@/shared/ui/button.tsx";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/shared/ui/card.tsx";
import { cn } from "@/shared/ui/cn.ts";
import { FieldError } from "@/shared/ui/field.tsx";
import { FolderIcon, TriangleAlertIcon, XIcon } from "@/shared/ui/icons.tsx";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/shared/ui/table.tsx";
import { Token } from "@/shared/ui/token.tsx";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/shared/ui/tooltip.tsx";
import { UptimeBar } from "@/shared/ui/uptime-bar.tsx";
import {
  CapturedResponse,
  CheckTypeBadge,
  FailureDetail,
  Pair,
  resultWords,
  UnreadableNotice,
} from "./check-parts.tsx";
import { ResponseChart } from "./detail-chart.tsx";
import { HeartbeatPanel } from "./heartbeat-parts.tsx";
import { LocationsCard } from "./location-card.tsx";
import {
  MaintenanceBadge,
  SourceBadge,
  StateBadge,
  windowNotice,
} from "./monitor-item.tsx";
import { ProblemCard } from "./problem-card.tsx";

/** Each range's length in words, from Intl: `24 ساعة`, `7 days`. */
const windowUnits: Readonly<
  Record<ChartRange, readonly [number, "hour" | "day"]>
> = {
  "24h": [24, "hour"],
  "7d": [7, "day"],
  "30d": [30, "day"],
  "90d": [90, "day"],
};

function windowWords(locale: Locale, window: ChartRange): string {
  const [amount, unit] = windowUnits[window];
  return formatUnit(locale, amount, unit, "long");
}

const historyRefusals: Readonly<Record<HistoryRefusal, MessageId>> = {
  busy: "monitor_history_busy",
  unavailable: "setting_export_unavailable",
};

function HistoryRefused({
  refused,
}: Pick<MonitorDetailViewProps, "refused">): ReactNode {
  const { t } = useMessages();
  return refused ? (
    <FieldError data-slot="history-refused">
      {t(historyRefusals[refused])}
    </FieldError>
  ) : null;
}

export interface MonitorDetailViewProps {
  readonly clock: TimeOptions;
  /** "Close open alerts" was pressed and its check is not in yet. */
  readonly closing?: boolean;
  readonly detail: MonitorDetail;
  /** Acknowledges the open outage the page shows. */
  readonly onAcknowledge: () => Promise<void>;
  /** Closes an external alert monitor's open alerts; absent for a role that does not edit monitors. */
  readonly onCloseAlerts?: () => void;
  readonly onRange: (range: ChartRange) => void;
  /** Zooms the chart into a selected span; without it the chart selects nothing. */
  readonly onZoom?: (span: ChartSpan) => void;
  readonly onZoomOut?: () => void;
  readonly openRecord: (startedAt: number) => Promise<CheckRecordResult>;
  /** Reads a page of a zoomed span's checks for "show more"; without it the list keeps its first page. */
  readonly readSpanChecks?: (span: ChartSpan) => Promise<SpanChecksResult>;
  /** Why the history asked for could not download, from the page's search. */
  readonly refused?: HistoryRefusal;
  /** The span the address asks the chart to zoom into, if any. */
  readonly zoom?: ChartSpan;
}

/** What a check's time is called: a heartbeat monitor's is its job's run. */
function timeLabel(type: CheckType | undefined): MessageId {
  return type === "heartbeat" ? "monitor_run_time" : "monitor_response_time";
}

export function MonitorDetailView({
  clock,
  closing = false,
  detail,
  onAcknowledge,
  onCloseAlerts,
  onRange,
  onZoom,
  onZoomOut,
  openRecord,
  readSpanChecks,
  refused,
  zoom,
}: MonitorDetailViewProps): ReactNode {
  const { locale, t } = useMessages();
  const { monitor } = detail;
  const heartbeat = monitor.config.type === "heartbeat";
  // The address's span counts only where the read zoomed into it; a span too narrow or too old reads the range.
  const zoomed =
    zoom && detail.chart && zoomedChart(zoom, detail.now) ? zoom : undefined;
  const download = new URLSearchParams({ range: detail.chart?.range ?? "24h" });
  if (zoomed) {
    download.set("from", String(zoomed.from));
    download.set("to", String(zoomed.to));
  }
  return (
    <div className="flex flex-col gap-6" data-monitor={monitor.id}>
      <Summary clock={clock} detail={detail} />
      {/* One that cannot be read is not checked, so nothing says what is wrong with its target, and nothing of it is closed until it is repaired. */}
      {isReadable(monitor) ? (
        <>
          <ProblemCard
            clock={clock}
            detail={detail}
            onAcknowledge={onAcknowledge}
          />
          <OpenAlerts
            closing={closing}
            count={detail.openAlerts}
            onClose={onCloseAlerts}
            paused={monitor.paused}
          />
        </>
      ) : (
        <UnreadableNotice monitor={monitor} />
      )}
      <UptimeTiles monitorId={monitor.id} readings={detail.uptime} />
      {detail.locations ? (
        <LocationsCard
          clock={clock}
          locations={detail.locations}
          monitor={monitor}
          now={detail.now}
        />
      ) : null}
      <MonitorDays
        clock={clock}
        detail={detail}
        onZoom={detail.chart ? onZoom : undefined}
      />
      {detail.chart ? (
        <Card data-slot="chart-card">
          <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3">
            <CardTitle>{t(timeLabel(checkTypeOf(monitor)))}</CardTitle>
            <div className="flex flex-wrap items-center gap-2">
              {zoomed ? (
                <Button
                  aria-label={t("monitor_chart_zoom_out")}
                  // A span's two dates outrun a phone's width, so the chip wraps.
                  className="h-auto min-h-8 max-w-full whitespace-normal py-1 text-start tabular-nums"
                  data-slot="chart-zoom-out"
                  onClick={onZoomOut}
                  size="sm"
                  title={t("monitor_chart_zoom_out")}
                  type="button"
                  variant="secondary"
                >
                  {formatTimeSpan(locale, zoomed.from, zoomed.to, clock)}
                  <XIcon />
                </Button>
              ) : null}
              {/* Zoomed, the chart shows the span, so no range reads as chosen; a click on one leaves the span for it. */}
              <RangeSwitch
                current={zoomed ? undefined : detail.chart.range}
                onRange={onRange}
              />
              <a
                className={buttonVariants({ variant: "outline" })}
                data-slot="history-download"
                href={`/admin/monitors/${encodeURIComponent(monitor.id)}/history.jsonl.zst?${download}`}
              >
                {t("monitor_history_download")}
              </a>
            </div>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <HistoryRefused refused={refused} />
            <ResponseChart
              clock={clock}
              degradedMs={monitor.degradedMs}
              formatTime={heartbeat ? formatRunTime : formatResponseTime}
              onZoom={onZoom}
              onZoomOut={onZoomOut}
              series={detail.chart}
              zoomed={zoomed !== undefined}
            />
          </CardContent>
        </Card>
      ) : null}
      {isCalled(monitor.config.type) ? (
        <HeartbeatPanel
          clock={clock}
          heartbeat={detail.heartbeat}
          kind={monitor.config.type === "webhook" ? "webhook" : "heartbeat"}
        />
      ) : null}
      <RecentChecks
        clock={clock}
        detail={detail}
        // A new span starts its list again at the first page.
        key={zoomed ? `${zoomed.from}-${zoomed.to}` : "recent"}
        openRecord={openRecord}
        readSpanChecks={readSpanChecks}
        span={zoomed}
      />
      <OutageList clock={clock} detail={detail} />
      {detail.certificate ? (
        <CertificateCard
          clock={clock}
          monitor={monitor}
          now={detail.now}
          record={detail.certificate}
        />
      ) : null}
      {detail.registration ? (
        <RegistrationCard
          clock={clock}
          now={detail.now}
          record={detail.registration}
        />
      ) : null}
    </div>
  );
}

/** The monitor's day bar over the chart: the shared bar and its card, which lists the day's outages and zooms the chart to the day. */
function MonitorDays({
  clock,
  detail,
  onZoom,
}: {
  readonly clock: TimeOptions;
  readonly detail: MonitorDetail;
  /** Zooms the chart to a day; none without a chart. */
  readonly onZoom: ((span: ChartSpan) => void) | undefined;
}): ReactNode {
  const { t } = useMessages();
  const checkType = checkTypeOf(detail.monitor);
  const footer = useCallback(
    (day: MonitorDay, close: () => void) => {
      // Nothing to zoom to without a chart, or in the first minutes of today.
      const span = onZoom && dayZoom(Date.parse(day.date), detail.now);
      return span || day.outages.length > 0 ? (
        <DayFooter
          checkType={checkType}
          clock={clock}
          close={close}
          day={day}
          now={detail.now}
          onZoom={onZoom}
          span={span}
        />
      ) : null;
    },
    [checkType, clock, detail.now, onZoom]
  );
  return (
    <Card data-slot="monitor-days">
      <CardHeader>
        <CardTitle>{t("monitor_days_title")}</CardTitle>
      </CardHeader>
      <CardContent>
        <UptimeBar
          calendar={clock.calendar}
          caption={false}
          days={detail.days}
          footer={footer}
          notice={windowNotice}
          percentages={false}
        />
      </CardContent>
    </Card>
  );
}

/** A day card's foot on the detail: the day's outages, then the button that zooms the chart to the day and closes the card. */
function DayFooter({
  checkType,
  clock,
  close,
  day,
  now,
  onZoom,
  span,
}: {
  /** The monitor's check type, which a reason's words can depend on. */
  readonly checkType: CheckType | undefined;
  readonly clock: TimeOptions;
  readonly close: () => void;
  readonly day: MonitorDay;
  readonly now: number;
  readonly onZoom: ((span: ChartSpan) => void) | undefined;
  /** The day's span on the chart; none hides the button. */
  readonly span: ChartSpan | undefined;
}): ReactNode {
  const { locale, t } = useMessages();
  const zoom = useCallback(() => {
    close();
    if (span) {
      onZoom?.(span);
    }
  }, [close, onZoom, span]);
  return (
    <div className="flex flex-col gap-2">
      {day.outages.length > 0 ? (
        <ul className="flex flex-col gap-1.5" data-slot="day-outages">
          {day.outages.map((outage) => (
            <li className="flex items-start gap-1.5" key={outage.startedAt}>
              <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0 text-status-down" />
              <span className="flex flex-col">
                <span>
                  {formatTimeSpan(
                    locale,
                    outage.startedAt,
                    outage.endedAt ?? now,
                    clock
                  )}
                </span>
                <span className="text-muted-foreground">
                  {outage.endedAt === undefined
                    ? t("monitor_outage_ongoing", {
                        duration: formatDuration(
                          locale,
                          now - outage.startedAt
                        ),
                      })
                    : formatDuration(locale, outage.endedAt - outage.startedAt)}
                  {" · "}
                  {t(
                    reasonMessageId(
                      reasonName(outage.reason) ?? "unknown",
                      checkType
                    )
                  )}
                </span>
              </span>
            </li>
          ))}
        </ul>
      ) : null}
      {span ? (
        <Button
          className="self-start"
          data-slot="day-zoom"
          onClick={zoom}
          size="sm"
          type="button"
          variant="outline"
        >
          {t("monitor_day_show_on_chart")}
        </Button>
      ) : null}
    </div>
  );
}

/** An external alert monitor's open alerts, with the way out for the ones whose closing call will never come. It stays through the close, until the asked check is in. */
function OpenAlerts({
  closing,
  count,
  onClose,
  paused,
}: {
  readonly closing: boolean;
  readonly count: number;
  /** Absent for a role that does not edit monitors. */
  readonly onClose: (() => void) | undefined;
  readonly paused: boolean;
}): ReactNode {
  const { t } = useMessages();
  if (count === 0 && !closing) {
    return null;
  }
  const open = paused ? "monitor_open_alerts_paused" : "monitor_open_alerts";
  return (
    <Alert data-slot="open-alerts">
      <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
        <span>
          {count === 0 ? t("monitor_alerts_closed") : t(open, { count })}
          {onClose && count > 0
            ? ` ${t("monitor_open_alerts_close", { count })}`
            : null}
        </span>
        {onClose ? (
          <Button
            data-slot="close-alerts"
            disabled={closing}
            onClick={onClose}
            size="sm"
            variant="outline"
          >
            {closing ? t("monitor_checking") : t("monitor_close_alerts")}
          </Button>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}

/** The state, the target, the check type, the schedule, the organization and the last check, in one row. */
function Summary({
  clock,
  detail,
}: {
  readonly clock: TimeOptions;
  readonly detail: MonitorDetail;
}): ReactNode {
  const { locale, t } = useMessages();
  const { monitor } = detail;
  const [latest] = detail.recent;
  const [outage] = detail.outages;
  // Its probes keep their own schedule: the install reads their results once an interval.
  const nextResultAt = latest && latest.startedAt + monitor.intervalMs;
  return (
    <div
      className="flex flex-wrap items-center gap-x-6 gap-y-3 text-sm"
      data-slot="monitor-summary"
    >
      <span className="flex flex-wrap items-center gap-x-2">
        <StateBadge
          heard={detail.heartbeat?.last !== undefined}
          monitor={monitor}
          state={detail.state}
          unknown={detail.unknown}
        />
        {detail.covered && !monitor.paused ? <MaintenanceBadge /> : null}
        {outage && outage.endedAt === undefined ? (
          // Here before anyone acknowledges, so a screen reader hears that the button did its work.
          <span role="status">
            <Acknowledged clock={clock} now={detail.now} outage={outage} />
          </span>
        ) : null}
      </span>
      {monitor.resumeAt === undefined ? null : (
        <span className="text-muted-foreground" data-slot="monitor-resumes">
          {t("monitor_resumes", {
            when: formatDateTime(locale, monitor.resumeAt, clock),
          })}
        </span>
      )}
      {monitor.target ? (
        <Token className="break-all" data-slot="monitor-target">
          {monitor.target}
        </Token>
      ) : null}
      <CheckTypeBadge monitor={monitor} />
      {/* An external alert monitor has no schedule: its tool calls when an alert changes. */}
      {monitor.config.type === "webhook" ? null : (
        <span className="text-muted-foreground">
          <Schedule locale={locale} monitor={monitor} />
        </span>
      )}
      {isReadable(monitor) && probesOnly(monitor) && !monitor.paused ? (
        <span className="text-muted-foreground" data-slot="from-probes">
          {nextResultAt === undefined || nextResultAt <= detail.now
            ? t("monitor_from_probes")
            : t("monitor_from_probes_next", {
                when: formatWhen(locale, nextResultAt, {
                  ...clock,
                  now: detail.now,
                }),
              })}
        </span>
      ) : null}
      {monitor.group ? (
        <Badge variant="secondary">
          <FolderIcon />
          {monitor.group}
        </Badge>
      ) : null}
      <SourceBadge monitor={monitor} />
      {monitor.tags.map((tag) => (
        <Badge key={tag} variant="secondary">
          {tag}
        </Badge>
      ))}
      <span className="ms-auto text-muted-foreground" data-slot="last-check">
        {latest
          ? t("monitor_last_check", {
              when: formatWhen(locale, latest.startedAt, {
                ...clock,
                now: detail.now,
              }),
            })
          : t("monitor_no_checks")}
      </span>
      {detail.tellsNoOne ? <TellsNoOne monitor={monitor} /> : null}
    </div>
  );
}

/** Says that no one is told, and where to choose who is: in the form, or in the file that manages the monitor. */
function TellsNoOne({
  monitor,
}: {
  readonly monitor: StoredMonitor;
}): ReactNode {
  const { t } = useMessages();
  const changes = useCan("monitors");
  return (
    <p
      className="flex basis-full gap-x-2 text-muted-foreground"
      data-slot="monitor-tells-no-one"
    >
      <TriangleAlertIcon className="mt-0.75 size-3.5 shrink-0 text-status-degraded-text" />
      <span>
        {t("monitor_tells_no_one")}{" "}
        {changes && monitor.managed ? t("monitor_channels_in_file") : null}
        {changes && !monitor.managed ? (
          <Link
            className="whitespace-nowrap font-medium text-foreground underline underline-offset-4"
            hash="section-notifications"
            params={{ id: monitor.id }}
            to="/admin/monitors/$id/edit"
          >
            {t("monitor_choose_channel")}
          </Link>
        ) : null}
      </span>
    </p>
  );
}

function Schedule({
  locale,
  monitor,
}: {
  readonly locale: Locale;
  readonly monitor: StoredMonitor;
}): ReactNode {
  const { t } = useMessages();
  const { config } = monitor;
  if (config.type !== "heartbeat") {
    return t("monitor_every", {
      interval: formatDuration(locale, monitor.intervalMs),
    });
  }
  return config.schedule.kind === "every" ? (
    t("monitor_every", {
      interval: formatDuration(locale, config.schedule.everyMs),
    })
  ) : (
    <Token>{config.schedule.expression}</Token>
  );
}

function UptimeTiles({
  monitorId,
  readings,
}: {
  readonly monitorId: string;
  readonly readings: readonly UptimeReading[];
}): ReactNode {
  const { t } = useMessages();
  return (
    <div className="flex flex-col gap-3" data-slot="uptime-figures">
      <div className="grid grid-cols-2 gap-x-6">
        {readings.map((reading) => (
          <UptimeTile key={reading.window} reading={reading} />
        ))}
      </div>
      <Link
        className="self-start font-medium text-sm underline underline-offset-4"
        data-slot="uptime-report"
        search={{ id: monitorId, subject: "monitor" }}
        to="/admin/reports"
      >
        {t("report_title")}
      </Link>
    </div>
  );
}

function UptimeTile({
  reading,
}: {
  readonly reading: UptimeReading;
}): ReactNode {
  const { locale, t } = useMessages();
  const shown = displayedUptime(reading);
  return (
    <div
      className="flex flex-col gap-1 border-t pt-3"
      data-slot="uptime"
      data-window={reading.window}
    >
      <span className="text-muted-foreground text-xs">
        {t("monitor_uptime_window", {
          window: windowWords(locale, reading.window),
        })}
      </span>
      {shown ? (
        <Tooltip>
          <TooltipTrigger
            className="self-start font-semibold text-2xl tabular-nums"
            data-slot="uptime-value"
            render={<span />}
          >
            {formatUptime(locale, shown)}
          </TooltipTrigger>
          <TooltipContent side="bottom">
            <UptimeHover reading={reading} />
          </TooltipContent>
        </Tooltip>
      ) : (
        <span
          className="font-semibold text-2xl text-muted-foreground"
          data-slot="uptime-value"
        >
          {t("monitor_no_data")}
        </span>
      )}
    </div>
  );
}

/** The exact downtime in seconds and the observed time. */
export function UptimeHover({
  reading,
}: {
  readonly reading: UptimeReading;
}): ReactNode {
  const { locale, t } = useMessages();
  return (
    <dl className="grid grid-cols-[auto_auto] gap-x-3 gap-y-1 tabular-nums">
      <dt>{t("monitor_downtime")}</dt>
      <dd>{formatUnit(locale, reading.downtimeMs / 1000, "second")}</dd>
      <dt>{t("monitor_observed_time")}</dt>
      <dd>{formatDuration(locale, reading.observedMs)}</dd>
    </dl>
  );
}

function RangeSwitch({
  current,
  onRange,
}: {
  readonly current: ChartRange | undefined;
  readonly onRange: (range: ChartRange) => void;
}): ReactNode {
  const { t } = useMessages();
  return (
    <fieldset
      aria-label={t("monitor_chart_range")}
      className="inline-flex gap-0.5 rounded-lg bg-subtle p-0.5"
    >
      {chartRanges.map((range) => (
        <RangeButton
          current={current}
          key={range}
          onRange={onRange}
          range={range}
        />
      ))}
    </fieldset>
  );
}

function RangeButton({
  current,
  onRange,
  range,
}: {
  readonly current: ChartRange | undefined;
  readonly onRange: (range: ChartRange) => void;
  readonly range: ChartRange;
}): ReactNode {
  const { locale } = useMessages();
  const choose = useCallback(() => onRange(range), [onRange, range]);
  return (
    <Button
      aria-pressed={range === current}
      className="aria-pressed:bg-segment aria-pressed:shadow-sm"
      data-range={range}
      onClick={choose}
      size="sm"
      type="button"
      variant="ghost"
    >
      {windowWords(locale, range)}
    </Button>
  );
}

/** The newest checks or, zoomed, the span's checks, a page at a time, older pages loaded with "show more". */
function RecentChecks({
  clock,
  detail,
  openRecord,
  readSpanChecks,
  span,
}: {
  readonly clock: TimeOptions;
  readonly detail: MonitorDetail;
  readonly openRecord: (startedAt: number) => Promise<CheckRecordResult>;
  readonly readSpanChecks:
    | ((span: ChartSpan) => Promise<SpanChecksResult>)
    | undefined;
  /** The span zoomed into, whose checks read their clock time; none lists the newest in relative time. */
  readonly span: ChartSpan | undefined;
}): ReactNode {
  const { locale, t } = useMessages();
  const { spanChecks } = detail;
  // Every check shown once "show more" ran, so a refresh that brings newer checks leaves no gap.
  const [loaded, setLoaded] = useState<SpanChecksPage | undefined>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState<"corrupt" | "unavailable" | undefined>(
    undefined
  );
  const zoomed = span !== undefined;
  let checks = detail.recent;
  let more = false;
  if (spanChecks.kept) {
    checks = spanChecksShown(spanChecks.checks, loaded?.checks ?? []);
    more = loaded?.more ?? spanChecks.more;
  }
  const from = spanChecks.kept ? spanChecks.from : undefined;
  const oldest = checks.at(-1)?.startedAt;
  const showMore = useCallback(async () => {
    if (!readSpanChecks || from === undefined || oldest === undefined) {
      return;
    }
    setLoading(true);
    setFailed(undefined);
    const page = await readSpanChecks({ from, to: oldest }).catch(
      () => ({ ok: false, reason: "unavailable" }) as const
    );
    setLoading(false);
    if (page.ok) {
      setLoaded({ checks: [...checks, ...page.checks], more: page.more });
    } else {
      setFailed(page.reason);
    }
  }, [checks, from, oldest, readSpanChecks]);
  const empty = emptyLine(detail, checks.length, zoomed, t);
  return (
    <Card data-slot="recent-checks">
      <CardHeader>
        <CardTitle>
          {zoomed ? t("monitor_span_checks") : t("monitor_recent_checks")}
        </CardTitle>
        {zoomed ? (
          <CardDescription className="tabular-nums">
            {formatTimeSpan(locale, span.from, span.to, clock)}
          </CardDescription>
        ) : null}
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {empty ?? (
          <Table stacked>
            <TableHeader>
              <TableRow>
                <TableHead>{t("monitor_check_time")}</TableHead>
                <TableHead>{t("monitor_check_result")}</TableHead>
                <TableHead>{t("monitor_check_reason")}</TableHead>
                {/* An external alert monitor's check reaches nothing: no response time, and never a second attempt. */}
                {checkTypeOf(detail.monitor) === "webhook" ? null : (
                  <>
                    <TableHead>
                      {t(timeLabel(checkTypeOf(detail.monitor)))}
                    </TableHead>
                    <TableHead>{t("monitor_check_attempts")}</TableHead>
                  </>
                )}
                <TableHead />
              </TableRow>
            </TableHeader>
            <TableBody>
              {checks.map((check) => (
                <CheckRow
                  captureMode={
                    detail.monitor.config.type === "http"
                      ? detail.monitor.config.captureMode
                      : "off"
                  }
                  check={check}
                  checkType={checkTypeOf(detail.monitor)}
                  clock={clock}
                  key={check.startedAt}
                  now={detail.now}
                  openRecord={openRecord}
                  span={span}
                />
              ))}
            </TableBody>
          </Table>
        )}
        {failed ? (
          <DetailRefused
            refusal={
              failed === "corrupt"
                ? { id: detail.monitor.id, reason: "corrupt" }
                : { reason: "unavailable" }
            }
          />
        ) : null}
        {more && readSpanChecks ? (
          <Button
            className="self-center"
            data-slot="span-checks-more"
            disabled={loading}
            onClick={showMore}
            type="button"
            variant="outline"
          >
            {t("monitor_span_checks_more")}
          </Button>
        ) : null}
        {!(zoomed || more) &&
        checks.length > 0 &&
        summariesBefore(detail, from) ? (
          <p
            className="text-center text-muted-foreground text-sm"
            data-slot="recent-checks-end"
          >
            {t("monitor_recent_checks_end")}
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}

/** What the checks card says in place of its list, if anything: an old span's checks are gone unless it never had any, and a span or a monitor may have none yet. */
function emptyLine(
  detail: MonitorDetail,
  shown: number,
  zoomed: boolean,
  t: ReturnType<typeof useMessages>["t"]
): ReactNode {
  const none = (
    <p className="text-muted-foreground text-sm" data-slot="span-checks-none">
      {t("monitor_chart_empty")}
    </p>
  );
  if (!detail.spanChecks.kept) {
    // An old span with no summaries either had no checks to keep.
    const summarised =
      detail.chart?.buckets.some((bucket) => bucket.checks > 0) ?? false;
    return summarised ? (
      <p className="text-muted-foreground text-sm" data-slot="span-checks-gone">
        {t("monitor_span_checks_gone")}
      </p>
    ) : (
      none
    );
  }
  if (shown > 0) {
    return null;
  }
  return zoomed ? (
    none
  ) : (
    <p className="text-muted-foreground text-sm">{t("monitor_no_checks")}</p>
  );
}

const dayMs = 86_400_000;

/** Whether the day bar holds a whole day with data before `from`, the raw checks' window's start: what is older than the list lives on as summaries. */
function summariesBefore(
  detail: MonitorDetail,
  from: number | undefined
): boolean {
  return (
    from !== undefined &&
    detail.days.some(
      (day) => day.observedMs > 0 && Date.parse(day.date) + dayMs <= from
    )
  );
}

type RecordState =
  | { readonly kind: "closed" }
  | { readonly kind: "loading" }
  | { readonly kind: "open"; readonly result: CheckRecordResult };

function CheckRow({
  captureMode,
  check,
  checkType,
  clock,
  now,
  openRecord,
  span,
}: {
  readonly captureMode: CaptureMode;
  readonly checkType: CheckType | undefined;
  readonly check: Check;
  readonly clock: TimeOptions;
  readonly now: number;
  readonly openRecord: (startedAt: number) => Promise<CheckRecordResult>;
  /** The span zoomed into, whose checks read their clock time. */
  readonly span: ChartSpan | undefined;
}): ReactNode {
  const { locale, t } = useMessages();
  const [record, setRecord] = useState<RecordState>({ kind: "closed" });
  const toggle = useCallback(() => {
    if (record.kind === "open") {
      setRecord({ kind: "closed" });
      return;
    }
    setRecord({ kind: "loading" });
    openRecord(check.startedAt)
      .then((result) => setRecord({ kind: "open", result }))
      .catch(() =>
        setRecord({
          kind: "open",
          result: { ok: false, reason: "unavailable" },
        })
      );
  }, [check.startedAt, openRecord, record.kind]);
  const reason = reasonName(check.reason) ?? "unknown";
  // A down check kept its failure detail; under "always" every check kept its response.
  const opens = check.result === "down" || captureMode === "always";
  return (
    <>
      <TableRow data-check={check.startedAt} data-result={check.result}>
        <TableCell className="whitespace-nowrap tabular-nums">
          <time
            dateTime={new Date(check.startedAt).toISOString()}
            title={formatDateTimeWithZone(locale, check.startedAt, clock)}
          >
            {span
              ? formatSpanTime(locale, check.startedAt, span, clock)
              : formatWhen(locale, check.startedAt, { ...clock, now })}
          </time>
        </TableCell>
        <TableCell>
          <Badge variant={check.result}>{t(resultWords[check.result])}</Badge>
        </TableCell>
        <TableCell>
          {t(reasonMessageId(reason, checkType))}
          {check.statusCode === undefined ? null : (
            <Token className="ms-2">{String(check.statusCode)}</Token>
          )}
        </TableCell>
        {checkType === "webhook" ? null : (
          <>
            <TableCell className="whitespace-nowrap tabular-nums">
              {check.responseMs === undefined
                ? null
                : (checkType === "heartbeat"
                    ? formatRunTime
                    : formatResponseTime)(locale, check.responseMs)}
            </TableCell>
            {/* A stacked row has no header, so a phone names the count. */}
            <TableCell className="tabular-nums">
              <span className="max-sm:hidden">
                {formatNumber(locale, check.attempts)}
              </span>
              <span className="sm:hidden">
                {t("monitor_check_attempts_count", { count: check.attempts })}
              </span>
            </TableCell>
          </>
        )}
        {/* On a phone the stacked row wraps: at no width the button would hang past a long reason. */}
        <TableCell className="w-0 max-sm:w-auto">
          {opens ? (
            <Button
              aria-expanded={record.kind === "open"}
              data-slot="check-details"
              disabled={record.kind === "loading"}
              onClick={toggle}
              size="sm"
              type="button"
              variant="ghost"
            >
              {record.kind === "open"
                ? t("monitor_check_close")
                : t("monitor_check_open")}
            </Button>
          ) : null}
        </TableCell>
      </TableRow>
      {record.kind === "open" ? (
        <TableRow data-slot="check-record">
          <TableCell className="whitespace-normal" colSpan={6}>
            <CheckRecordView result={record.result} />
          </TableCell>
        </TableRow>
      ) : null}
    </>
  );
}

function CheckRecordView({
  result,
}: {
  readonly result: CheckRecordResult;
}): ReactNode {
  const { t } = useMessages();
  if (!result.ok) {
    return (
      <p className="text-destructive text-sm">
        {result.reason === "corrupt"
          ? t("monitor_check_corrupt")
          : t("monitor_detail_unavailable")}
      </p>
    );
  }
  const { capture, failure } = result.record;
  if (!(capture || failure)) {
    return (
      <p className="text-muted-foreground text-sm">
        {t("monitor_check_nothing_kept")}
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-3 py-2">
      <FailureDetail failure={failure} />
      {capture ? <CapturedResponse response={capture} /> : null}
    </div>
  );
}

function OutageList({
  clock,
  detail,
}: {
  readonly clock: TimeOptions;
  readonly detail: MonitorDetail;
}): ReactNode {
  const { locale, t } = useMessages();
  return (
    <Card data-slot="outages">
      <CardHeader>
        <CardTitle>{t("monitor_outages_title")}</CardTitle>
        <CardDescription data-slot="outages-count">
          {t("monitor_outages_count", { count: detail.outagesTotal })}
          {detail.outagesTotal > detail.outages.length
            ? ` ${t("monitor_outages_newest", { shown: formatNumber(locale, detail.outages.length) })}`
            : null}
        </CardDescription>
      </CardHeader>
      {detail.outages.length === 0 ? null : (
        <CardContent>
          <Table stacked>
            <TableHeader>
              <TableRow>
                <TableHead>{t("monitor_outage_detected")}</TableHead>
                <TableHead>{t("monitor_outage_duration")}</TableHead>
                <TableHead>{t("monitor_check_reason")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {detail.outages.map((outage) => (
                <OutageRow
                  checkType={checkTypeOf(detail.monitor)}
                  clock={clock}
                  key={outage.startedAt}
                  now={detail.now}
                  outage={outage}
                />
              ))}
            </TableBody>
          </Table>
        </CardContent>
      )}
    </Card>
  );
}

/** "Detected at" and the span as the resolution: an outage starts at the first failed check and ends at the first good one. */
function OutageRow({
  checkType,
  clock,
  now,
  outage,
}: {
  readonly checkType: CheckType | undefined;
  readonly clock: TimeOptions;
  readonly now: number;
  readonly outage: Outage;
}): ReactNode {
  const { locale, t } = useMessages();
  return (
    <TableRow
      data-ongoing={outage.endedAt === undefined}
      data-outage={outage.startedAt}
    >
      <TableCell className="whitespace-nowrap">
        {formatDateTimeWithZone(locale, outage.startedAt, clock)}
      </TableCell>
      <TableCell className="whitespace-nowrap tabular-nums">
        {outage.endedAt === undefined ? (
          <Badge variant="down">
            {t("monitor_outage_ongoing", {
              duration: formatDuration(locale, now - outage.startedAt),
            })}
          </Badge>
        ) : (
          <span title={formatDateTimeWithZone(locale, outage.endedAt, clock)}>
            {formatDuration(locale, outage.endedAt - outage.startedAt)}
          </span>
        )}
        <Acknowledged
          className="mt-1 block text-xs"
          clock={clock}
          data-slot="outage-acknowledged"
          now={now}
          outage={outage}
        />
      </TableCell>
      <TableCell>
        {t(reasonMessageId(reasonName(outage.reason) ?? "unknown", checkType))}
      </TableCell>
    </TableRow>
  );
}

/** When the operator acknowledged the outage; nothing until then. */
function Acknowledged({
  className,
  clock,
  now,
  outage,
  ...props
}: Omit<ComponentProps<"time">, "children" | "dateTime" | "title"> & {
  readonly clock: TimeOptions;
  readonly now: number;
  readonly outage: Outage;
}): ReactNode {
  const { locale, t } = useMessages();
  const { acknowledgedAt } = outage;
  if (acknowledgedAt === undefined) {
    return null;
  }
  return (
    <time
      {...props}
      className={cn("text-muted-foreground", className)}
      dateTime={new Date(acknowledgedAt).toISOString()}
      title={formatDateTimeWithZone(locale, acknowledgedAt, clock)}
    >
      {t("monitor_outage_acknowledged", {
        when: formatWhen(locale, acknowledgedAt, { ...clock, now }),
      })}
    </time>
  );
}

function CertificateCard({
  clock,
  monitor,
  now,
  record,
}: {
  readonly clock: TimeOptions;
  readonly monitor: StoredMonitor;
  readonly now: number;
  readonly record: CertificateRecord;
}): ReactNode {
  const { locale, t } = useMessages();
  const days =
    (isReadable(monitor) ? expiryDaysOf(monitor.config) : undefined) ??
    tlsExpiryDefaultDays;
  const warningOf = (life: CertificateLife, share?: number): ReactNode => {
    if (life.validTo <= now) {
      return <Badge variant="down">{t("monitor_certificate_expired")}</Badge>;
    }
    return certificateExpiresWithin(life, days, now, share) ? (
      <Badge variant="degraded">{t("monitor_certificate_expiring")}</Badge>
    ) : null;
  };
  const { intermediate } = record;
  return (
    <Card data-slot="certificate">
      <CardHeader className="flex flex-row flex-wrap items-center gap-3">
        <CardTitle>{t("monitor_certificate_title")}</CardTitle>
        {warningOf(record)}
      </CardHeader>
      <CardContent>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-2 text-sm">
          <Pair label={t("monitor_certificate_subject")}>
            <Token>{record.subject}</Token>
          </Pair>
          <Pair label={t("monitor_certificate_issuer")}>
            <Token>{record.issuer}</Token>
          </Pair>
          <Pair label={t("monitor_certificate_valid_from")}>
            {formatDateTimeWithZone(locale, record.validFrom, clock)}
          </Pair>
          <Pair label={t("monitor_certificate_valid_to")}>
            {formatDateTimeWithZone(locale, record.validTo, clock)}
          </Pair>
          <Pair label={t("monitor_certificate_names")}>
            <span className="flex flex-wrap gap-1">
              {record.names.map((name) => (
                <Token key={name}>{name}</Token>
              ))}
            </span>
          </Pair>
          {/* The one that expires first, which some clients need to trust the server's own. */}
          {intermediate ? (
            <Pair label={t("monitor_certificate_intermediate")}>
              <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                <Token>{intermediate.subject}</Token>
                <span>
                  {t("monitor_certificate_valid_to")}{" "}
                  {formatDateTimeWithZone(locale, intermediate.validTo, clock)}
                </span>
                {warningOf(intermediate, intermediateShare)}
              </span>
            </Pair>
          ) : null}
          <Pair label={t("monitor_certificate_fingerprint")}>
            <Token className="break-all">{record.fingerprint}</Token>
          </Pair>
          <Pair label={t("monitor_certificate_last_seen")}>
            {formatWhen(locale, record.lastSeenAt, { ...clock, now })}
          </Pair>
        </dl>
      </CardContent>
    </Card>
  );
}

/** The domain registration: the registered domain, when it expires or that the date is unknown, and when it was last read; marked once it is expiring. */
function RegistrationCard({
  clock,
  now,
  record,
}: {
  readonly clock: TimeOptions;
  readonly now: number;
  readonly record: DomainRegistration;
}): ReactNode {
  const { locale, t } = useMessages();
  const { domain, expiresAt } = record;
  let warning: ReactNode = null;
  if (expiresAt !== undefined && expiresAt <= now) {
    warning = (
      <Badge data-warning="expired" variant="down">
        {t("monitor_registration_expired")}
      </Badge>
    );
  } else if (expiresAt !== undefined && registrationExpiring(expiresAt, now)) {
    warning = (
      <Badge data-warning="expiring" variant="degraded">
        {t("monitor_registration_expiring")}
      </Badge>
    );
  }
  return (
    <Card data-slot="registration">
      <CardHeader className="flex flex-row flex-wrap items-center gap-3">
        <CardTitle>{t("monitor_registration_title")}</CardTitle>
        {warning}
      </CardHeader>
      <CardContent>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-2 text-sm">
          {domain === undefined ? null : (
            <Pair label={t("monitor_registration_domain")}>
              <Token>{domain}</Token>
            </Pair>
          )}
          <Pair label={t("monitor_registration_expires")}>
            {expiresAt === undefined ? (
              <span className="flex flex-col gap-0.5">
                <span data-slot="registration-unknown">
                  {t("monitor_registration_unknown")}
                </span>
                <span className="text-muted-foreground">
                  {t("monitor_registration_unknown_hint")}
                </span>
              </span>
            ) : (
              formatDateTimeWithZone(locale, expiresAt, clock)
            )}
          </Pair>
          <Pair label={t("monitor_registration_last_read")}>
            {formatWhen(locale, record.readAt, { ...clock, now })}
          </Pair>
        </dl>
      </CardContent>
    </Card>
  );
}

/** The alert a refused read, or a refused action, shows. */
export function DetailRefused({
  refusal,
}: {
  readonly refusal:
    | { readonly reason: "unavailable" }
    | { readonly reason: "action"; readonly words: MessageId }
    | { readonly reason: "corrupt"; readonly id: string };
}): ReactNode {
  const { t } = useMessages();
  let text: ReactNode;
  switch (refusal.reason) {
    case "corrupt":
      text = (
        <>
          {t("monitor_detail_corrupt")} <Token>{refusal.id}</Token>
        </>
      );
      break;
    case "action":
      text = t(refusal.words);
      break;
    default:
      text = t("monitor_detail_unavailable");
  }
  return (
    <Alert data-slot="detail-refused" variant="destructive">
      <AlertDescription>{text}</AlertDescription>
    </Alert>
  );
}

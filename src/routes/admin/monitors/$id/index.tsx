import {
  createFileRoute,
  Link,
  notFound,
  useRouter,
} from "@tanstack/react-router";
import { useServerFn } from "@tanstack/react-start";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { actionWords } from "@/admin/monitors/action-words.ts";
import { DetailRefused, MonitorDetailView } from "@/admin/monitors/detail.tsx";
import { PauseMenu } from "@/admin/monitors/pause-menu.tsx";
import { MonitorDetailSkeleton } from "@/admin/monitors/skeleton.tsx";
import { Page } from "@/admin/shell/page.tsx";
import { useAllows } from "@/admin/shell/role.tsx";
import {
  acknowledgeOutageFn,
  checkNowFn,
  closeAlertsFn,
  pauseMonitorsFn,
  readCheckRecordFn,
  readMonitorDetailFn,
  readOperatorClockFn,
  readSpanChecksFn,
  resumeMonitorsFn,
} from "@/routes/-monitors.ts";
import { askedCheckLanded, longestCheckMs } from "@/shared/domain/checks.ts";
import type { MessageId } from "@/shared/i18n/messages.ts";
import { useMessages } from "@/shared/i18n/react.tsx";
import {
  type ChartRange,
  type ChartSpan,
  monitorDetailSearchSchema,
} from "@/shared/schemas/detail.ts";
import {
  isCalled,
  type MonitorBulkResult,
  probesOnly,
  type StoredMonitor,
} from "@/shared/schemas/monitor.ts";
import { Button, buttonVariants } from "@/shared/ui/button.tsx";
import {
  ChevronDownIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  RefreshIcon,
} from "@/shared/ui/icons.tsx";
import { createAhead, useLiveRefresh } from "@/shared/ui/use-live-refresh.ts";

// The monitor detail: the list's name links here, and a
// save of the form returns here. The chart's range is the search parameter
// `range`; an unknown id is the not-found page. The page reads itself again
// every half minute while visible, and every second while "check now" waits
// for its check, up to the longest a check with its retries can take.
export const Route = createFileRoute("/admin/monitors/$id/")({
  validateSearch: (search) => monitorDetailSearchSchema.parse(search),
  // TanStack infers each option from the ones before it: search, then deps, then the loader.
  loaderDeps: ({ search }) => ({
    from: search.from,
    range: search.range,
    to: search.to,
  }),
  loader: ({ abortController: { signal }, deps, params }) =>
    ahead.take() ?? readDetail(params.id, deps, signal),
  component: MonitorDetailPage,
  pendingComponent: MonitorDetailSkeleton,
});

const ahead = createAhead<Awaited<ReturnType<typeof readDetail>>>();

async function readDetail(
  id: string,
  {
    from,
    range,
    to,
  }: {
    readonly from: number | undefined;
    readonly range: ChartRange | undefined;
    readonly to: number | undefined;
  },
  signal: AbortSignal
) {
  const span =
    from === undefined || to === undefined ? undefined : { from, to };
  const [result, clock] = await Promise.all([
    readMonitorDetailFn({ data: { id, range: range ?? "24h", span }, signal }),
    readOperatorClockFn({ signal }),
  ]);
  if (!result.ok && result.reason === "not_found") {
    throw notFound();
  }
  return { clock, result };
}

// A phone shows the secondary actions as icons, so they fit one row; the label stays for screen readers.
const iconOnPhone = "max-sm:size-control max-sm:px-0";

/** How often the page reads itself again while it is visible. */
const refreshMs = 30_000;
/** How often the page looks for the check "check now" asked for. */
const waitStepMs = 1000;
/** How long the wait for "check now" outlasts the longest check, for the tick and the write. */
const waitMarginMs = 5000;

/** What an action answered; nothing when the server was out of reach, which the page says as it says a refusal. */
function answered<Answer>(call: Promise<Answer>): Promise<Answer | undefined> {
  return call.catch(() => undefined);
}

function MonitorDetailPage(): ReactNode {
  const { clock, result } = Route.useLoaderData();
  const { id } = Route.useParams();
  const search = Route.useSearch();
  const { t } = useMessages();
  const router = useRouter();
  const navigate = Route.useNavigate();
  const recordFn = useServerFn(readCheckRecordFn);
  const spanChecksFn = useServerFn(readSpanChecksFn);
  const checkNow = useServerFn(checkNowFn);
  const pause = useServerFn(pauseMonitorsFn);
  const resume = useServerFn(resumeMonitorsFn);
  const acknowledgeFn = useServerFn(acknowledgeOutageFn);
  const closeAlerts = useServerFn(closeAlertsFn);
  const allowed = useAllows();
  /** When the asked check starts, by the server's answer, and when the wait ends; `closes` when "Close open alerts" asked for it. */
  const [waiting, setWaiting] = useState<
    | {
        readonly closes?: true;
        readonly from: number;
        readonly until: number;
      }
    | undefined
  >();
  const [refused, setRefused] = useState<MessageId | undefined>();
  /** "Close open alerts" is being answered; its asked check is then waited for as "check now" waits. */
  const [closing, setClosing] = useState(false);
  const detail = result.ok ? result.detail : undefined;
  const latestAt = detail?.recent[0]?.startedAt;

  const source = useMemo(
    () => ({
      ahead,
      read: async (signal: AbortSignal) => {
        const data = await readDetail(
          id,
          { from: search.from, range: search.range, to: search.to },
          signal
        );
        if (!data.result.ok && data.result.reason === "unavailable") {
          throw new Error("the monitor could not be read");
        }
        return data;
      },
    }),
    [id, search.from, search.range, search.to]
  );
  useLiveRefresh({ periodMs: waiting ? waitStepMs : refreshMs, source });

  // The wait ends with the asked check, or at its deadline, whichever comes first.
  useEffect(() => {
    if (!waiting) {
      return;
    }
    if (askedCheckLanded(latestAt, waiting.from)) {
      setWaiting(undefined);
      return;
    }
    const timer = setTimeout(
      () => setWaiting(undefined),
      Math.max(0, waiting.until - Date.now())
    );
    return () => clearTimeout(timer);
  }, [latestAt, waiting]);

  // The held button dropped the focus: it returns to the button, or once the box has left to the page's parent link, as when a subscriber's row leaves.
  const wasClosing = useRef<boolean>(false);
  const closes = closing || waiting?.closes === true;
  useEffect(() => {
    if (
      wasClosing.current &&
      !closes &&
      document.activeElement === document.body
    ) {
      const at = (slot: string) =>
        document.querySelector<HTMLElement>(`[data-slot=${slot}]`);
      (at("close-alerts") ?? at("page-parent"))?.focus();
    }
    wasClosing.current = closes;
  }, [closes]);

  const onRange = useCallback(
    (range: ChartRange) => {
      navigate({ replace: true, search: { range } }).catch(() => undefined);
    },
    [navigate]
  );
  // A zoom is a step the back button undoes, so it pushes; zooming out keeps the range.
  const onZoom = useCallback(
    (span: ChartSpan) => {
      navigate({
        search: (previous) => ({ ...previous, from: span.from, to: span.to }),
      }).catch(() => undefined);
    },
    [navigate]
  );
  const onZoomOut = useCallback(() => {
    navigate({ search: (previous) => ({ range: previous.range }) }).catch(
      () => undefined
    );
  }, [navigate]);
  const openRecord = useCallback(
    async (startedAt: number) =>
      (await recordFn({ data: { id, startedAt } })) ??
      ({ ok: false, reason: "unavailable" } as const),
    [id, recordFn]
  );
  const readSpanChecks = useCallback(
    async (span: ChartSpan) =>
      (await spanChecksFn({ data: { id, span } })) ??
      ({ ok: false, reason: "unavailable" } as const),
    [id, spanChecksFn]
  );
  const askCheck = useCallback(async () => {
    if (!detail) {
      return;
    }
    setRefused(undefined);
    const answer = await answered(checkNow({ data: { id } }));
    if (answer?.ok) {
      setWaiting({
        from: answer.from,
        until: Date.now() + longestCheckMs(detail.monitor) + waitMarginMs,
      });
    } else {
      setRefused(actionWords(answer?.reason));
    }
  }, [checkNow, detail, id]);
  const settle = useCallback(
    async (answer: MonitorBulkResult | undefined) => {
      setRefused(answer?.ok ? undefined : actionWords(answer?.reason));
      if (answer?.ok) {
        await router.invalidate();
      }
    },
    [router]
  );
  const onPause = useCallback(
    async (durationMs: number | undefined) =>
      settle(
        await answered(
          pause({
            data: { ids: [id], input: durationMs ? { durationMs } : undefined },
          })
        )
      ),
    [id, pause, settle]
  );
  const onResume = useCallback(
    async () => settle(await answered(resume({ data: { ids: [id] } }))),
    [id, resume, settle]
  );
  const onCloseAlerts = useCallback(async () => {
    if (!detail) {
      return;
    }
    setClosing(true);
    // A request that never arrived is a refusal too: the button comes back with the error.
    const answer = await closeAlerts({ data: { id } }).catch(() => undefined);
    // None open means the page was stale, not that the close failed.
    setRefused(
      answer?.ok || answer?.reason === "no_alert"
        ? undefined
        : actionWords(answer?.reason)
    );
    if (answer?.ok && answer.from !== undefined) {
      setWaiting({
        closes: true,
        from: answer.from,
        until: Date.now() + longestCheckMs(detail.monitor) + waitMarginMs,
      });
    }
    await router.invalidate().catch(() => undefined);
    setClosing(false);
  }, [closeAlerts, detail, id, router]);

  // The outages are newest first, so an open one leads.
  const latestOutage = detail?.outages[0];
  const acknowledge = useCallback(async () => {
    if (!latestOutage) {
      return;
    }
    // The outage as the page showed it, so one opened since is never the one acknowledged.
    const answer = await answered(
      acknowledgeFn({ data: { id, startedAt: latestOutage.startedAt } })
    );
    // Any other refusal means the page is stale (acknowledged in another tab, or recovered): what it reads again says so.
    setRefused(
      !answer || (!answer.ok && answer.reason === "unavailable")
        ? actionWords(answer?.reason)
        : undefined
    );
    if (answer) {
      await router.invalidate();
    }
  }, [acknowledgeFn, id, latestOutage, router]);

  if (!(result.ok && detail)) {
    return (
      <Page title={t("monitor_list_title")}>
        <DetailRefused
          refusal={
            result.ok || result.reason !== "corrupt"
              ? { reason: "unavailable" }
              : result
          }
        />
      </Page>
    );
  }
  const { monitor } = detail;
  const action = (
    <DetailActions
      askCheck={askCheck}
      id={id}
      monitor={monitor}
      onPause={onPause}
      onResume={onResume}
      waiting={waiting !== undefined}
    />
  );
  return (
    <Page
      action={action}
      parent={{ label: t("monitor_list_title"), to: "/admin/monitors" }}
      title={monitor.name}
    >
      {refused ? (
        <DetailRefused refusal={{ reason: "action", words: refused }} />
      ) : null}
      <MonitorDetailView
        clock={clock}
        closing={closes}
        detail={detail}
        onAcknowledge={acknowledge}
        onCloseAlerts={allowed("monitors") ? onCloseAlerts : undefined}
        onRange={onRange}
        onZoom={onZoom}
        onZoomOut={onZoomOut}
        openRecord={openRecord}
        readSpanChecks={readSpanChecks}
        refused={search.refused}
        zoom={
          search.from === undefined || search.to === undefined
            ? undefined
            : { from: search.from, to: search.to }
        }
      />
    </Page>
  );
}

/** The detail page's actions, each offered to the roles that may take it. */
function DetailActions({
  askCheck,
  id,
  monitor,
  onPause,
  onResume,
  waiting,
}: {
  readonly askCheck: () => void;
  readonly id: string;
  readonly monitor: StoredMonitor;
  readonly onPause: (durationMs: number | undefined) => void;
  readonly onResume: () => void;
  /** A check now asked for is not answered yet. */
  readonly waiting: boolean;
}): ReactNode {
  const { t } = useMessages();
  const allowed = useAllows();
  return (
    <>
      {/* A heartbeat or external alert monitor's checks come from its calls, a paused monitor or one whose settings cannot be read runs none, and probes keep their own schedule: none offers check now. */}
      {monitor.config.type === "unreadable" ||
      isCalled(monitor.config.type) ||
      monitor.paused ||
      probesOnly(monitor) ||
      !allowed("check_now") ? null : (
        <Button
          className={iconOnPhone}
          data-slot="check-now"
          disabled={waiting}
          onClick={askCheck}
          type="button"
          variant="outline"
        >
          <RefreshIcon
            className={waiting ? "motion-safe:animate-spin" : undefined}
          />
          <span className="max-sm:sr-only">
            {waiting ? t("monitor_checking") : t("monitor_check_now")}
          </span>
        </Button>
      )}
      {allowed("monitors") ? (
        <>
          {monitor.paused ? (
            <Button
              className={iconOnPhone}
              data-slot="resume-monitor"
              onClick={onResume}
              type="button"
              variant="outline"
            >
              <PlayIcon />
              <span className="max-sm:sr-only">{t("monitor_resume")}</span>
            </Button>
          ) : (
            <PauseMenu
              button={
                <Button
                  className={iconOnPhone}
                  data-slot="pause-monitor"
                  type="button"
                  variant="outline"
                />
              }
              onPause={onPause}
            >
              <PauseIcon />
              <span className="max-sm:sr-only">{t("monitor_pause")}</span>
              <ChevronDownIcon className="max-sm:hidden" />
            </PauseMenu>
          )}
          <Link
            className={buttonVariants()}
            data-slot="edit-monitor"
            params={{ id }}
            to="/admin/monitors/$id/edit"
          >
            <PencilIcon />
            {t("monitor_edit")}
          </Link>
        </>
      ) : null}
    </>
  );
}

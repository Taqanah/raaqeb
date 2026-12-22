import { describe, expect, test } from "bun:test";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { renderToString } from "react-dom/server";
import { steadyLimit } from "@/shared/domain/uptime.ts";
import type { Locale } from "@/shared/i18n/locale.ts";
import { createMessages } from "@/shared/i18n/messages.ts";
import { MessagesProvider } from "@/shared/i18n/react.tsx";
import type { Check } from "@/shared/schemas/check.ts";
import type { MonitorDetail } from "@/shared/schemas/detail.ts";
import type { Assertion, CaptureMode } from "@/shared/schemas/monitor.ts";
import { monitorEventKinds } from "@/shared/schemas/monitor.ts";
import { reasons } from "@/shared/schemas/reason.ts";
import { messages as ar } from "../../../locales/ar/messages.ts";
import { messages as en } from "../../../locales/en/messages.ts";
import { MonitorDetailView, UptimeHover } from "./detail.tsx";

const now = 1_700_000_000_000;
const minute = 60_000;

function check(result: Check["result"], startedAt: number): Check {
  return {
    attempts: 1,
    bytes: 10,
    monitorId: "m",
    reason: result === "down" ? reasons.timeout : reasons.ok,
    responseMs: 100,
    result,
    startedAt,
    statusCode: 200,
  };
}

function detail(captureMode: CaptureMode): MonitorDetail {
  return {
    certificate: undefined,
    registration: undefined,
    chart: undefined,
    covered: false,
    tellsNoOne: false,
    days: [],
    failure: undefined,
    heartbeat: undefined,
    openAlerts: 0,
    monitor: {
      config: {
        assertions: [{ codes: ["2xx"], kind: "status" }],
        captureMode,
        followRedirects: true,
        ignoreTlsErrors: false,
        method: "GET",
        type: "http",
        url: "https://example.test/",
      },
      createdAt: now - 60 * minute,
      id: "m",
      intervalMs: minute,
      name: "Site",
      paused: false,
      retries: 0,
      channels: [],
      events: [...monitorEventKinds],
      tags: [],
      target: "https://example.test/",
      timeoutMs: 10_000,
      updatedAt: now - 60 * minute,
    },
    now,
    outages: [
      {
        endedAt: undefined,
        monitorId: "m",
        reason: reasons.timeout,
        startedAt: now - 3 * minute,
      },
    ],
    outagesTotal: 1,
    recent: [check("down", now - minute), check("up", now - 2 * minute)],
    spanChecks: {
      checks: [check("down", now - minute), check("up", now - 2 * minute)],
      from: now - 30 * 1440 * minute,
      kept: true,
      more: false,
    },
    state: "down",
    telling: undefined,
    uptime: [],
  };
}

function render(locale: Locale, node: React.ReactNode): string {
  const router = createRouter({
    history: createMemoryHistory(),
    routeTree: createRootRoute(),
  });
  return renderToString(
    <RouterContextProvider router={router}>
      <MessagesProvider
        i18n={createMessages(locale, locale === "ar" ? ar : en)}
      >
        {node}
      </MessagesProvider>
    </RouterContextProvider>
  );
}

const clock = {
  calendar: "gregorian",
  clock: "24h",
  timeZone: "UTC",
} as const;
const noRange = () => undefined;
const nothing = () => Promise.resolve();
const noRecord = () =>
  Promise.resolve({ ok: false, reason: "unavailable" } as const);

function page(locale: Locale, captureMode: CaptureMode): string {
  return render(
    locale,
    <MonitorDetailView
      clock={clock}
      detail={detail(captureMode)}
      onAcknowledge={nothing}
      onRange={noRange}
      openRecord={noRecord}
    />
  );
}

const detailsButton = /data-slot="check-details"/g;
const chosenDay = /aria-pressed="true"[^>]*data-range="24h"/;

describe("a history download that could not start", () => {
  const refusedAs = (refused: "busy" | undefined) =>
    render(
      "en",
      <MonitorDetailView
        clock={clock}
        detail={{
          ...detail("off"),
          chart: {
            bucketMs: minute,
            buckets: [],
            from: now - 1440 * minute,
            gapLimits: steadyLimit(5 * minute),
            range: "24h",
            to: now,
          },
        }}
        onAcknowledge={nothing}
        onRange={noRange}
        openRecord={noRecord}
        refused={refused}
      />
    );
  test("a page the refusal came back to: it says so, and otherwise nothing", () => {
    expect(refusedAs("busy")).toContain('data-slot="history-refused"');
    expect(refusedAs(undefined)).not.toContain("history-refused");
  });
});

describe("the recent checks open to what a check kept", () => {
  test("with capture always, an up check opens too, since it kept its response", () => {
    expect(page("en", "always").match(detailsButton)).toHaveLength(2);
  });

  test("otherwise only a down check opens", () => {
    expect(page("en", "on_failure").match(detailsButton)).toHaveLength(1);
    expect(page("en", "off").match(detailsButton)).toHaveLength(1);
  });
});

describe("the detail's state", () => {
  test("a monitor checked from probes alone: its page says so, and no other's does", () => {
    const from = (locations: string[] | undefined) => {
      const read = detail("off");
      return render(
        "en",
        <MonitorDetailView
          clock={clock}
          detail={{ ...read, monitor: { ...read.monitor, locations } }}
          onAcknowledge={nothing}
          onRange={noRange}
          openRecord={noRecord}
        />
      );
    };
    expect(from(["p1"])).toContain('data-slot="from-probes"');
    expect(from(["main", "p1"])).not.toContain('data-slot="from-probes"');
    expect(from(undefined)).not.toContain('data-slot="from-probes"');
  });

  test("a monitor checked from probes alone that cannot be read: its page promises no result", () => {
    const read = detail("off");
    const html = render(
      "en",
      <MonitorDetailView
        clock={clock}
        detail={{
          ...read,
          monitor: {
            ...read.monitor,
            config: {
              issue: { code: "wrong_type", path: ["config", "port"] },
              type: "unreadable",
            },
            locations: ["p1"],
          },
        }}
        onAcknowledge={nothing}
        onRange={noRange}
        openRecord={noRecord}
      />
    );
    expect(html).toContain("Cannot be read");
    expect(html).not.toContain('data-slot="from-probes"');
  });

  test("a monitor that cannot be read, its outage still open: its notice stands in place of what is wrong", () => {
    const read = detail("off");
    const config = {
      issue: { code: "wrong_type", path: ["config", "port"] },
      type: "unreadable",
    } as const;
    const withOutage = (monitor: MonitorDetail["monitor"]) =>
      render(
        "en",
        <MonitorDetailView
          clock={clock}
          // Its outage is open.
          detail={{ ...read, monitor }}
          onAcknowledge={nothing}
          onRange={noRange}
          openRecord={noRecord}
        />
      );
    expect(withOutage(read.monitor)).toContain('data-slot="problem"');
    const html = withOutage({ ...read.monitor, config });
    expect(html).toContain('data-slot="unreadable-notice"');
    expect(html).not.toContain('data-slot="problem"');
  });

  test("an external alert monitor that cannot be read, its alerts open: its notice, and no way to close them", () => {
    const read = detail("off");
    const html = render(
      "en",
      <MonitorDetailView
        clock={clock}
        detail={{
          ...read,
          monitor: {
            ...read.monitor,
            config: {
              checkType: "webhook",
              issue: { code: "wrong_type", path: ["config", "statePath"] },
              type: "unreadable",
            },
          },
          openAlerts: 2,
        }}
        onAcknowledge={nothing}
        onCloseAlerts={noRange}
        onRange={noRange}
        openRecord={noRecord}
      />
    );
    expect(html).toContain('data-slot="unreadable-notice"');
    expect(html).not.toContain('data-slot="open-alerts"');
    expect(html).not.toContain('data-slot="close-alerts"');
  });

  test("a monitor with no check yet waits for its first check in the header too", () => {
    const html = render(
      "en",
      <MonitorDetailView
        clock={clock}
        detail={{ ...detail("off"), recent: [], state: undefined }}
        onAcknowledge={nothing}
        onRange={noRange}
        openRecord={noRecord}
      />
    );
    expect(html).toContain('data-slot="monitor-waiting"');
  });

  test("a heartbeat monitor that heard a heartbeat before its first check waits for its first check, not its first heartbeat", () => {
    const base = detail("off");
    const html = render(
      "en",
      <MonitorDetailView
        clock={clock}
        detail={{
          ...base,
          heartbeat: {
            last: {
              arrivedAt: now - minute,
              failure: undefined,
              sourceIp: undefined,
            },
            recent: [
              {
                arrivedAt: now - minute,
                failure: undefined,
                sourceIp: undefined,
              },
            ],
            url: "https://status.example.test/api/heartbeat/abc",
          },
          monitor: {
            ...base.monitor,
            config: {
              schedule: { expression: "30 2 * * *", kind: "cron" },
              type: "heartbeat",
            },
            target: undefined,
          },
          outages: [],
          outagesTotal: 0,
          recent: [],
          state: undefined,
        }}
        onAcknowledge={nothing}
        onRange={noRange}
        openRecord={noRecord}
      />
    );
    expect(html).toContain("Waiting for first check");
    expect(html).not.toContain("Waiting for first heartbeat");
  });
});

describe("an external alert monitor's page", () => {
  test("shows its URL and its latest call in place of the chart, with no job's command lines", () => {
    const base = detail("off");
    const call = {
      arrivedAt: now - minute,
      failure: { exitCode: undefined, message: "Sign-in mail is failing" },
      sourceIp: "203.0.113.7",
    };
    const html = render(
      "en",
      <MonitorDetailView
        clock={clock}
        detail={{
          ...base,
          chart: undefined,
          heartbeat: {
            last: call,
            recent: [call],
            url: "https://status.example.test/api/webhook/abc",
          },
          monitor: {
            ...base.monitor,
            config: {
              downValues: ["Open"],
              messagePaths: [],
              statePath: "action",
              type: "webhook",
              upValues: ["Closed"],
            },
            target: undefined,
          },
        }}
        onAcknowledge={nothing}
        onRange={noRange}
        openRecord={noRecord}
      />
    );
    expect(html).toContain('data-slot="heartbeat-url"');
    expect(html).toContain("Sign-in mail is failing");
    expect(html).not.toContain('data-copy="heartbeat-command"');
    // Its check reaches nothing: no attempts to count, where any other monitor's checks have them.
    expect(html).not.toContain("Attempts");
    expect(page("en", "off")).toContain("Attempts");
  });
});

describe("sentences come whole from the catalog", () => {
  test("the last check is one message with the time in it", () => {
    expect(page("en", "off")).toContain("Last check: 1 minute ago");
    expect(page("ar", "off")).toContain("آخر فحص: قبل دقيقة واحدة");
  });

  test("an ongoing outage says how long it has lasted in one message", () => {
    expect(page("en", "off")).toContain("Ongoing for 3 min");
  });
});

describe("an acknowledged outage", () => {
  function outages(acknowledgedAt: number | undefined): string {
    const base = detail("off");
    const [open] = base.outages;
    if (!open) {
      throw new Error("no outage");
    }
    return render(
      "en",
      <MonitorDetailView
        clock={clock}
        detail={{ ...base, outages: [{ ...open, acknowledgedAt }] }}
        onAcknowledge={nothing}
        onRange={noRange}
        openRecord={noRecord}
      />
    );
  }

  test("shows when it was acknowledged on its row", () => {
    const html = outages(now - minute);
    expect(html).toContain('data-slot="outage-acknowledged"');
    expect(html).toContain(
      `dateTime="${new Date(now - minute).toISOString()}"`
    );
  });

  test("an outage nobody acknowledged shows none", () => {
    expect(outages(undefined)).not.toContain("outage-acknowledged");
  });
});

const tags = /<[^>]*>/g;
const spaces = /\s+/g;
const anchors = /<a [^>]*>/g;

describe("the problem a monitor's page leads with", () => {
  /** The problem's own markup; empty when the page has none. */
  function problem(changes: Partial<MonitorDetail>): string {
    const html = render(
      "en",
      <MonitorDetailView
        clock={clock}
        detail={{ ...detail("off"), ...changes }}
        onAcknowledge={nothing}
        onRange={noRange}
        openRecord={noRecord}
      />
    );
    const [, after = ""] = html.split("data-problem=");
    return after.split('data-slot="uptime-figures"')[0] ?? "";
  }
  const failure = {
    assertion: undefined,
    error: undefined,
    monitorId: "m",
    startedAt: now - 3 * minute,
  };
  const { monitor } = detail("off");

  test("a monitor that is down: the value its check saw and what it expected, since the outage began", () => {
    const html = problem({
      failure: {
        ...failure,
        params: {
          expected: ["2xx"],
          observed: 503,
          reason: "unexpected_status",
        },
      },
    });
    expect(html).toContain(">503</bdi>");
    expect(html).toContain(">2xx</bdi>");
    expect(html).toContain(
      `dateTime="${new Date(now - 3 * minute).toISOString()}"`
    );
  });

  /** What a failed assertion reads as: the block's text, tags out. */
  function failed(
    assertion: Assertion,
    expected: string,
    observed: string
  ): string {
    return problem({
      failure: {
        ...failure,
        assertion,
        params: { expected, observed, reason: "assertion_failed" },
      },
      outages: [
        {
          endedAt: undefined,
          monitorId: "m",
          reason: reasons.assertion_failed,
          startedAt: now - 3 * minute,
        },
      ],
    })
      .replaceAll("&quot;", '"')
      .replace(tags, " ")
      .replace(spaces, " ");
  }

  test("a forbidden text the body holds: what was expected is that it does not", () => {
    const text = failed(
      { kind: "body_not_contains", text: "disk array degraded" },
      "disk array degraded",
      '{"status":"disk array degraded"}'
    );
    expect(text).toContain(
      "Expected Body does not contain disk array degraded"
    );
    expect(text).toContain('{"status":"disk array degraded"}');
  });

  test("a missing header, and a missing JSON path: the block names each, and that nothing was there", () => {
    const header = failed(
      { kind: "header_equals", name: "X-Cache", value: "HIT" },
      "HIT",
      ""
    );
    expect(header).toContain("Header equals X-Cache: HIT");
    expect(header).toContain("Observed empty");
    const path = failed(
      { kind: "json_exists", path: "$.queue.depth" },
      "$.queue.depth",
      ""
    );
    expect(path).toContain("JSON path exists $.queue.depth");
  });

  test("a credential the check masked in the expected value stays masked in the rule", () => {
    const text = failed(
      { kind: "json_equals", path: "$.token", value: "hunter2" },
      "[REDACTED]",
      "none"
    );
    expect(text).toContain("$.token = [REDACTED]");
    expect(text).not.toContain("hunter2");
  });

  test("a later check that fails for another reason: the block says so beside the reason it opened with", () => {
    const later = {
      ...check("down", now),
      reason: reasons.unexpected_status,
      statusCode: 503,
    };
    const html = problem({ recent: [later, check("down", now - minute)] });
    expect(html).toStartWith('"timeout"');
    expect(html).toContain('data-latest="unexpected_status"');
    expect(html).toContain(">503</bdi>");
    expect(problem({})).not.toContain("data-latest");
  });

  test("a job that reported its own failure: its exit code and its message, as text", () => {
    const html = problem({
      failure: {
        ...failure,
        error: "disk <b>full</b>",
        params: { exitCode: 2, reason: "heartbeat_failed" },
      },
    });
    expect(html).toContain(">exit 2</bdi>");
    expect(html).toContain("disk &lt;b&gt;full&lt;/b&gt;");
  });

  test("an outage whose failure detail was purged still says why and since when", () => {
    const html = problem({ failure: undefined });
    expect(html).toContain("Timed out");
    expect(html).toContain("dateTime=");
  });

  test("a later answer that is slow: its line carries no status, which would read as the time", () => {
    const later = { ...check("down", now), reason: reasons.slow };
    const html = problem({ recent: [later] });
    expect(html).toContain('data-latest="slow"');
    expect(html).not.toContain(">200</bdi>");
  });

  test("a status that changed while the monitor stays down: the later one is said too", () => {
    const [outage] = detail("off").outages;
    const html = problem({
      failure: {
        ...failure,
        params: {
          expected: ["2xx"],
          observed: 503,
          reason: "unexpected_status",
        },
      },
      outages: outage ? [{ ...outage, reason: reasons.unexpected_status }] : [],
      recent: [
        {
          ...check("down", now),
          reason: reasons.unexpected_status,
          statusCode: 404,
        },
      ],
    });
    expect(html).toContain(">503</bdi>");
    expect(html).toContain(">404</bdi>");
  });

  test("a runbook's address in the description opens in a new tab, and any other scheme stays text", () => {
    const html = problem({
      monitor: {
        ...monitor,
        description:
          "See https://wiki.example.com/pay?a=1&b=2. Not javascript:alert(1)",
      },
    });
    const [link = "", ...more] = html.match(anchors) ?? [];
    expect(more).toEqual([]);
    expect(link).toContain('href="https://wiki.example.com/pay?a=1&amp;b=2"');
    expect(link).toContain('rel="noopener noreferrer"');
    expect(link).toContain('target="_blank"');
    expect(html).toContain("javascript:alert(1)");
  });

  test("the monitor's description is on the page while it is down, as text", () => {
    const html = problem({
      monitor: { ...monitor, description: "Runbook: <a href=x>restart</a>" },
    });
    expect(html).toContain("Runbook: &lt;a href=x&gt;restart&lt;/a&gt;");
  });

  test("a viewer reads the problem and is offered neither action", () => {
    const html = problem({});
    expect(html).toContain("Timed out");
    expect(html).not.toContain("acknowledge-outage");
    expect(html).not.toContain("open-incident");
  });

  test("a degraded monitor: its latest response time and limit, since the first slow check of the run", () => {
    const html = problem({
      monitor: { ...monitor, degradedMs: 1000 },
      outages: [],
      recent: [
        { ...check("degraded", now - minute), responseMs: 2140 },
        { ...check("degraded", now - 2 * minute), responseMs: 1500 },
        check("up", now - 3 * minute),
        check("degraded", now - 4 * minute),
      ],
      state: "degraded",
    });
    expect(html).toStartWith('"slow"');
    expect(html).toContain("2,140 ms");
    expect(html).toContain("1,000 ms");
    expect(html).toContain(
      `dateTime="${new Date(now - 2 * minute).toISOString()}"`
    );
  });

  test("a monitor that recovered, and a paused one, lead with no problem", () => {
    const [outage] = detail("off").outages;
    const up = { recent: [check("up", now)], state: "up" } as const;
    expect(problem({})).not.toBe("");
    expect(
      problem({ ...up, outages: outage ? [{ ...outage, endedAt: now }] : [] })
    ).toBe("");
    expect(
      problem({
        monitor: { ...monitor, paused: true },
        outages: [],
        recent: [check("degraded", now)],
        state: "degraded",
      })
    ).toBe("");
  });
});

describe("the uptime hover", () => {
  test("shows the exact downtime in seconds, its fraction kept", () => {
    const html = render(
      "en",
      <UptimeHover
        reading={{ downtimeMs: 61_400, observedMs: 3_600_000, window: "24h" }}
      />
    );
    expect(html).toContain("61.4 sec");
  });
});

describe("the recent checks' response time", () => {
  test("a check under 1 ms reads less than 1 ms, not 0 ms", () => {
    const recent = [{ ...check("up", now - minute), responseMs: 0 }];
    const html = render(
      "en",
      <MonitorDetailView
        clock={clock}
        detail={{
          ...detail("off"),
          recent,
          spanChecks: { checks: recent, from: 0, kept: true, more: false },
        }}
        onAcknowledge={nothing}
        onRange={noRange}
        openRecord={noRecord}
      />
    );
    expect(html).toContain("&lt; 1 ms");
    expect(html).not.toContain(">0 ms<");
  });
});

const hijriCell = /aria-label="[^"]*1445 AH[^"]*"[^>]*data-index="0"/;
const hijriOutage = /1445 AH, 22:10 \(UTC\)/;

describe("the operator's calendar", () => {
  test("names the day bar's days and the outages' times in Hijri", () => {
    const day = {
      date: "2023-11-14",
      downtimeMs: 0,
      incidents: [],
      maintenance: [],
      observedMs: 0,
      outages: [],
      responseMs: null,
      uptime: null,
    };
    const html = render(
      "en",
      <MonitorDetailView
        clock={{ ...clock, calendar: "hijri" }}
        detail={{ ...detail("off"), days: [day] }}
        onAcknowledge={nothing}
        onRange={noRange}
        openRecord={noRecord}
      />
    );
    expect(html).toMatch(hijriCell);
    expect(html).toMatch(hijriOutage);
  });
});

describe("the checks of a zoomed span", () => {
  const span = { from: now - 60 * minute, to: now - 30 * minute };
  const inSpan = [
    check("up", now - 31 * minute),
    check("down", now - 32 * minute),
  ];
  const noPage = () =>
    Promise.resolve({ ok: false, reason: "unavailable" } as const);

  /** A bucket of the span's chart that holds checks, from the raw checks or their summaries. */
  const summarised = {
    at: span.from,
    averageMs: 80,
    checks: 4,
    degraded: 0,
    down: 0,
    maxMs: 90,
    minMs: 70,
  };

  function zoomed(
    spanChecks: MonitorDetail["spanChecks"],
    buckets: readonly (typeof summarised)[] = []
  ): string {
    return render(
      "en",
      <MonitorDetailView
        clock={clock}
        detail={{
          ...detail("off"),
          // The read zoomed the chart too, as it does for a span it lists.
          chart: {
            bucketMs: minute,
            buckets,
            from: span.from,
            gapLimits: steadyLimit(5 * minute),
            range: "24h",
            to: span.to,
          },
          spanChecks,
        }}
        onAcknowledge={nothing}
        onRange={noRange}
        openRecord={noRecord}
        readSpanChecks={noPage}
        zoom={span}
      />
    );
  }
  const rows = (html: string) =>
    [...html.matchAll(/data-check="(\d+)"/g)].map(([, at]) => Number(at));
  const showMore = 'data-slot="span-checks-more"';

  test("the list holds the span's checks instead of the newest, and offers more while older ones remain", () => {
    const html = zoomed({
      checks: inSpan,
      from: span.from,
      kept: true,
      more: true,
    });
    expect(rows(html)).toEqual(inSpan.map((each) => each.startedAt));
    expect(html).toContain(showMore);
  });

  test("each check of a span inside one day reads its clock time to the second, never a relative time", () => {
    const html = zoomed({
      checks: inSpan,
      from: span.from,
      kept: true,
      more: false,
    });
    // 31 minutes before now is 21:42:20 UTC on the operator's 24-hour clock.
    expect(html).toContain(">21:42:20<");
    expect(html).not.toContain("minutes ago");
  });

  test("once the span holds no older checks, the list offers no more", () => {
    expect(
      zoomed({ checks: inSpan, from: span.from, kept: true, more: false })
    ).not.toContain(showMore);
  });

  test("a span with no checks says so, not that none ran yet", () => {
    const html = zoomed({
      checks: [],
      from: span.from,
      kept: true,
      more: false,
    });
    expect(html).toContain('data-slot="span-checks-none"');
    expect(rows(html)).toEqual([]);
  });

  test("a span whose checks are no longer kept says only summaries remain, and lists no check", () => {
    const html = zoomed({ kept: false }, [summarised]);
    expect(html).toContain('data-slot="span-checks-gone"');
    expect(rows(html)).toEqual([]);
    expect(html).not.toContain(showMore);
  });

  test("an old span with no checks and no summaries says it has no checks, not that they are no longer kept", () => {
    const html = zoomed({ kept: false });
    expect(html).toContain('data-slot="span-checks-none"');
    expect(html).not.toContain('data-slot="span-checks-gone"');
    // A bucket that holds no check summarises none.
    const empty = zoomed({ kept: false }, [{ ...summarised, checks: 0 }]);
    expect(empty).toContain('data-slot="span-checks-none"');
    expect(empty).not.toContain('data-slot="span-checks-gone"');
  });

  test("an old span of a chart that was not read says it has no checks", () => {
    const html = render(
      "en",
      <MonitorDetailView
        clock={clock}
        detail={{
          ...detail("off"),
          chart: undefined,
          spanChecks: { kept: false },
        }}
        onAcknowledge={nothing}
        onRange={noRange}
        openRecord={noRecord}
        readSpanChecks={noPage}
        zoom={span}
      />
    );
    expect(html).toContain('data-slot="span-checks-none"');
    expect(html).not.toContain('data-slot="span-checks-gone"');
  });

  test("while zoomed no range reads as chosen, since the chart shows the span", () => {
    expect(
      zoomed({ checks: inSpan, from: span.from, kept: true, more: false })
    ).not.toContain('aria-pressed="true"');
  });

  test("unzoomed, the chosen range reads as chosen", () => {
    const html = render(
      "en",
      <MonitorDetailView
        clock={clock}
        detail={{
          ...detail("off"),
          chart: {
            bucketMs: minute,
            buckets: [],
            from: now - 1440 * minute,
            gapLimits: steadyLimit(5 * minute),
            range: "24h",
            to: now,
          },
        }}
        onAcknowledge={nothing}
        onRange={noRange}
        openRecord={noRecord}
      />
    );
    expect(html).toMatch(chosenDay);
  });

  test("unzoomed, the list holds the newest checks in relative time, and offers more while older ones remain", () => {
    const html = render(
      "en",
      <MonitorDetailView
        clock={clock}
        detail={{
          ...detail("off"),
          spanChecks: {
            checks: detail("off").recent,
            from: 0,
            kept: true,
            more: true,
          },
        }}
        onAcknowledge={nothing}
        onRange={noRange}
        openRecord={noRecord}
        readSpanChecks={noPage}
      />
    );
    expect(rows(html)).toEqual(
      detail("off").recent.map((each) => each.startedAt)
    );
    expect(html).toContain("1 minute ago");
    expect(html).toContain(showMore);
  });

  describe("unzoomed, at the raw checks' window's start", () => {
    const edge = now - 30 * 1440 * minute;
    const dayOf = (at: number, observedMs: number) => ({
      date: new Date(at).toISOString().slice(0, 10),
      downtimeMs: 0,
      incidents: [],
      maintenance: [],
      observedMs,
      outages: [],
      responseMs: observedMs > 0 ? 80 : null,
      uptime: observedMs > 0 ? { decimals: 2, percent: 100 } : null,
    });
    function unzoomed(
      more: boolean,
      days: readonly ReturnType<typeof dayOf>[],
      from = edge,
      checks = detail("off").recent
    ): string {
      return render(
        "en",
        <MonitorDetailView
          clock={clock}
          detail={{
            ...detail("off"),
            days,
            spanChecks: { checks, from, kept: true, more },
          }}
          onAcknowledge={nothing}
          onRange={noRange}
          openRecord={noRecord}
          readSpanChecks={noPage}
        />
      );
    }
    const end = 'data-slot="recent-checks-end"';

    test("the list says older checks remain only as summaries when the day bar has days before it", () => {
      expect(
        unzoomed(false, [dayOf(edge - 3 * 1440 * minute, 3_600_000)])
      ).toContain(end);
    });

    test("a day that ends exactly where the raw checks begin is before them", () => {
      const midnight = Date.UTC(2023, 10, 10);
      expect(
        unzoomed(false, [dayOf(midnight - 1440 * minute, 3_600_000)], midnight)
      ).toContain(end);
    });

    test("it says nothing of older summaries beside a list with no check", () => {
      expect(
        unzoomed(false, [dayOf(edge - 3 * 1440 * minute, 3_600_000)], edge, [])
      ).not.toContain(end);
    });

    test("it says nothing while older checks remain to show, or when no day before it has data", () => {
      expect(
        unzoomed(true, [dayOf(edge - 3 * 1440 * minute, 3_600_000)])
      ).not.toContain(end);
      expect(
        unzoomed(false, [dayOf(edge - 3 * 1440 * minute, 0)])
      ).not.toContain(end);
      expect(
        unzoomed(false, [dayOf(edge + 1440 * minute, 3_600_000)])
      ).not.toContain(end);
    });
  });
});

describe("the domain registration card", () => {
  const day = 1440 * minute;
  function card(registration: MonitorDetail["registration"]): string {
    return render(
      "en",
      <MonitorDetailView
        clock={clock}
        detail={{ ...detail("off"), registration }}
        onAcknowledge={nothing}
        onRange={noRange}
        openRecord={noRecord}
      />
    );
  }
  const read = {
    domain: "raaqeb.dev",
    expiresAt: now + 300 * day,
    monitorId: "m",
    readAt: now - 2 * 60 * minute,
    warned: false,
  };

  test("shows the registered domain, when it expires with its zone, and when it was last read", () => {
    const html = card(read);
    expect(html).toContain('data-slot="registration"');
    expect(html).toContain("raaqeb.dev");
    expect(html).toContain("Sep 9, 2024, 22:13 (UTC)");
    expect(html).toContain("2 hours ago");
    expect(html).not.toContain("data-warning");
  });

  test("a registration within 30 days of its end reads expiring, and one past it expired", () => {
    expect(card({ ...read, expiresAt: now + 30 * day })).toContain(
      'data-warning="expiring"'
    );
    expect(card({ ...read, expiresAt: now - day })).toContain(
      'data-warning="expired"'
    );
    // The moment it ends it has ended.
    expect(card({ ...read, expiresAt: now })).toContain(
      'data-warning="expired"'
    );
  });

  test("an unknown expiry date says so and that no warning goes, with no mark", () => {
    const html = card({ ...read, domain: undefined, expiresAt: undefined });
    expect(html).toContain('data-slot="registration-unknown"');
    expect(html).not.toContain("data-warning");
  });

  test("a monitor with no registration shows no card", () => {
    expect(card(undefined)).not.toContain('data-slot="registration"');
  });
});

const heldButton = /<button[^>]* disabled=""[^>]*data-slot="close-alerts"/;

describe("an external alert monitor's open alerts on its page", () => {
  const withAlerts = (
    openAlerts: number,
    onCloseAlerts?: () => void,
    { closing = false, locale = "en" as Locale, paused = false } = {}
  ) =>
    render(
      locale,
      <MonitorDetailView
        clock={clock}
        closing={closing}
        detail={{
          ...detail("off"),
          monitor: { ...detail("off").monitor, paused },
          openAlerts,
        }}
        onAcknowledge={nothing}
        onCloseAlerts={onCloseAlerts}
        onRange={noRange}
        openRecord={noRecord}
      />
    );

  test("open alerts are counted beside the button that closes them", () => {
    const html = withAlerts(3, noRange);
    expect(html).toContain("3 open alerts keep this monitor down.");
    expect(html).toContain('data-slot="close-alerts"');
  });

  test("a role that does not edit monitors sees the count and no button", () => {
    const html = withAlerts(1);
    expect(html).toContain("1 open alert keeps this monitor down.");
    expect(html).not.toContain('data-slot="close-alerts"');
    expect(html).not.toContain("Close it here");
  });

  test("a monitor with no open alert shows nothing of them", () => {
    expect(withAlerts(0, noRange)).not.toContain('data-slot="open-alerts"');
    expect(page("en", "off")).not.toContain('data-slot="open-alerts"');
  });

  test("one open alert is told to close in the singular, in both languages", () => {
    expect(withAlerts(1, noRange)).toContain(
      "Close it here if its closing call will never come."
    );
    expect(withAlerts(2, noRange)).toContain("Close them here");
    expect(withAlerts(1, noRange, { locale: "ar" })).toContain("أغلقه من هنا");
    expect(withAlerts(2, noRange, { locale: "ar" })).toContain(
      "أغلقهما من هنا"
    );
    expect(withAlerts(3, noRange, { locale: "ar" })).toContain("أغلقها من هنا");
  });

  test("a paused monitor's open alerts take it down when it resumes, not now", () => {
    const html = withAlerts(2, noRange, { paused: true });
    expect(html).toContain(
      "2 open alerts take this monitor down when it resumes."
    );
    expect(html).not.toContain("keep this monitor down");
  });

  test("the close stays on the page until its check is in: closed, checking, the button held", () => {
    const html = withAlerts(0, noRange, { closing: true });
    expect(html).toContain("Alerts closed. Waiting for the monitor");
    expect(html).not.toContain("Close them here");
    expect(html).toContain("Checking…");
    expect(html).toMatch(heldButton);
    expect(withAlerts(2, noRange)).not.toMatch(heldButton);
  });
});

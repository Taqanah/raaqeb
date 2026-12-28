import { afterEach, describe, expect, test } from "bun:test";
import { evaluationAt } from "@/server/checks/heartbeat.ts";
import { readSamples } from "@/server/metrics/scrape.ts";
import { createComponent } from "@/server/pages/components.ts";
import {
  day,
  hour,
  minute,
  must,
  type PagesScratch,
  scratchPages,
  site,
} from "@/server/pages/fixture.ts";
import { readOverview } from "@/server/pages/overview.ts";
import { createPage, savePage } from "@/server/pages/pages.ts";
import { createNightlyJob } from "@/server/scheduler/nightly.ts";
import { timeZone } from "@/server/settings/clock.ts";
import { runSql } from "@/server/storage/fixture.ts";
import type { CheckResult } from "@/shared/schemas/check.ts";
import { isReadable } from "@/shared/schemas/monitor.ts";
import { defaultCustomization } from "@/shared/schemas/page.ts";
import { reasons } from "@/shared/schemas/reason.ts";
import { readMonitorDetail } from "./detail.ts";
import { figures } from "./fixture.ts";
import {
  listMonitors,
  pauseMonitors,
  readMonitorStates,
  resumeMonitors,
} from "./monitors.ts";

const start = Date.UTC(2026, 8, 20);
const quarterly = "0 3 1 */3 *";
const yearly = "0 3 21 9 *";
const weekly = "0 3 * * 0";

let scratch: PagesScratch | undefined;

afterEach(async () => {
  await scratch?.cleanup();
  scratch = undefined;
});

/** A job on a published page, each window's check of this result, and a night's job every so many days; `to` lives on until then. */
async function lived(
  expression: string,
  result: CheckResult,
  { every = 1, retentionDays }: { every?: number; retentionDays?: number } = {}
) {
  scratch = await scratchPages(start);
  const { at, location, storage } = scratch;
  await storage.settings.set(timeZone, "UTC");
  const config = {
    graceMs: hour,
    schedule: { expression, kind: "cron" },
    type: "heartbeat",
  } as const;
  const { id } = await storage.monitors.create({
    ...site,
    config,
    retentionDays,
  });
  const component = await createComponent(storage, {
    description: undefined,
    monitorIds: [id],
    name: { ar: "النسخ" },
    status: "operational",
  });
  must(component);
  const page = await createPage(storage, {
    locale: "ar",
    slug: "main",
    title: "الحالة",
  });
  must(page);
  const pageId = page.page.id;
  must(
    await savePage(storage, pageId, {
      customDomain: undefined,
      customization: defaultCustomization,
      isDefault: page.page.isDefault,
      layout: [{ componentId: component.component.id, kind: "component" }],
      locale: "ar",
      published: true,
      slug: "main",
      title: { ar: "الحالة" },
    })
  );
  const nightly = createNightlyJob(storage, {
    bump: async () => {
      await storage.bump();
    },
    isStopped: () => false,
  });
  let next = evaluationAt(config, start, "UTC")?.at ?? 0;
  let night = start + day + hour;
  /** Lives on to `time`: the windows that end by then, each night's job in its place. */
  const to = async (time: number, judged = true) => {
    while (Math.min(next, night) <= time) {
      if (night <= next) {
        at(night);
        // biome-ignore lint/performance/noAwaitInLoops: one moment after another
        const monitors = await storage.monitors.list();
        nightly.run(night, monitors.filter(isReadable), "UTC");
        await nightly.idle();
        night += every * day;
        continue;
      }
      at(next);
      if (judged) {
        const down = result === "down";
        const reason = down ? reasons.heartbeat_late : reasons.ok;
        await storage.transfer.writeChecks([
          {
            attempts: 1,
            bytes: 0,
            monitorId: id,
            reason,
            responseMs: undefined,
            result,
            startedAt: next,
            statusCode: undefined,
          },
        ]);
        await (down
          ? storage.outages.open(id, next, reason)
          : storage.outages.close(id, next));
      }
      next = evaluationAt(config, next, "UTC")?.at ?? Number.MAX_VALUE;
    }
    at(time);
  };
  /** What each reader says of the monitor now. */
  const said = async (now: number) => {
    const [detail, list, all, one, samples, overview] = await Promise.all([
      readMonitorDetail(storage, id, {
        now,
        range: "24h",
        requestOrigin: undefined,
      }),
      listMonitors(storage, now),
      readMonitorStates(storage, now),
      readMonitorStates(storage, now, id),
      readSamples(storage, now),
      readOverview(storage, pageId, now),
    ]);
    must(detail);
    must(list);
    must(all);
    must(one);
    must(overview);
    const [item] = overview.document.items;
    return {
      api: all.monitors[0]?.state,
      apiOfOne: one.monitors[0]?.state,
      list: list.states[id],
      metrics: samples[0]?.state,
      monitorPage: detail.detail.state,
      statusPage: item?.kind === "component" && item.component.status,
    };
  };
  return { id, location, pageId, said, storage, to };
}

const everywhere = (state: CheckResult) => ({
  api: state,
  apiOfOne: state,
  list: state,
  metrics: state,
  monitorPage: state,
  statusPage:
    state === "down" ? ("major_outage" as const) : ("operational" as const),
});

describe("a monitor whose last check is older than the raw checks kept", () => {
  test("a quarterly job down since October: down on every surface until its next run", async () => {
    const job = await lived(quarterly, "down");
    for (const time of [
      Date.UTC(2026, 9, 1, 12),
      Date.UTC(2026, 10, 1, 12),
      Date.UTC(2026, 11, 31, 12),
      Date.UTC(2027, 0, 1, 3, 59),
    ]) {
      // biome-ignore lint/performance/noAwaitInLoops: one moment after another
      await job.to(time);
      expect(await job.said(time)).toEqual(everywhere("down"));
    }
  });

  test("a yearly job that ran in September: up in March", async () => {
    const job = await lived(yearly, "up", { every: 7 });
    const march = Date.UTC(2027, 2, 15, 12);
    await job.to(march);
    expect(await job.said(march)).toEqual(everywhere("up"));
  });

  test("a weekly job whose checks are kept for two days: its state holds between its runs", async () => {
    const job = await lived(weekly, "down", { retentionDays: 2 });
    const saturday = start + 13 * day;
    await job.to(saturday);
    expect(await job.said(saturday)).toEqual(everywhere("down"));
  });

  test("a job paused for two months: its page keeps the state it was paused in", async () => {
    const job = await lived(weekly, "up");
    await job.to(start + 8 * day);
    await pauseMonitors(job.storage, [job.id]);
    const later = start + 70 * day;
    await job.to(later, false);
    expect(await job.said(later)).toMatchObject({
      list: "up",
      metrics: "up",
      monitorPage: "up",
    });
  });

  test("a quarterly job paused for two months: up when paused, and no day of the pause has data", async () => {
    const job = await lived(quarterly, "up");
    const paused = Date.UTC(2026, 9, 5);
    await job.to(paused);
    await pauseMonitors(job.storage, [job.id]);
    const now = paused + 60 * day + 12 * hour;
    await job.to(now, false);
    const detail = await readMonitorDetail(job.storage, job.id, {
      now,
      range: "24h",
      requestOrigin: undefined,
    });
    const overview = await readOverview(job.storage, job.pageId, now);
    must(detail);
    must(overview);
    const [item] = overview.document.items;
    const cells = (item?.kind === "component" && item.component.days) || [];
    const since = new Date(paused).toISOString().slice(0, 10);
    const observed = (days: readonly { date: string; observedMs: number }[]) =>
      days
        .filter(({ date }) => date >= since)
        .reduce((sum, { observedMs }) => sum + observedMs, 0);
    expect({
      bar: observed(detail.detail.days),
      day: detail.detail.uptime.find(({ window }) => window === "24h")
        ?.observedMs,
      page: observed(cells),
      state: detail.detail.state,
    }).toEqual({ bar: 0, day: 0, page: 0, state: "up" });
  });

  test("a job paused six hours after its check: the night's job leaves that day observed to the pause", async () => {
    const job = await lived(weekly, "up");
    const paused = start + 7 * day + 10 * hour;
    await job.to(paused);
    await pauseMonitors(job.storage, [job.id]);
    const observed: (number | undefined)[] = [];
    for (const now of [paused + 13 * hour, paused + 26 * hour]) {
      // biome-ignore lint/performance/noAwaitInLoops: the evening, then the next noon
      await job.to(now, false);
      const read = await readMonitorDetail(job.storage, job.id, {
        now,
        range: "24h",
        requestOrigin: undefined,
      });
      must(read);
      const { days } = read.detail;
      observed.push(days.find(({ date }) => date === "2026-09-27")?.observedMs);
    }
    expect(observed).toEqual([10 * hour, 10 * hour]);
  });

  test("a paused job past its retention: its kept check is its state, and no surface counts its day", async () => {
    const job = await lived(weekly, "down", { retentionDays: 2 });
    await job.to(start + 10 * hour);
    await pauseMonitors(job.storage, [job.id]);
    const now = start + 6 * day;
    await job.to(now, false);
    const shown = await figures(job, now, "2026-09-20");
    const none = { downtimeMs: 0, observedMs: 0 };
    expect(shown).toMatchObject({
      admin: none,
      adminBar: none,
      publicBar: none,
      report: none,
    });
    const [last] = await job.storage.checks.latest(job.id);
    expect(last?.result).toBe("down");
  });

  test("a job down since October, just after midnight: every surface has yesterday down whole", async () => {
    const job = await lived(quarterly, "down");
    const midnight = Date.UTC(2026, 9, 10);
    const whole = { downtimeMs: day, observedMs: day };
    // The night's job runs an hour after midnight, so the day is read before it and after.
    for (const now of [midnight + minute, midnight + 2 * hour]) {
      // biome-ignore lint/performance/noAwaitInLoops: one moment after another
      await job.to(now);
      expect(await figures(job, now, "2026-10-09")).toMatchObject({
        adminBar: whole,
        outages: 1,
        publicBar: whole,
        report: whole,
      });
    }
  });

  test("a check kept past the retention: gone the night after a newer one came", async () => {
    const job = await lived(quarterly, "up");
    await job.to(Date.UTC(2026, 11, 31, 12));
    const kept = await job.storage.checks.range(job.id, 0, Date.UTC(2028, 0));
    expect(kept.map(({ startedAt }) => startedAt)).toEqual([
      Date.UTC(2026, 9, 1, 4),
    ]);
    await job.to(Date.UTC(2027, 0, 3));
    const left = await job.storage.checks.range(job.id, 0, Date.UTC(2028, 0));
    expect(left.map(({ startedAt }) => startedAt)).toEqual([
      Date.UTC(2027, 0, 1, 4),
    ]);
  });

  test("an install that purged it before: its open outage still says down everywhere", async () => {
    const job = await lived(quarterly, "down");
    const november = Date.UTC(2026, 10, 15, 12);
    await job.to(november);
    await runSql(job.location, "DELETE FROM sealed_days");
    expect(await job.said(november)).toEqual(everywhere("down"));
  });

  test("an open outage beside a newer good check, as a write that failed leaves: down", async () => {
    const job = await lived(weekly, "down");
    await job.to(start + 5 * hour);
    await job.storage.transfer.writeChecks([
      {
        attempts: 1,
        bytes: 0,
        monitorId: job.id,
        reason: reasons.ok,
        responseMs: undefined,
        result: "up",
        startedAt: start + 5 * hour,
        statusCode: undefined,
      },
    ]);
    expect(await job.said(start + 6 * hour)).toEqual(everywhere("down"));
  });
});

describe("a job that is down, paused and resumed before its next run", () => {
  const second = 1000;
  const date = (time: number) => new Date(time).toISOString().slice(0, 10);
  const whole = { downtimeMs: day, observedMs: day };

  test.each([
    ["quarterly", quarterly, Date.UTC(2026, 9, 1, 4)],
    ["weekly", weekly, Date.UTC(2026, 8, 20, 4)],
  ])(
    "a %s one paused for a second: down after the pause, until it runs",
    async (_name, expression, missed) => {
      const job = await lived(expression, "down");
      const paused = missed + 20 * hour;
      await job.to(paused);
      must(await pauseMonitors(job.storage, [job.id]));
      await job.to(paused + second);
      must(await resumeMonitors(job.storage, [job.id]));
      const ran = missed + 3 * day;
      await job.to(ran);
      expect(await figures(job, ran, date(missed + 2 * day))).toMatchObject({
        admin: { downtimeMs: ran - missed - second },
        adminBar: whole,
        outages: 1,
        publicBar: whole,
        report: whole,
      });
      await job.storage.outages.close(job.id, ran);
      expect(
        (await job.storage.outages.list(job.id)).map(
          ({ endedAt, startedAt }) => [startedAt, endedAt]
        )
      ).toEqual([
        [paused + second, ran],
        [missed, paused],
      ]);
    }
  );

  test("one whose pause reaches its end: down from that moment", async () => {
    const job = await lived(quarterly, "down");
    const paused = Date.UTC(2026, 9, 5);
    await job.to(paused);
    must(await pauseMonitors(job.storage, [job.id], hour));
    await job.to(paused + hour);
    expect(await job.storage.monitors.resumeDue()).toBe(1);
    const now = paused + 2 * day + 12 * hour;
    await job.to(now);
    expect(await figures(job, now, date(paused))).toMatchObject({
      adminBar: { downtimeMs: 23 * hour },
      report: { downtimeMs: 23 * hour },
    });
    expect(await figures(job, now, date(paused + day))).toMatchObject({
      adminBar: whole,
      report: whole,
    });
  });
});

/** Test support for the uptime figures: a monitor's checks at given times, a page that shows it, and one day of it as each surface reads it. Not product code. */

import { readSamples } from "@/server/metrics/scrape.ts";
import { createComponent } from "@/server/pages/components.ts";
import { must } from "@/server/pages/fixture.ts";
import { readOverview } from "@/server/pages/overview.ts";
import { createPage, savePage } from "@/server/pages/pages.ts";
import { readReport } from "@/server/reports/report.ts";
import type { Storage } from "@/server/storage/storage.ts";
import { defaultCustomization } from "@/shared/schemas/page.ts";
import { reasons } from "@/shared/schemas/reason.ts";
import { readMonitorDetail } from "./detail.ts";

/** Records a check of the monitor at each time, up unless the site was down then. */
export async function record(
  storage: Storage,
  monitorId: string,
  times: readonly number[],
  isDown: (at: number) => boolean = () => false
): Promise<void> {
  await storage.transfer.writeChecks(
    times.map((startedAt) => ({
      attempts: 1,
      bytes: 0,
      monitorId,
      reason: isDown(startedAt) ? reasons.timeout : reasons.ok,
      responseMs: isDown(startedAt) ? undefined : 120,
      result: isDown(startedAt) ? "down" : "up",
      startedAt,
      statusCode: undefined,
    }))
  );
}

/** Publishes a page with one component linked to the monitors; answers its id. */
export async function shownOnPage(
  storage: Storage,
  monitorIds: string[]
): Promise<string> {
  const component = await createComponent(storage, {
    description: undefined,
    monitorIds,
    name: { ar: "المتجر" },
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
  const saved = await savePage(storage, pageId, {
    customDomain: undefined,
    customization: defaultCustomization,
    isDefault: page.page.isDefault,
    layout: [{ componentId: component.component.id, kind: "component" }],
    locale: "ar",
    published: true,
    slug: "main",
    title: { ar: "الحالة" },
  });
  must(saved);
  return pageId;
}

/** The UTC day's figures on every surface that shows them, read at `now`. */
export async function figures(
  {
    id,
    pageId,
    storage,
  }: {
    readonly id: string;
    readonly pageId: string;
    readonly storage: Storage;
  },
  now: number,
  date = "2026-09-01"
) {
  const [admin, overview, report] = await Promise.all([
    readMonitorDetail(storage, id, {
      now,
      range: "24h",
      requestOrigin: undefined,
    }),
    readOverview(storage, pageId, now),
    // The management API's uptime is this report's subject.
    readReport(
      storage,
      { from: date, id, subject: "monitor", target: 99.9, to: date },
      now
    ),
  ]);
  must(admin);
  must(overview);
  must(report);
  const [item] = overview.document.items;
  const shown = item?.kind === "component" ? item.component : undefined;
  const cell = shown?.days?.find((each) => each.date === date);
  const bar = admin.detail.days.find((each) => each.date === date);
  return {
    admin: admin.detail.uptime.find((each) => each.window === "90d"),
    adminBar: { downtimeMs: bar?.downtimeMs, observedMs: bar?.observedMs },
    outages: report.report.subject.figures.outages,
    publicBar: { downtimeMs: cell?.downtimeMs, observedMs: cell?.observedMs },
    publicUptime: shown?.uptime?.percent,
    report: {
      downtimeMs: report.report.subject.figures.downtimeMs,
      observedMs: report.report.subject.figures.observedMs,
    },
  };
}

/** The day's figures, with its maintenance time and the ratio the metrics give. */
export async function everyFigure(
  of: {
    readonly id: string;
    readonly pageId: string;
    readonly storage: Storage;
  },
  now: number,
  date = "2026-09-01"
) {
  const shown = await figures(of, now, date);
  const samples = await readSamples(of.storage, now);
  const report = await readReport(
    of.storage,
    { from: date, id: of.id, subject: "monitor", target: 99.9, to: date },
    now
  );
  must(report);
  return {
    ...shown,
    maintenanceMs: report.report.subject.figures.maintenanceMs,
    ratio: samples.find((each) => each.monitorId === of.id)?.uptime,
  };
}

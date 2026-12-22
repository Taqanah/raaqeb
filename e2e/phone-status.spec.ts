// The states a visitor reads on a phone: the same five components in every
// state, alone and in a group, in the default names and in a page's own long
// ones, with uptime percentages and without. On an install of its own, so no
// other spec reads its components.

import type { Page } from "@playwright/test";
import { createIncident, postUpdate } from "@/server/incidents/incidents.ts";
import { createComponent } from "@/server/pages/components.ts";
import { createPage, savePage } from "@/server/pages/pages.ts";
import type { Storage } from "@/server/storage/storage.ts";
import { defaultCustomization } from "@/shared/schemas/page.ts";
import { type StatusLevel, statusLevels } from "@/shared/schemas/status.ts";
import { expect, test } from "./support/fixtures.ts";
import { operatorEmail } from "./support/servers.ts";
import { type Install, spawnInstall } from "./support/spawn.ts";

const minute = 60_000;
const day = 1440 * minute;
let clock = Date.now() - 28 * day;
let install: Install;

const description = {
  ar: "تستقبل طلبات المتجر وتؤكد الدفع مع البنك",
  en: "Takes the shop's orders and confirms payment with the bank",
};
const names = [
  { ar: "المتجر", en: "Shop" },
  { ar: "واجهة الدفع", en: "Payments API" },
  { ar: "البحث", en: "Search" },
  { ar: "إشعارات البريد والرسائل", en: "Email and text message delivery" },
  { en: "api-gateway.eu-west-1.internal.example.com" },
];
/** The pages: the default names for the states, then a page's own long ones, with spaces and without. */
const pages = {
  plain: undefined,
  solid: {
    ar: "بطءملحوظعندبعضالعملاءخارجالمملكةالعربية",
    en: "Noticeablyslowerforcustomersabroadtoday1",
  },
  spaced: {
    ar: "بطء ملحوظ عند بعض العملاء خارج المملكة",
    en: "Noticeably slower for customers abroad",
  },
};

/** Components in every state, each with a short outage inside the days a phone shows, so its uptime reads to the last decimal. */
async function records(storage: Storage): Promise<void> {
  const ids: string[] = [];
  for (const level of statusLevels) {
    for (const [place, name] of names.entries()) {
      // biome-ignore lint/performance/noAwaitInLoops: created in the order the page lists them
      const made = await createComponent(storage, {
        description: place % 2 === 1 ? description : undefined,
        monitorIds: [],
        name,
        status: level === "under_maintenance" ? "operational" : level,
      });
      if (!made.ok) {
        throw new Error(made.reason);
      }
      ids.push(made.component.id);
    }
  }
  clock += day;
  const outage = await createIncident(
    storage,
    {
      impact: "major",
      message: { en: "Down." },
      stage: "investigating",
      statuses: ids.map((componentId) => ({
        componentId,
        status: "major_outage",
      })),
      title: { en: "Outage" },
    },
    operatorEmail
  );
  if (!outage.ok) {
    throw new Error(outage.reason);
  }
  clock += 3 * minute;
  await postUpdate(
    storage,
    outage.incident.id,
    { keep: false, message: { en: "Back." }, stage: "resolved" },
    operatorEmail
  );
  clock = Date.now();
  const idsOf = (level: StatusLevel) => {
    const from = statusLevels.indexOf(level) * names.length;
    return ids.slice(from, from + names.length);
  };
  await storage.maintenance.create({
    componentIds: idsOf("under_maintenance"),
    endsAt: clock + day,
    message: { en: "Moving hosts." },
    startsAt: clock - minute,
    title: { en: "Move" },
  });
  await storage.maintenance.advance(clock);
  for (const [slug, percentages, name] of Object.entries(pages).flatMap(
    ([page, each]) => [
      [page, true, each] as const,
      [`${page}-off`, false, each] as const,
    ]
  )) {
    const title = "Shop status";
    // biome-ignore lint/performance/noAwaitInLoops: one page after the other
    const made = await createPage(storage, { locale: "en", slug, title });
    if (!made.ok) {
      throw new Error(made.reason);
    }
    await savePage(storage, made.page.id, {
      customDomain: undefined,
      customization: {
        ...defaultCustomization,
        labels: name
          ? Object.fromEntries(statusLevels.map((level) => [level, name]))
          : {},
        percentages,
      },
      isDefault: false,
      layout: statusLevels.flatMap((level) => {
        const [alone = "", described = "", ...grouped] = idsOf(level);
        return [
          { componentId: alone, kind: "component" as const },
          { componentId: described, kind: "component" as const },
          {
            componentIds: grouped,
            kind: "group" as const,
            name: { ar: "خدمات المنصة", en: "Platform services" },
          },
        ];
      }),
      locale: "en",
      published: true,
      slug,
      title: { en: title },
    });
  }
}

test.beforeAll(async () => {
  install = await spawnInstall({
    account: true,
    clock: () => clock,
    language: "en",
    records,
  });
});

test.afterAll(async () => {
  await install.stop();
});

/** Each component's and group's row, in the page's order: its state, its word if it shows, and how its name wraps. */
function rowsOf(page: Page) {
  return page.evaluate(() => {
    const boxOf = (element: Element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      return range.getBoundingClientRect();
    };
    // An operational group is folded; open, its rows are the twins of the others'.
    for (const group of document.querySelectorAll("details")) {
      group.open = true;
    }
    return [
      ...document.querySelectorAll<HTMLElement>(
        "[data-slot=component-status], [data-slot=group-status]"
      ),
    ].map((word) => {
      const row = word.closest("[data-slot=page-component], summary");
      if (!row) {
        throw new Error("a state's word stands outside a row");
      }
      const inside = row.getBoundingClientRect();
      const text = boxOf(word);
      // What the row holds beside the word: its name, its description and its uptime figure.
      const others = [
        ...row.querySelectorAll("[lang], [data-slot=uptime-figure]"),
      ]
        .filter((each) => each.getClientRects().length > 0)
        .map(boxOf);
      const [name] = others;
      return {
        clear: others.every(
          (other) =>
            text.right <= other.left ||
            text.left >= other.right ||
            text.bottom <= other.top + 1 ||
            text.top >= other.bottom - 1
        ),
        level: word.dataset.level,
        name: name && [Math.round(name.width), Math.round(name.height)],
        shown: word.getBoundingClientRect().width > 1,
        // Inside the row's 16 px of padding; an engine places text on a fraction of a pixel.
        whole:
          text.left >= inside.left + 15.5 &&
          text.right <= inside.right - 15.5 &&
          text.bottom <= inside.bottom,
      };
    });
  });
}

/** Per state: two components alone, a group and the three in it. */
const perState = 6;

for (const width of [320, 390]) {
  test(`at ${width} px every state but operational shows its word and moves no name`, async ({
    page,
  }) => {
    await page.setViewportSize({ height: 844, width });
    for (const path of Object.keys(pages).flatMap((slug) => [
      `/status/${slug}`,
      `/ar/status/${slug}`,
      `/status/${slug}-off`,
      `/ar/status/${slug}-off`,
    ])) {
      // biome-ignore lint/performance/noAwaitInLoops: one page, one address after the other
      await page.goto(`${install.origin}${path}`);
      const rows = await rowsOf(page);
      expect(rows, path).toHaveLength(statusLevels.length * perState);
      for (const [place, { level, name, ...word }] of rows.entries()) {
        const row = `${path} ${level} row ${place % perState}`;
        expect(name, row).toBeDefined();
        expect(name, row).toEqual(rows[place % perState]?.name);
        expect(word, row).toMatchObject(
          level === "operational"
            ? { shown: false }
            : { clear: true, shown: true, whole: true }
        );
      }
    }
  });
}

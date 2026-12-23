// The monitor list an operator leaves open, which reads itself again every
// minute and when its tab comes back. Each test has an install of its own, a
// clock it moves by hand, and a second tab that changes what the list shows.

import type { Page, Request, Route } from "@playwright/test";
import { gettingStartedClosed } from "@/server/settings/getting-started.ts";
import { runSql } from "@/server/storage/fixture.ts";
import { type Locale, locales } from "@/shared/i18n/locale.ts";
import type { MonitorInput } from "@/shared/schemas/monitor.ts";
import { monitorEventKinds } from "@/shared/schemas/monitor.ts";
import { expect, expectPath, hydrated, test } from "./support/fixtures.ts";
import { operatorEmail, operatorPassword } from "./support/servers.ts";
import { spawnInstall } from "./support/spawn.ts";

const minute = 60_000;

/** A TCP monitor of a loopback port, so its checks never leave the machine. */
const monitor = (name: string, port: number): MonitorInput => ({
  channels: [],
  config: { host: "127.0.0.1", port, type: "tcp" },
  events: [...monitorEventKinds],
  intervalMs: minute,
  name,
  retries: 0,
  tags: [],
  timeoutMs: 1000,
});

/** Signs in on an install with these monitors, leaves its list open under `search`, and hands `walk` the install's data directory. */
async function withList(
  page: Page,
  monitors: readonly MonitorInput[],
  walk: (dataDir: string) => Promise<void>,
  search = "",
  language: Locale = "en"
): Promise<void> {
  const install = await spawnInstall({
    account: true,
    language,
    records: async (storage) => {
      await storage.settings.set(gettingStartedClosed, true);
      for (const each of monitors) {
        // biome-ignore lint/performance/noAwaitInLoops: one monitor after the other
        await storage.monitors.create(each);
      }
    },
  });
  try {
    await page.clock.install();
    await page.goto(`${install.origin}/sign-in`);
    await page.fill("input[name=email]", operatorEmail);
    await page.fill("input[name=password]", operatorPassword);
    await page.click("form button[type=submit]");
    await expectPath(page, "/admin/monitors");
    await page.goto(`${install.origin}/admin/monitors${search}`);
    await expect(page.locator("[data-slot=monitor-list]")).toBeVisible();
    await walk(install.dataDir);
  } finally {
    await install.stop();
  }
}

/** Changes the install's database behind the server's back. */
const inDatabase = (dataDir: string, sql: string) =>
  runSql(
    {
      backend: "sqlite",
      file: `${dataDir}/raaqeb.sqlite`,
    },
    sql
  );

/** The list's row of the monitor with this name, behind an open menu or dialog too. */
const row = (page: Page, name: string) =>
  page.locator("[data-monitor]", {
    has: page.getByRole("link", { exact: true, includeHidden: true, name }),
  });

/** Pauses the monitor in a second tab, which leaves the open list behind. */
async function pauseElsewhere(page: Page, name: string): Promise<void> {
  const other = await page.context().newPage();
  await other.goto(new URL("/admin/monitors", page.url()).href);
  await hydrated(other);
  await pause(other, name);
  await expect(paused(other, name)).toBeVisible();
  await other.close();
}

async function pause(page: Page, name: string): Promise<void> {
  await row(page, name).locator("[data-slot=monitor-menu]").click();
  await page.click("[data-slot=dropdown-menu-content] [data-action=pause]");
  await page.click("[data-pause='0']");
}

const pauseShop = (page: Page) => pause(page, "Shop");

const paused = (page: Page, name: string) =>
  row(page, name).locator("[data-slot=monitor-paused]");

const isRead = (request: Request) =>
  request.method() === "GET" &&
  new URL(request.url()).pathname.startsWith("/_serverFn/");

/** The server functions the page reads from now on, by path. */
function readsOf(page: Page): string[] {
  const reads: string[] = [];
  page.on("request", (request) => {
    if (isRead(request)) {
      reads.push(new URL(request.url()).pathname);
    }
  });
  return reads;
}

/** Hides the tab or brings it back, with the two events a browser fires for it, one after the other. */
async function showTab(page: Page, shown: "hidden" | "visible"): Promise<void> {
  await page.evaluate((state) => {
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => state,
    });
    document.dispatchEvent(new Event("visibilitychange"));
  }, shown);
  await page.evaluate(
    (event) => window.dispatchEvent(new Event(event)),
    shown === "visible" ? "focus" : "blur"
  );
}

const many = Array.from({ length: 40 }, (_, index) =>
  monitor(`Shop ${String(index + 10)}`, 1)
);

test("an open list shows a monitor that went down within a minute, with no reload", async ({
  page,
}) => {
  const target = Bun.serve({ fetch: () => new Response(""), port: 0 });
  const shop = monitor("Shop", target.port ?? 0);
  try {
    await withList(page, [shop], async () => {
      const state = row(page, "Shop").locator("[data-slot=monitor-state]");
      await expect(async () => {
        await page.reload();
        await expect(state).toHaveAttribute("data-state", "up", {
          timeout: 500,
        });
      }).toPass();

      await target.stop(true);
      const other = await page.context().newPage();
      await other.goto(page.url());
      await hydrated(other);
      await row(other, "Shop").getByRole("link").click();
      await other.click("[data-slot=check-now]");
      await expect(
        other.locator("[data-slot=monitor-state][data-state=down]")
      ).toBeVisible();
      await other.close();
      await expect(state).toHaveAttribute("data-state", "up");

      await page.clock.fastForward(minute);
      await expect(state).toHaveAttribute("data-state", "down");
    });
  } finally {
    await target.stop(true);
  }
});

test("a refresh keeps the ticked rows, the filter and its text, and the scroll position", async ({
  page,
}) => {
  await withList(
    page,
    [...many, monitor("Other", 1)],
    async () => {
      const ticked = page.locator("[data-monitor] [aria-checked=true]");
      await row(page, "Shop 40").getByRole("checkbox").click();
      await row(page, "Shop 41").getByRole("checkbox").click();
      await row(page, "Shop 42").scrollIntoViewIfNeeded();
      const scrolled = () => page.evaluate(() => window.scrollY);
      const before = await scrolled();
      expect(before).toBeGreaterThan(0);

      await pauseElsewhere(page, "Shop 41");
      await page.clock.fastForward(minute);
      await expect(paused(page, "Shop 41")).toBeVisible();

      expect(await scrolled()).toBe(before);
      await expect(ticked).toHaveCount(2);
      await expect(page.locator("[data-slot=monitor-bulk]")).toContainText("2");
      await expect(page.locator("input[name=q]")).toHaveValue("shop");
      await expect(page.locator("[data-monitor]")).toHaveCount(many.length);
      expect(new URL(page.url()).searchParams.get("q")).toBe("shop");
    },
    "?q=shop"
  );
});

test("a refresh leaves a monitor's open menu open, and its delete dialog too", async ({
  page,
}) => {
  await withList(page, [monitor("Shop", 1), monitor("Other", 1)], async () => {
    await row(page, "Shop").locator("[data-slot=monitor-menu]").click();
    const remove = page.locator(
      "[data-slot=dropdown-menu-item][data-variant=destructive]"
    );
    await expect(remove).toBeVisible();
    await pauseElsewhere(page, "Other");
    await page.clock.fastForward(minute);
    await expect(paused(page, "Other")).toBeVisible();
    await expect(remove).toBeVisible();

    await remove.click();
    const name = page.locator("[data-slot=monitor-delete-name]");
    await expect(name).toHaveText("Shop");
    await pauseElsewhere(page, "Shop");
    await page.clock.fastForward(minute);
    await expect(paused(page, "Shop")).toBeAttached();
    await expect(name).toHaveText("Shop");
  });
});

test("a hidden list asks for nothing, and one that comes back asks once and shows the news", async ({
  page,
}) => {
  await withList(page, [monitor("Shop", 1)], async () => {
    await pauseElsewhere(page, "Shop");
    await showTab(page, "hidden");
    const reads = readsOf(page);
    await page.clock.fastForward(3 * minute);
    await page.waitForTimeout(500);
    expect(reads).toEqual([]);

    await showTab(page, "visible");
    await expect(paused(page, "Shop")).toBeVisible();
    // The list alone, never the shell around it.
    expect(reads).toHaveLength(1);
  });
});

test("a refresh that reaches no server is tried again, and the list keeps its ticks meanwhile", async ({
  page,
}) => {
  await withList(page, [monitor("Shop", 1)], async () => {
    await pauseElsewhere(page, "Shop");
    await row(page, "Shop").getByRole("checkbox").click();
    let dropped = 0;
    await page.route("**/_serverFn/**", async (route) => {
      dropped += 1;
      await route.abort("connectionfailed");
    });
    await page.clock.fastForward(minute);
    await expect.poll(() => dropped).toBeGreaterThan(0);
    await expect(page.locator("[data-slot=monitor-bulk]")).toBeVisible();

    await page.unroute("**/_serverFn/**");
    await expect(paused(page, "Shop")).toBeVisible();
    await expect(page.locator("[data-slot=monitor-bulk]")).toBeVisible();
  });
});

for (const [name, open, shown, periodMs] of [
  ["the list", undefined, "[data-slot=monitor-bulk]", minute],
  ["a monitor's page", "Shop", "[data-slot=monitor-summary]", minute / 2],
] as const) {
  test(`a refresh of ${name} that never reached the server leaves the page, and a later one mends it`, async ({
    page,
  }) => {
    await withList(page, [monitor("Shop", 1)], async () => {
      await (open
        ? row(page, open).getByRole("link").click()
        : row(page, "Shop").getByRole("checkbox").click());
      await expect(page.locator(shown)).toBeVisible();
      await pauseElsewhere(page, "Shop");
      const reads = readsOf(page);
      await page.route("**/_serverFn/**", (route) =>
        route.abort("connectionfailed")
      );
      // The refresh, then each pause before a read is tried again, the last one too.
      for (const wait of [periodMs, 1000, 2000, 4000, 8000, 15_000]) {
        const before = reads.length;
        // biome-ignore lint/performance/noAwaitInLoops: each try waits for the one before it
        await page.clock.fastForward(wait);
        await expect.poll(() => reads.length).toBeGreaterThan(before);
      }
      await page.waitForTimeout(500);
      await expect(page.locator(shown)).toBeVisible();
      await expect(page.locator("[data-slot=page-error]")).toHaveCount(0);

      await page.unroute("**/_serverFn/**");
      await page.clock.fastForward(minute);
      await expect(page.locator("[data-slot=monitor-paused]")).toBeVisible();
      await expect(page.locator(shown)).toBeVisible();
    });
  });
}

for (const [name, open, shown, unreadable] of [
  [
    "the list",
    undefined,
    "[data-slot=monitor-list]",
    "[data-slot=monitor-unreadable]",
  ],
  [
    "a monitor's page",
    "Shop",
    "[data-slot=monitor-summary]",
    "[data-slot=unreadable-notice]",
  ],
] as const) {
  test(`a refresh of ${name} whose records could not be read leaves the page, and a later one mends it`, async ({
    page,
  }) => {
    await withList(page, [monitor("Shop", 1)], async (dataDir) => {
      if (open) {
        await row(page, open).getByRole("link").click();
      }
      await expect(page.locator(shown)).toBeVisible();
      await pauseElsewhere(page, "Shop");
      await inDatabase(dataDir, "ALTER TABLE monitors RENAME TO away");
      const answered = page.waitForResponse((response) =>
        response.url().includes("readMonitor")
      );
      await page.clock.fastForward(minute);
      expect(await (await answered).text()).toContain("unavailable");
      await page.waitForTimeout(500);
      await expect(page.locator(shown)).toBeVisible();

      await inDatabase(dataDir, "ALTER TABLE away RENAME TO monitors");
      await page.clock.fastForward(minute);
      await expect(page.locator("[data-slot=monitor-paused]")).toBeVisible();
    });
  });

  test(`a refresh of ${name} that finds a monitor stored wrong says so`, async ({
    page,
  }) => {
    await withList(page, [monitor("Shop", 1)], async (dataDir) => {
      if (open) {
        await row(page, open).getByRole("link").click();
      }
      await expect(page.locator(shown)).toBeVisible();
      await inDatabase(dataDir, "UPDATE monitors SET config = '{}'");
      await page.clock.fastForward(minute);
      await expect(page.locator(unreadable)).toBeVisible();
      await expect(page.locator(shown)).toBeVisible();
    });
  });

  test(`${name} of a monitor stored wrong reads itself again, keeps its notice and drops it once repaired`, async ({
    page,
  }) => {
    await withList(page, [monitor("Shop", 1)], async (dataDir) => {
      if (open) {
        await row(page, open).getByRole("link").click();
      }
      await expect(page.locator(shown)).toBeVisible();
      const errors: string[] = [];
      page.on("pageerror", (error) => errors.push(error.message));
      await inDatabase(
        dataDir,
        "CREATE TABLE kept AS SELECT id, config FROM monitors"
      );
      await inDatabase(dataDir, "UPDATE monitors SET config = '{}'");
      await page.clock.fastForward(minute);
      await expect(page.locator(unreadable)).toBeVisible();
      const reads = readsOf(page);
      await page.clock.fastForward(minute);
      await expect.poll(() => reads.length).toBeGreaterThan(0);
      await page.waitForTimeout(500);
      await expect(page.locator(unreadable)).toBeVisible();

      await inDatabase(
        dataDir,
        "UPDATE monitors SET config = (SELECT config FROM kept WHERE kept.id = monitors.id)"
      );
      await page.clock.fastForward(minute);
      await expect(page.locator(unreadable)).toHaveCount(0);
      await expect(page.locator(shown)).toBeVisible();
      expect(errors).toEqual([]);
    });
  });
}

/** The banner that says checks are not recorded names the answer it takes; the list's own question does not. */
const isOfBanner = (request: Request) =>
  request.headers().accept === "application/json";

test("a page of the new version keeps the list while an old server, which names no checks, has no database", async ({
  page,
}) => {
  await withList(page, [monitor("Shop", 1)], async () => {
    await page.route("**/_serverFn/**", async (route) => {
      const { cookie: _, ...headers } = await route.request().allHeaders();
      const answer = await fetch(route.request().url(), { headers });
      await route.fulfill({
        body: await answer.text(),
        headers: Object.fromEntries(answer.headers),
        status: answer.status,
      });
    });
    await page.route("**/health", (route) =>
      route.fulfill({
        json: { database: "unreachable", ok: false, scheduler: "ok" },
        status: 503,
      })
    );
    const answered = page.waitForResponse("**/health");
    await page.clock.fastForward(minute);
    await answered;
    await page.waitForTimeout(500);
    await expect(page.locator("[data-slot=monitor-list]")).toBeVisible();
  });
});

test("the banner of checks not recorded shows only when the health answer says so, and moves no one", async ({
  page,
}) => {
  await withList(page, [monitor("Shop", 1)], async () => {
    const banner = page.locator("[data-slot=recording-banner]");
    const well = { database: "ok", ok: true, scheduler: "ok" };
    const next = async (answer: (route: Route) => Promise<void>) => {
      await page.unroute("**/health");
      const asked = Promise.withResolvers<void>();
      await page.route("**/health", async (route) => {
        await answer(route);
        asked.resolve();
      });
      await page.clock.fastForward(minute);
      await asked.promise;
      await page.waitForTimeout(300);
      await expect(page.locator("[data-slot=monitor-list]")).toBeVisible();
    };
    const unknown = [
      (route: Route) => route.fulfill({ json: well }),
      (route: Route) =>
        route.fulfill({ body: "<h1>Bad gateway</h1>", status: 502 }),
      (route: Route) => route.abort(),
    ];
    for (const answer of unknown) {
      // biome-ignore lint/performance/noAwaitInLoops: one minute after the other
      await next(answer);
      await expect(banner).toHaveCount(0);
    }
    await next((route) =>
      route.fulfill({ json: { ...well, channels: "ok", checks: "failing" } })
    );
    await expect(banner).toBeVisible();
    for (const answer of unknown) {
      // biome-ignore lint/performance/noAwaitInLoops: one minute after the other
      await next(answer);
      await expect(banner).toBeVisible();
    }
    await next((route) =>
      route.fulfill({ json: { ...well, channels: "ok", checks: "ok" } })
    );
    await expect(banner).toHaveCount(0);
  });
});

test("a refresh while the database is away stays on the list, though it reads as no session", async ({
  page,
}) => {
  await withList(page, [monitor("Shop", 1)], async () => {
    await pauseElsewhere(page, "Shop");
    await row(page, "Shop").getByRole("checkbox").click();
    // What the guard answers when it cannot read the session: the answer to a caller with none.
    await page.route("**/_serverFn/**", async (route) => {
      const { cookie: _, ...headers } = await route.request().allHeaders();
      const answer = await fetch(route.request().url(), { headers });
      await route.fulfill({
        body: await answer.text(),
        headers: Object.fromEntries(answer.headers),
        status: answer.status,
      });
    });
    let asked = 0;
    await page.route("**/health", async (route) => {
      if (!isOfBanner(route.request())) {
        asked += 1;
      }
      await route.fulfill({
        json: {
          channels: "ok",
          checks: "ok",
          database: "unreachable",
          ok: false,
          scheduler: "ok",
        },
        status: 503,
      });
    });
    await page.clock.fastForward(minute);
    await expect.poll(() => asked).toBe(1);
    await page.waitForTimeout(500);
    await expect(page.locator("[data-slot=monitor-bulk]")).toBeVisible();

    await page.unrouteAll();
    await page.clock.fastForward(minute);
    await expect(paused(page, "Shop")).toBeVisible();
    await expect(page.locator("[data-slot=monitor-bulk]")).toBeVisible();
  });
});

/** Pauses the monitor from its own page. */
async function pauseHere(page: Page): Promise<void> {
  await page.click("[data-slot=pause-monitor]");
  await page.click("[data-pause='0']");
}

async function deleteShop(page: Page): Promise<void> {
  await row(page, "Shop").locator("[data-slot=monitor-menu]").click();
  await page.click("[data-slot=dropdown-menu-item][data-variant=destructive]");
  await page.click("[data-slot=monitor-delete-confirm]");
}

/** One monitor paused, or none left after a delete. */
const pausedOne = (page: Page) =>
  expect(page.locator("[data-slot=monitor-paused]")).toHaveCount(1);
const noneLeft = (page: Page) =>
  expect(page.locator("[data-monitor]")).toHaveCount(0);

for (const [name, own, act, shown, when] of [
  ["a pause on a monitor's page", true, pauseHere, pausedOne, "during"],
  ["a pause on a monitor's page", true, pauseHere, pausedOne, "after"],
  ["a pause on the list", false, pauseShop, pausedOne, "during"],
  ["a pause on the list", false, pauseShop, pausedOne, "after"],
  ["a delete on the list", false, deleteShop, noneLeft, "after"],
] as const) {
  test(`${name} stays when an older refresh is answered ${when} its re-read`, async ({
    page,
  }) => {
    await withList(page, [monitor("Shop", 1)], async () => {
      if (own) {
        await row(page, "Shop").getByRole("link").click();
        await expect(page.locator("[data-slot=monitor-summary]")).toBeVisible();
      }
      const refresh = Promise.withResolvers<void>();
      const again = Promise.withResolvers<void>();
      let held = refresh;
      let answered = 0;
      // Each read is answered as the server stood when it was asked, and arrives when the test lets it.
      await page.route("**/_serverFn/**", async (route) => {
        if (!isRead(route.request())) {
          await route.continue();
          return;
        }
        const { promise } = held;
        const response = await route.fetch();
        answered += 1;
        await promise;
        await route.fulfill({ response });
      });
      await page.clock.fastForward(minute);
      // A monitor's page reads the monitor and the operator's clock.
      const asked = own ? 2 : 1;
      await expect.poll(() => answered).toBe(asked);

      held = again;
      await act(page);
      await expect.poll(() => answered).toBeGreaterThan(asked);
      if (when === "after") {
        again.resolve();
        await shown(page);
      }
      refresh.resolve();
      await page.waitForTimeout(500);
      again.resolve();
      await shown(page);
      await page.waitForTimeout(500);
      await shown(page);
    });
  });
}

test("a refresh answered after the operator typed in the filter still shows its news", async ({
  page,
}) => {
  await withList(page, [monitor("Shop", 1), monitor("Other", 1)], async () => {
    await pauseElsewhere(page, "Shop");
    const answer = Promise.withResolvers<void>();
    const reads = readsOf(page);
    await page.route("**/_serverFn/**", async (route) => {
      await answer.promise;
      await route.continue();
    });
    await page.clock.fastForward(minute);
    await expect.poll(() => reads.length).toBe(1);
    await page.locator("input[name=q]").pressSequentially("sho");
    await expect(page.locator("[data-monitor]")).toHaveCount(1);
    answer.resolve();
    await expect(paused(page, "Shop")).toBeVisible();
    await expect(page.locator("input[name=q]")).toHaveValue("sho");
  });
});

test("a refresh answered while the operator leaves the list is not what they come back to", async ({
  page,
}) => {
  await withList(page, [monitor("Shop", 1)], async () => {
    // Held still, so the list stays on screen until the next page's answer.
    await page.clock.pauseAt(Date.now() + 1000);
    const refreshed = Promise.withResolvers<void>();
    const next = Promise.withResolvers<void>();
    const reads = readsOf(page);
    await page.route("**/_serverFn/**", async (route) => {
      await (reads.length === 1 ? refreshed : next).promise;
      await route.continue();
    });
    await page.clock.fastForward(minute);
    await expect.poll(() => reads.length).toBe(1);
    // A dispatched click, with no hover before it, so no preload reads the page.
    await page.dispatchEvent("a[data-nav=channels]", "click");
    await expect.poll(() => reads.length).toBe(2);
    refreshed.resolve();
    await page.waitForTimeout(300);
    next.resolve();
    await expect(page.locator("[data-slot=monitor-list]")).toHaveCount(0);

    await page.unroute("**/_serverFn/**");
    await page.clock.resume();
    await pauseElsewhere(page, "Shop");
    await page.click("a[data-nav=monitors]");
    await expect(paused(page, "Shop")).toBeVisible();
  });
});

test("coming back again asks for nothing while a refresh is on its way or seconds old", async ({
  page,
}) => {
  await withList(page, [monitor("Shop", 1)], async () => {
    const answer = Promise.withResolvers<void>();
    await page.route("**/_serverFn/**", async (route) => {
      await answer.promise;
      await route.continue();
    });
    const reads = readsOf(page);
    const comeBack = async (afterMs: number) => {
      await page.clock.fastForward(afterMs);
      await showTab(page, "visible");
      await page.waitForTimeout(300);
    };
    await comeBack(10_000);
    expect(reads).toHaveLength(1);
    await comeBack(1000);
    await comeBack(10_000);
    expect(reads).toHaveLength(1);

    const answered = page.waitForResponse((response) =>
      isRead(response.request())
    );
    answer.resolve();
    await answered;
    await comeBack(10_000);
    expect(reads).toHaveLength(2);
    await comeBack(1000);
    expect(reads).toHaveLength(2);
  });
});

test("a refresh after the session ended goes to the sign-in page and asks no more", async ({
  page,
}) => {
  await withList(page, [monitor("Shop", 1)], async () => {
    await page.context().clearCookies();
    await page.clock.fastForward(minute);
    await expectPath(page, "/sign-in");
    await expect(page.locator("input[name=password]")).toBeVisible();
    const reads = readsOf(page);
    await page.clock.fastForward(3 * minute);
    await page.waitForTimeout(500);
    expect(reads).toEqual([]);
  });
});

const problem = "[data-slot=problem]";
const acknowledge = `${problem} [data-slot=acknowledge-outage]`;
const refusal = "[data-slot=detail-refused]";

/** The page of a monitor that is down, its runbook a link, and `refreshed`, which lets one refresh land and waits for the news it brings. */
async function withProblem(
  page: Page,
  walk: (refreshed: () => Promise<void>) => Promise<void>,
  language: Locale = "en"
): Promise<void> {
  await withList(
    page,
    [
      {
        ...monitor("Shop", 1),
        description: "Runbook: https://wiki.example.com/shop",
      },
    ],
    async (dataDir) => {
      await row(page, "Shop").getByRole("link").click();
      // The page asks every second until this check lands, and starts its period again then.
      await page.click("[data-slot=check-now]");
      await expect(page.locator("[data-slot=check-now]")).toBeDisabled();
      await expect(page.locator(problem)).toBeVisible();
      await expect(page.locator("[data-slot=check-now]")).toBeEnabled();
      let news = 0;
      await walk(async () => {
        news += 1;
        const name = `Shop, read ${news}`;
        await inDatabase(dataDir, `UPDATE monitors SET name = '${name}'`);
        await page.clock.fastForward(minute / 2);
        await expect(page.locator("h1")).toHaveText(name);
      });
    },
    "",
    language
  );
}

test("a refresh of a monitor that is down leaves the keyboard where it is in the problem", async ({
  page,
}) => {
  await withProblem(page, async (refreshed) => {
    for (const place of [
      acknowledge,
      `${problem} [data-slot=open-incident]`,
      `${problem} [data-slot=monitor-description] a`,
    ]) {
      // biome-ignore lint/performance/noAwaitInLoops: one place after the other on one page
      await page.focus(place);
      await refreshed();
      await expect(page.locator(place)).toBeFocused();
    }
    // Acknowledged, its button is gone and the block's first line has the keyboard.
    await page.focus(acknowledge);
    await page.keyboard.press("Enter");
    await expect(page.locator(acknowledge)).toHaveCount(0);
    await refreshed();
    await expect(page.locator(`${problem} :focus`)).toHaveCount(1);
  });
});

for (const when of ["before", "after"] as const) {
  test(`a refresh answered ${when} the acknowledgement it met on its way: one press, and it stays`, async ({
    page,
  }) => {
    await withProblem(page, async (refreshed) => {
      const pressed = Promise.withResolvers<void>();
      const read = Promise.withResolvers<void>();
      let presses = 0;
      let old = 0;
      await page.route("**/_serverFn/**", async (route) => {
        if (!isRead(route.request())) {
          presses += 1;
          await pressed.promise;
          await route.continue();
          return;
        }
        if (when === "after" && old < 2) {
          // The refresh's two reads, answered as the server stood before the press reached it.
          old += 1;
          const response = await route.fetch();
          await read.promise;
          await route.fulfill({ response });
          return;
        }
        await route.continue();
      });
      await page.click(acknowledge);
      await expect.poll(() => presses).toBe(1);
      if (when === "before") {
        await refreshed();
      } else {
        await page.clock.fastForward(minute / 2);
        await expect.poll(() => old).toBe(2);
      }
      // The busy button ignores the mouse by its style, and the keyboard by its own guard alone.
      await page.press(acknowledge, "Enter");
      pressed.resolve();
      await expect(page.locator(acknowledge)).toHaveCount(0);
      read.resolve();
      await page.waitForTimeout(500);
      await expect(page.locator(acknowledge)).toHaveCount(0);
      await expect(
        page.locator("[data-slot=outage-acknowledged]")
      ).toBeVisible();
      await expect(page.locator(refusal)).toHaveCount(0);
      expect(presses).toBe(1);
    });
  });
}

test("a refresh of a monitor's page leaves its open menu open, and what is typed in the search", async ({
  page,
}) => {
  await withProblem(page, async (refreshed) => {
    await page.click("[data-slot=pause-monitor]");
    const choice = page.locator("[data-pause='0']");
    await expect(choice).toBeVisible();
    await refreshed();
    await expect(choice).toBeVisible();
    await page.keyboard.press("Escape");

    await page.keyboard.press("Control+k");
    const search = page.locator("[data-slot=palette-input]");
    await search.pressSequentially("ware");
    await refreshed();
    await expect(search).toHaveValue("ware");
    await expect(search).toBeFocused();
  });
});

for (const language of locales) {
  test(`no signal: the refusal outlasts the refreshes and goes with the next press, in ${language}`, async ({
    page,
  }) => {
    await withProblem(
      page,
      async (refreshed) => {
        await page.route("**/_serverFn/**", (route) =>
          route.abort("connectionfailed")
        );
        await page.click(acknowledge);
        await expect(page.locator(refusal)).toBeVisible();
        const said = await page.locator(refusal).innerText();
        const unread = page.waitForEvent("requestfailed", isRead);
        await page.clock.fastForward(minute / 2);
        await unread;
        await expect(page.locator(refusal)).toHaveText(said);
        await page.unroute("**/_serverFn/**");
        await refreshed();
        await refreshed();
        await expect(page.locator(refusal)).toHaveText(said);
        await page.click(acknowledge);
        await expect(page.locator(acknowledge)).toHaveCount(0);
        await expect(page.locator(refusal)).toHaveCount(0);
      },
      language
    );
  });
}

/** A deploy the open tab has not followed: its reads, or those named, answer as another build and fail, a moment after the router calls itself idle. */
async function deployed(page: Page, gone = ""): Promise<void> {
  await page.route("**/_serverFn/**", async (route) => {
    if (!(isRead(route.request()) && route.request().url().includes(gone))) {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    await Bun.sleep(150);
    await route.fulfill({
      headers: { ...response.headers(), "x-raaqeb-build": "next" },
      response,
      status: 500,
    });
  });
}

const openShop = async (page: Page) => {
  await page.getByRole("link", { exact: true, name: "Shop" }).click();
  await expect(page.locator("[data-slot=monitor-summary]")).toBeVisible();
};

// Alone: the page's frame reads itself beside it after an action, and its failure would reload the tab for it.
const listRead = "--readMonitorList";

for (const [situation, before, act, gone] of [
  [
    "the list's refresh",
    () => Promise.resolve(),
    (page) => page.clock.fastForward(minute),
  ],
  [
    "a monitor's page and its refresh",
    openShop,
    (page) => page.clock.fastForward(minute / 2),
  ],
  [
    "the list read again after a pause",
    () => Promise.resolve(),
    (page) => pauseShop(page),
    listRead,
  ],
  [
    "going back to a page seen before",
    openShop,
    async (page) => {
      await page.goBack();
    },
  ],
  [
    "the link of the page on screen",
    () => Promise.resolve(),
    (page) => page.click("a[data-nav=monitors]"),
  ],
] as [
  string,
  (page: Page) => Promise<void>,
  (page: Page) => Promise<void>,
  string?,
][]) {
  test(`${situation}, failed on another build: the tab reloads once`, async ({
    page,
  }) => {
    await withList(page, [monitor("Shop", 1)], async () => {
      await before(page);
      await deployed(page, gone);
      let loads = 0;
      page.on("load", () => {
        loads += 1;
      });
      await act(page);
      await expect.poll(() => loads).toBe(1);
      await hydrated(page);
      await page.clock.fastForward(minute);
      await page.waitForTimeout(500);
      expect(loads).toBe(1);
    });
  });
}

test("after a pause that a deploy followed, the reloaded list shows the monitor paused", async ({
  page,
}) => {
  await withList(page, [monitor("Shop", 1)], async () => {
    await deployed(page, listRead);
    const reloaded = page.waitForEvent("load");
    await pauseShop(page);
    await reloaded;
    await expect(paused(page, "Shop")).toBeVisible();
  });
});

test("a link's read that failed on another build leaves the filter to be typed in, until a click", async ({
  page,
}) => {
  await withList(page, [monitor("Shop", 1)], async () => {
    await deployed(page);
    let loads = 0;
    page.on("load", () => {
      loads += 1;
    });
    const failed = page.waitForResponse(
      (response) => response.status() === 500
    );
    await page.hover("a[data-nav=maintenance]");
    await failed;
    const filter = page.locator("input[name=q]");
    await filter.pressSequentially("shop", { delay: 60 });
    await page.waitForTimeout(500);
    await expect(filter).toHaveValue("shop");
    expect(loads).toBe(0);
    await page.click("a[data-nav=maintenance]");
    await expect.poll(() => loads).toBe(1);
  });
});

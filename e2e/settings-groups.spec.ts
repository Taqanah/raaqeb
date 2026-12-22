// Which settings pages each role opens, by address, and how the pages are
// grouped: on an install of its own with an account of every role.

import type { Page } from "@playwright/test";
import { type Role, roles } from "@/shared/domain/roles.ts";
import { locales } from "@/shared/i18n/locale.ts";
import { expect, expectPath, hydrated, test } from "./support/fixtures.ts";
import { type Install, seedAccount, spawnInstall } from "./support/spawn.ts";

const password = "a password of twelve";
const own = ["account", "sign-in", "api-keys"].map(
  (page) => `/admin/settings/${page}`
);
const install = [
  "",
  "/appearance",
  "/storage",
  "/metrics",
  "/locations",
  "/setup-check",
].map((page) => `/admin/settings${page}`);
const owners = ["single-sign-on", "export"].map(
  (page) => `/admin/settings/${page}`
);

/** The settings pages each role opens; any other sends it to the admin's first page. */
const opened: Readonly<Record<Role, readonly string[]>> = {
  admin: [...own, ...install],
  editor: own,
  owner: [...own, ...install, ...owners],
  responder: own,
  viewer: own,
};

// Playwright hides the scroll bars; here they take their space.
test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

let served: Install | undefined;
let origin = "";
test.beforeAll(async () => {
  served = await spawnInstall({
    account: true,
    language: "en",
    records: async (storage) => {
      for (const role of roles) {
        // biome-ignore lint/performance/noAwaitInLoops: one account after another in one database
        await seedAccount(storage, {
          email: `${role}@example.com`,
          name: role,
          password,
          role,
        });
      }
    },
  });
  ({ origin } = served);
});
test.afterAll(async () => {
  await served?.stop();
});

async function signIn(page: Page, role: Role): Promise<void> {
  await page.goto(`${origin}/sign-in`);
  await page.fill("input[name=email]", `${role}@example.com`);
  await page.fill("input[name=password]", password);
  await page.click("form button[type=submit]");
  await expectPath(page, "/admin/monitors");
}

for (const role of roles) {
  test(`the ${role} opens the settings pages of its role and is sent to the monitors from any other`, async ({
    page,
  }) => {
    await signIn(page, role);
    const landed: string[] = [];
    for (const path of opened.owner) {
      // biome-ignore lint/performance/noAwaitInLoops: one page after another in one tab
      await page.goto(`${origin}${path}`, { waitUntil: "networkidle" });
      if (new URL(page.url()).pathname === path) {
        landed.push(path);
      } else {
        await expectPath(page, "/admin/monitors");
      }
    }
    expect(landed).toEqual(
      opened.owner.filter((path) => opened[role].includes(path))
    );
  });
}

for (const role of roles) {
  test(`the ${role} is listed on a phone, under each group, the settings pages of its role alone`, async ({
    page,
  }) => {
    await signIn(page, role);
    await page.setViewportSize({ height: 844, width: 390 });
    await page.goto(`${origin}/admin/settings/account`);
    const menu = page.locator("[data-slot=settings-menu]");
    await menu.locator("summary").click();
    const listed = await menu
      .locator("[data-slot=settings-menu-group]")
      .evaluateAll((groups) =>
        groups.map((group) =>
          [...group.querySelectorAll("a")].map((link) =>
            link.getAttribute("href")
          )
        )
      );
    const installWide = opened[role].filter((path) => !own.includes(path));
    expect(listed.map((group) => group.toSorted())).toEqual(
      [own, installWide]
        .filter((group) => group.length > 0)
        .map((group) => group.toSorted())
    );
    await menu.locator("a[href='/admin/settings/api-keys']").click();
    await expectPath(page, "/admin/settings/api-keys");
    await expect(menu).not.toHaveAttribute("open");
  });
}

test("a settings page picked on a phone before the page's scripts run opens", async ({
  page,
}) => {
  await signIn(page, "owner");
  await page.setViewportSize({ height: 844, width: 390 });
  await page.route("**/*.js", () => undefined);
  // The frame's own goto: the harness's page.goto waits for hydration, which the held scripts never allow.
  await page.mainFrame().goto(`${origin}/admin/settings`, {
    waitUntil: "commit",
  });
  await page.click("[data-slot=settings-menu] summary");
  await page.click(
    "[data-slot=settings-menu] a[href='/admin/settings/storage']",
    { noWaitAfter: true }
  );
  await expect
    .poll(() => new URL(page.url()).pathname)
    .toBe("/admin/settings/storage");
});

/** What the frame shows at each look in the window as it stands, "row" or "list", with a fault named where it is not one of them, whole. */
function layoutsAtEveryLook(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const { dataset } = document.documentElement;
    const find = (slot: string) =>
      document.querySelector<HTMLElement>(`[data-slot=${slot}]`);
    const groups = find("settings-groups");
    const row = find("settings-pages");
    const list = find("settings-menu");
    const card = find("card");
    const frame = row?.parentElement;
    if (!(row && list && card && frame)) {
      throw new Error("the settings frame is not on the page");
    }
    const shown = (element: HTMLElement | null) =>
      element !== null && element.getClientRects().length > 0;
    return ["small", "medium", "large"].flatMap((fontSize) =>
      ["compact", "comfortable", "spacious"].map((density) => {
        Object.assign(dataset, { density, fontSize });
        const tabs = [...row.querySelectorAll("a")].map((tab) =>
          tab.getBoundingClientRect()
        );
        const box = frame.getBoundingClientRect();
        const padding = Number.parseFloat(getComputedStyle(frame).paddingLeft);
        const { clientWidth, scrollWidth } = document.documentElement;
        const faults = [
          shown(row) === shown(list) && "both or neither shown",
          shown(row) !== shown(groups) && groups && "a switch without its row",
          new Set(tabs.map((tab) => tab.top)).size > 1 && "two rows",
          shown(row) &&
            tabs.some(
              (tab) =>
                tab.left < box.left + padding || tab.right > box.right - padding
            ) &&
            "a tab outside the page",
          scrollWidth > clientWidth && "a sideways scroll",
        ].filter(Boolean);
        // The height above the page's own card, which both layouts share.
        const above = Math.round(card.getBoundingClientRect().top - box.top);
        return `${fontSize} ${density} ${above}: ${faults.join(", ") || (shown(row) ? "row" : "list")}`;
      })
    );
  });
}

/** The end of what a look shows, after its name and its height. */
function outcome(look: string): string {
  return look.split(": ")[1] ?? "";
}

/** Every width from a wide desktop to a tablet, with what the frame shows at each look. */
async function sweep(page: Page): Promise<Record<number, string[]>> {
  const seen: Record<number, string[]> = {};
  for (let width = 1280; width >= 640; width -= 8) {
    // biome-ignore lint/performance/noAwaitInLoops: one width after another in one tab
    await page.setViewportSize({ height: 640, width });
    seen[width] = await layoutsAtEveryLook(page);
  }
  return seen;
}

// One role for each number of tabs: eight, six and three.
for (const role of ["owner", "admin", "viewer"] as const) {
  for (const locale of locales) {
    for (const sidebar of ["open", "closed"]) {
      test(`the ${role} sees one row or the list at every width and look in ${locale}, sidebar ${sidebar}`, async ({
        context,
        page,
      }) => {
        await signIn(page, role);
        await page.setViewportSize({ height: 640, width: 1280 });
        await context.addCookies([
          {
            name: "sidebar_state",
            url: origin,
            value: String(sidebar === "open"),
          },
        ]);
        let release = (): void => undefined;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        await page.route("**/*.js", async (route) => {
          await held;
          await route.continue();
        });
        const path = role === "viewer" ? own[0] : install[0];
        await page
          .mainFrame()
          .goto(`${origin}${path}?locale=${locale}`, { waitUntil: "commit" });
        await expect(page.locator(`html[lang=${locale}]`)).toHaveCount(1);
        await page.locator("[data-slot=card]").first().waitFor();
        // A look is read as soon as it is set, so nothing may still be on its way to it.
        await page.evaluate(async () => {
          await document.fonts.ready;
          const still = new CSSStyleSheet();
          still.replaceSync("*{transition:none!important}");
          document.adoptedStyleSheets.push(still);
        });
        // The scroll bar takes space, as on Windows and Linux.
        expect(
          await page.evaluate(
            () => window.innerWidth - document.documentElement.clientWidth
          )
        ).toBeGreaterThan(0);

        const before = await sweep(page);
        const looks = Object.values(before).flat();
        expect(
          looks.filter((look) => !["row", "list"].includes(outcome(look)))
        ).toEqual([]);
        // Nine looks, each with one height above the page's card whichever layout shows.
        expect(new Set(looks.map((look) => look.split(": ")[0])).size).toBe(9);
        expect(before[1280]?.every((look) => outcome(look) === "row")).toBe(
          true
        );
        expect(before[640]?.every((look) => outcome(look) === "list")).toBe(
          true
        );

        release();
        await hydrated(page);
        expect(await sweep(page)).toEqual(before);
      });
    }
  }
}

// A browser set to a minimum font size enlarges the words, which the stylesheet's width cannot know.
for (const [locale, minimum, width] of [
  ["en", 18, 1160],
  ["ar", 20, 1024],
] as const) {
  test(`every tab stays on the page in ${locale} when the browser forces a ${minimum} px minimum font size`, async ({
    playwright,
  }) => {
    const browser = await playwright.chromium.launch({
      args: [`--blink-settings=minimumFontSize=${minimum}`],
      ignoreDefaultArgs: ["--hide-scrollbars"],
    });
    try {
      const page = await browser.newPage({ viewport: { height: 800, width } });
      const signedIn = await page.request.post(
        `${origin}/api/auth/sign-in/email`,
        { data: { email: "owner@example.com", password }, headers: { origin } }
      );
      expect(signedIn.status()).toBe(200);
      await page.goto(`${origin}/admin/settings?locale=${locale}`);
      const row = page.locator("[data-slot=settings-pages]");
      await expect(row).toBeVisible();
      expect(
        await row
          .locator("a")
          .first()
          .evaluate((tab) => Number.parseFloat(getComputedStyle(tab).fontSize))
      ).toBe(minimum);
      expect(
        await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth
        )
      ).toBe(0);
    } finally {
      await browser.close();
    }
  });
}

test("a list left open gives way whole to the row as the window widens", async ({
  page,
}) => {
  await signIn(page, "owner");
  await page.setViewportSize({ height: 1280, width: 800 });
  await page.goto(`${origin}/admin/settings`);
  await page.click("[data-slot=settings-menu] summary");
  await page.setViewportSize({ height: 800, width: 1280 });
  await expect(page.locator("[data-slot=settings-pages]")).toBeVisible();
  await expect(page.locator("[data-slot=settings-menu]")).toBeHidden();
});

test("the group switch leads an owner from the install's settings to their own and back", async ({
  page,
}) => {
  await signIn(page, "owner");
  await page.setViewportSize({ height: 800, width: 1280 });
  await page.goto(`${origin}/admin/settings/no-such-page`);
  // One page is current for a screen reader, and none at an address no page has.
  const current = page.locator(
    "[data-slot=page] nav [aria-current=page]:visible"
  );
  await expect(current).toHaveCount(0);
  const mine = page.locator(
    "[data-slot=settings-groups] a[href='/admin/settings/account']"
  );
  await mine.press("Enter");
  await expectPath(page, "/admin/settings/account");
  await expect(mine).toBeFocused();
  await expect(page.locator("[data-slot=settings-pages] a")).toHaveCount(
    own.length
  );
  await expect(current).toHaveAttribute("href", "/admin/settings/account");
  await page.click("[data-slot=settings-groups] a[href='/admin/settings']");
  await expectPath(page, "/admin/settings");
  await expect(current).toHaveAttribute("href", "/admin/settings");
  await page.click(
    "[data-slot=settings-pages] a[href='/admin/settings/storage']"
  );
  await expect(current).toHaveAttribute("href", "/admin/settings/storage");
});

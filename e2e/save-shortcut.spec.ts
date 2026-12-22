// Ctrl+S on the admin's forms: it saves what the operator sees and typed, and never sends
// anything to people outside the admin. On an install of its own, since every test here writes a record.
import type { Page } from "@playwright/test";
import { createWindow } from "@/server/maintenance/maintenance.ts";
import { createSeries } from "@/server/maintenance/series.ts";
import { expect, expectPath, test } from "./support/fixtures.ts";
import { operatorEmail, operatorPassword } from "./support/servers.ts";
import { type Install, spawnInstall } from "./support/spawn.ts";

let install: Install | undefined;
const ids = { component: "", incident: "", series: "", window: "" };

test.beforeAll(async () => {
  const now = Date.now();
  install = await spawnInstall({
    account: true,
    language: "en",
    records: async (storage) => {
      const component = await storage.components.create({
        description: undefined,
        monitorIds: [],
        name: { en: "Website" },
        status: "operational",
      });
      const incident = await storage.incidents.create(
        { impact: "minor", title: { en: "Slow checkout" } },
        {
          author: "operator",
          message: { en: "Looking into it." },
          stage: "investigating",
          statuses: [
            { componentId: component.id, status: "degraded_performance" },
          ],
        }
      );
      const planned = {
        componentIds: [component.id],
        message: {},
        title: { en: "Disk swap" },
      };
      const made = await createWindow(
        storage,
        {
          ...planned,
          endsAt: now + 50 * 3_600_000,
          startsAt: now + 48 * 3_600_000,
        },
        now
      );
      const repeated = await createSeries(
        storage,
        {
          ...planned,
          recurrence: {
            days: { repeat: "weekly", weekdays: [2, 4] },
            minutes: 120,
            time: "14:00",
            timeZone: "UTC",
          },
        },
        now
      );
      if (!(made.ok && repeated.ok)) {
        throw new Error("the maintenance records were refused");
      }
      ids.component = component.id;
      ids.incident = incident.id;
      ids.series = repeated.series.id;
      ids.window = made.window.id;
    },
  });
});

test.afterAll(async () => {
  await install?.stop();
});

/** Signs in and opens the page; answers how many writes it has sent since. */
async function open(page: Page, path: string): Promise<() => number> {
  const origin = install?.origin ?? "";
  await page.goto(`${origin}/sign-in`);
  await page.fill("input[name=email]", operatorEmail);
  await page.fill("input[name=password]", operatorPassword);
  await page.click("form button[type=submit]");
  await expectPath(page, "/admin/monitors");
  await page.goto(`${origin}${path}`);
  let writes = 0;
  page.on("request", (request) => {
    if (request.method() === "POST") {
      writes += 1;
    }
  });
  return () => writes;
}

const publishing: readonly {
  readonly field: string;
  readonly path: () => string;
  readonly save: string;
  readonly what: string;
}[] = [
  {
    field: "[data-slot=new-incident-form] input[name=title-en]",
    path: () => "/admin/incidents/new",
    save: "create-incident",
    what: "a new incident",
  },
  {
    field: "[data-slot=incident-update-form] textarea[name=message-en]",
    path: () => `/admin/incidents/${ids.incident}`,
    save: "post-update",
    what: "an incident update",
  },
  {
    field: "input[name=title-en]",
    path: () => "/admin/maintenance/new",
    save: "create-window",
    what: "a new maintenance window",
  },
  {
    field: "[data-slot=window-form] input[name=title-en]",
    path: () => `/admin/maintenance/${ids.window}`,
    save: "save-window",
    what: "a maintenance window's edit",
  },
  {
    field: "[data-slot=series-form] input[name=title-en]",
    path: () => `/admin/maintenance/series/${ids.series}`,
    save: "save-series",
    what: "a maintenance series' edit",
  },
  {
    field: "[data-slot=email-form] input[name=email]",
    path: () => "/admin/settings/account",
    save: "change-email",
    what: "an account's email change",
  },
];

for (const { field, path, save, what } of publishing) {
  test(`${what}: Ctrl+S sends nothing, in its form or out of it, and its button still does`, async ({
    page,
  }) => {
    const writes = await open(page, path());
    const button = page.locator(`[data-slot=${save}]`);
    if (path().endsWith("/new")) {
      await page.click(`[data-component="${ids.component}"] [role=checkbox]`);
      if (save === "create-incident") {
        await page.fill("textarea[name=message-en]", "Looking into it.");
      }
    }
    if (save === "change-email") {
      // Refused by the server, so the account keeps the address the other tests sign in with.
      await page.fill(
        "[data-slot=email-form] input[name=currentPassword]",
        "not the password"
      );
    }
    // The email field's own check would stop any other text before it is sent.
    await page.fill(field, `${save}@example.com`);
    await expect(button).not.toHaveAttribute("aria-disabled", "true");
    await page.keyboard.press("Control+s");
    await page.locator(field).blur();
    await page.keyboard.press("Control+s");
    await expect(
      page.locator("[data-slot=save-outcome][data-state=unsaved]")
    ).toBeVisible();
    expect(writes()).toBe(0);
    await button.click();
    await expect.poll(writes).toBe(1);
  });
}

test("a dialog open over a half-typed form: Ctrl+S saves nothing until it is closed", async ({
  page,
}) => {
  const writes = await open(page, `/admin/components/${ids.component}`);
  await page.fill("input[name=name-en]", "Websi");
  await page.click("[data-slot=delete-component]");
  const dialog = page.locator("[role=alertdialog]");
  await expect(dialog).toBeVisible();
  await page.mouse.click(5, 5);
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Control+s");
  await expect(
    page.locator("[data-slot=save-outcome][data-state=unsaved]")
  ).toBeVisible();
  expect(writes()).toBe(0);
  await dialog.locator("button").first().click();
  await expect(page.locator("[data-slot$=-overlay]")).toHaveCount(0);
  await page.keyboard.press("Control+s");
  await expect(
    page.locator("[data-slot=save-outcome][data-state=saved]")
  ).toBeVisible();
});

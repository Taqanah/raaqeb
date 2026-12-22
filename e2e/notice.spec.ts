// The notice that says a record was made, on the page that opens after it: where it stands beside
// the form's Save, and when it goes. Each language on an install of its own.
import type { Page } from "@playwright/test";
import { createComponent } from "@/server/pages/components.ts";
import { monitorEventKinds } from "@/shared/schemas/monitor.ts";
import { reasons } from "@/shared/schemas/reason.ts";
import { expect, expectPath, test } from "./support/fixtures.ts";
import { operatorEmail, operatorPassword } from "./support/servers.ts";
import { type Install, spawnInstall } from "./support/spawn.ts";

const toast = "[data-slot=toast]";
const create = "[data-slot=create-window]";
/** Past the five seconds a notice stays, short of twice that. */
const pastItsTime = 6000;

for (const language of ["ar", "en"] as const) {
  test.describe(`the notice after a maintenance window is made, in ${language}`, () => {
    let install: Install;
    test.beforeAll(async () => {
      install = await spawnInstall({
        account: true,
        language,
        records: async (storage) => {
          await createComponent(storage, {
            description: undefined,
            monitorIds: [],
            name: { [language]: "API" },
            status: "operational",
          });
          for (const name of ["Backup", "Report"]) {
            // biome-ignore lint/performance/noAwaitInLoops: one record after the other
            const monitor = await storage.monitors.create({
              channels: [],
              config: {
                schedule: { everyMs: 3_600_000, kind: "every" },
                type: "heartbeat",
              },
              events: [...monitorEventKinds],
              intervalMs: 60_000,
              name,
              retries: 0,
              tags: [],
              timeoutMs: 10_000,
            });
            await storage.outages.open(
              monitor.id,
              Date.now(),
              reasons.heartbeat_failed
            );
          }
        },
      });
    });
    test.afterAll(() => install.stop());

    async function signIn(page: Page): Promise<void> {
      await page.goto(`${install.origin}/sign-in`);
      await page.fill("input[name=email]", operatorEmail);
      await page.fill("input[name=password]", operatorPassword);
      await page.click("form button[type=submit]");
      await expectPath(page, "/admin/monitors");
    }

    /** Signs in and fills a window's form, all but its button. */
    async function fillWindow(page: Page): Promise<void> {
      await page.clock.install();
      await signIn(page);
      await page.goto(`${install.origin}/admin/maintenance/new`);
      await page.fill(`input[name=title-${language}]`, "Disk swap");
      await page.locator("[data-slot=window-component] label").click();
    }

    for (const [width, height] of [
      [1280, 720],
      [390, 844],
    ] as const) {
      test(`a page scrolled to its end at ${width} by ${height}: Save is clear of the notice`, async ({
        page,
      }) => {
        await page.setViewportSize({ height, width });
        await fillWindow(page);
        await page.click(create);
        const save = page.locator("[data-slot=save-window]");
        await expect(save).toBeAttached();
        await page.evaluate(() =>
          window.scrollTo(0, document.body.scrollHeight)
        );
        await expect(save).toBeInViewport({ ratio: 1 });
        const notice = await page.locator(toast).boundingBox();
        const button = await save.boundingBox();
        if (!(notice && button)) {
          throw new Error("the notice or Save is not on the page");
        }
        const apart =
          notice.y + notice.height <= button.y ||
          button.y + button.height <= notice.y ||
          notice.x + notice.width <= button.x ||
          button.x + button.width <= notice.x;
        expect({ apart, button, notice }).toMatchObject({ apart: true });
      });
    }

    test("a pointer left where it pressed: the notice goes on time", async ({
      page,
    }) => {
      await page.setViewportSize({ height: 720, width: 1280 });
      await fillWindow(page);
      await page.click(create);
      await expect(page.locator(toast)).toBeVisible();
      await page.clock.fastForward(pastItsTime);
      await expect(page.locator(toast)).toHaveCount(0);
    });

    test("a pointer over the notice: moved onto it, it holds the notice, and at rest under it, it does not", async ({
      page,
    }) => {
      await page.setViewportSize({ height: 720, width: 1280 });
      await fillWindow(page);
      await page.click(create);
      const box = await page.locator(toast).boundingBox();
      if (!box) {
        throw new Error("the notice is not on the page");
      }
      const at = [box.x + box.width / 2, box.y + box.height / 2] as const;
      await page.mouse.move(at[0] - 5, at[1]);
      await page.mouse.move(...at);
      await page.clock.fastForward(pastItsTime);
      await expect(page.locator(toast)).toBeVisible();

      // Enter makes the next window, so the pointer rests where its notice opens.
      await page.goto(`${install.origin}/admin/maintenance/new`);
      await page.locator("[data-slot=window-component] label").click();
      await page.fill(`input[name=title-${language}]`, "Disk swap again");
      await page.mouse.move(...at);
      await page.press(`input[name=title-${language}]`, "Enter");
      await expect(page.locator(toast)).toBeVisible();
      await expect(page.locator("[data-slot=save-window]")).toBeAttached();
      await page.clock.fastForward(pastItsTime);
      await expect(page.locator(toast)).toHaveCount(0);
    });

    test("two outages acknowledged in a row on a phone: only the last notice shows, whole", async ({
      page,
    }) => {
      await page.setViewportSize({ height: 844, width: 390 });
      await signIn(page);
      const menu = (name: string) =>
        page
          .locator("[data-monitor]", { hasText: name })
          .locator("[data-slot=monitor-menu]");
      await menu("Backup").click();
      await page.click("[data-action=acknowledge]");
      // Held open under the pointer, while the keyboard acknowledges the other.
      await page.hover(toast);
      await menu("Report").press("Enter");
      await page.press("[data-action=acknowledge]", "Enter");
      await expect(page.locator(toast)).toHaveCount(2);
      const shown = page.locator(toast).filter({ visible: true });
      await expect(shown).toHaveCount(1);
      await expect(shown).toBeInViewport({ ratio: 1 });
    });

    test("F6 with a notice on screen: the focus ring goes round the notice", async ({
      page,
    }) => {
      await fillWindow(page);
      await page.click(create);
      await expect(page.locator("[data-slot=save-window]")).toBeAttached();
      await page.keyboard.press("F6");
      await expect(page.locator("[data-slot=toasts]")).toBeFocused();
      const ringed = await page
        .locator("[data-slot=toasts], [data-slot=toasts] *")
        .evaluateAll((all) =>
          all
            .filter((each) => getComputedStyle(each).outlineStyle !== "none")
            .map((each) => each.getAttribute("data-slot"))
        );
      expect(ringed).toEqual(["toast"]);
    });
  });
}

/**
 * The operator's steps the status page specs share, each through the
 * admin's screens on the English install: sign in, add a component set by
 * hand, and publish a page of the spec's own that shows it. A spec that
 * writes to its own page never touches the seeded ones other specs read.
 */
import type { Page } from "@playwright/test";
import type { Locale } from "@/shared/i18n/locale.ts";
import { expect, expectPath } from "./fixtures.ts";
import { englishOrigin, operatorEmail, operatorPassword } from "./servers.ts";

/** A value no other run of the suite shares, for names and slugs. */
export const runId = (): string =>
  `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export async function signIn(page: Page): Promise<void> {
  await page.goto(`${englishOrigin}/sign-in`);
  await page.fill("input[name=email]", operatorEmail);
  await page.fill("input[name=password]", operatorPassword);
  await page.click("form button[type=submit]");
  await expectPath(page, "/admin/monitors");
}

/** The id at the end of the path, once the path is a record's. */
export async function idOf(page: Page, pattern: RegExp): Promise<string> {
  await expect.poll(() => new URL(page.url()).pathname).toMatch(pattern);
  return new URL(page.url()).pathname.split("/").at(-1) ?? "";
}

const componentPath = /^\/admin\/components\/[0-9a-f-]{36}$/;
const pagePath = /^\/admin\/pages\/[0-9a-f-]{36}$/;

/** A component linked to no monitor, at the status set by hand; its id. */
export async function handComponent(
  page: Page,
  name: string,
  level = "operational"
): Promise<string> {
  await page.goto(`${englishOrigin}/admin/components/new`);
  await page.fill("input[name=name-en]", name);
  await page.click(
    `[data-slot=component-hand-status] [role=radio][data-value=${level}]`
  );
  await page.click("[data-slot=save-component]");
  return await idOf(page, componentPath);
}

/** A new page at `/status/<slug>`, English unless `locale` says otherwise, showing the components in order, published; its id. The editor stays open on it. */
export async function publishedPage(
  page: Page,
  slug: string,
  componentIds: readonly string[],
  locale: Locale = "en"
): Promise<string> {
  await page.goto(`${englishOrigin}/admin/pages/new`);
  await page.fill("input[name=title]", `Page ${slug}`);
  await page.fill("input[name=slug]", slug);
  await page.click(`[data-name=locale] [role=radio][data-value=${locale}]`);
  await page.click("[data-slot=new-page-form] button[type=submit]");
  const id = await idOf(page, pagePath);
  for (const componentId of componentIds) {
    // biome-ignore lint/performance/noAwaitInLoops: each pick changes the select the next one uses
    await page.selectOption("select[name=add-component]", componentId);
  }
  await page.click("label[for=published]");
  await savePage(page);
  return id;
}

/** Opens the form's Advanced section, which is closed while its options are at their defaults. */
export async function openAdvanced(page: Page): Promise<void> {
  const section = page.locator("[data-slot=advanced]");
  await expect(section).not.toHaveAttribute("open");
  await section.locator("> summary").click();
  await expect(section).toHaveAttribute("open");
}

/** Saves the page editor and waits for the saved outcome. */
export async function savePage(page: Page): Promise<void> {
  await page.click("[data-slot=save-page]");
  await expect(
    page.locator("[data-slot=save-outcome][data-state=saved]")
  ).toBeVisible();
}

/** Waits until `read` answers `expected`: an address a stranger was answered before may answer its stale entry, as it was, while that entry refreshes. */
export async function afterRefresh<T>(
  read: () => Promise<T>,
  expected: T
): Promise<void> {
  await expect.poll(read, { timeout: 20_000 }).toEqual(expected);
}

/** The minute a time reads on the operator's clock, as a datetime-local field takes it. */
export function wallTime(ms: number, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-u-nu-latn-ca-gregory", {
      day: "2-digit",
      hour: "2-digit",
      hourCycle: "h23",
      minute: "2-digit",
      month: "2-digit",
      timeZone,
      year: "numeric",
    })
      .formatToParts(ms)
      .map((part) => [part.type, part.value])
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

/**
 * The start of a window from now, as the field takes it: this minute, or the
 * next one in a minute's last ten seconds, since the server would read this
 * minute as past by the time the form reaches it. The scheduler then starts
 * the window at its first tick in that minute, which the caller waits for.
 */
export function startingNow(timeZone: string): string {
  const now = Date.now();
  return wallTime(
    new Date(now).getSeconds() > 50 ? now + 60_000 : now,
    timeZone
  );
}

/** Sets a window's start or end to a wall time `yyyy-mm-ddThh:mm` as the operator does: the date, then the hour, the half of the day on a 12-hour clock, and the minute. */
export async function fillTime(
  page: Page,
  name: "ends" | "starts",
  wall: string
): Promise<void> {
  await page.fill(`input[name=${name}-date]`, wall.slice(0, 10));
  const hour = Number(wall.slice(11, 13));
  const period = page.locator(`[data-name=${name}-period]`);
  const twelve = (await period.count()) > 0;
  await page.selectOption(
    `select[name=${name}-hour]`,
    String(twelve ? hour % 12 || 12 : hour)
  );
  if (twelve) {
    await period
      .locator(`[role=radio][data-value=${hour >= 12 ? "pm" : "am"}]`)
      .click();
  }
  await page.selectOption(
    `select[name=${name}-minute]`,
    String(Number(wall.slice(14, 16)))
  );
}

/** A window's start or end as its field holds it, `yyyy-mm-ddThh:mm`. */
export async function timeOf(
  page: Page,
  name: "ends" | "starts"
): Promise<string> {
  return (
    (await page
      .locator(`fieldset[aria-labelledby=${name}-label]`)
      .getAttribute("data-value")) ?? ""
  );
}

/** Every control of the page's form that can be used, by its slot, name or label: a closed section's too. */
export function usableControls(page: Page): Promise<string[]> {
  return page
    .locator("form")
    .evaluate((form) =>
      [
        ...form.querySelectorAll(
          "input, select, textarea, button, [role=radio], [role=switch], [role=checkbox]"
        ),
      ]
        .filter(
          (each) =>
            !(
              each.matches(":disabled, [type=hidden]") ||
              each.getAttribute("aria-disabled") === "true"
            )
        )
        .map(
          (each) =>
            each.getAttribute("data-slot") ??
            each.getAttribute("name") ??
            each.getAttribute("aria-label") ??
            each.outerHTML.slice(0, 80)
        )
    );
}

/** Expects the form's searchable picker, which nobody may use, to look so in both themes: half faded, as a native select is. */
export async function expectGreyedPicker(page: Page): Promise<void> {
  const picker = page.locator("form [data-slot$=-picker]");
  await expect(picker).toBeDisabled();
  for (const colorScheme of ["light", "dark"] as const) {
    // biome-ignore lint/performance/noAwaitInLoops: one theme after another in one tab
    await page.emulateMedia({ colorScheme });
    await expect(picker).toHaveCSS("opacity", "0.5");
  }
  await page.emulateMedia({ colorScheme: null });
}

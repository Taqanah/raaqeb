import { expect, type Page } from "@playwright/test";

/** Chooses a new channel's type in its picker, once the form is on screen. */
export async function chooseChannelType(
  page: Page,
  type: string
): Promise<void> {
  await page.click("[data-slot=channel-type-picker]");
  await page.click(`[role=option][data-value=${type}]`);
  await expect(page.locator("[role=option]")).toHaveCount(0);
}

// The API keys page on an install of its own: the operator makes a key,
// sees it once, calls the management API with it, and revokes it.

import type { Page } from "@playwright/test";
import { expect, expectPath, test } from "./support/fixtures.ts";
import { operatorEmail, operatorPassword } from "./support/servers.ts";
import { type Install, spawnInstall } from "./support/spawn.ts";

let install: Install;

test.beforeAll(async () => {
  install = await spawnInstall({ account: true, language: "en" });
});

test.afterAll(async () => {
  await install.stop();
});

async function signIn(page: Page): Promise<void> {
  await page.goto(`${install.origin}/sign-in`);
  await page.fill("input[name=email]", operatorEmail);
  await page.fill("input[name=password]", operatorPassword);
  await page.click("form button[type=submit]");
  await expectPath(page, "/admin/monitors");
}

const list = (secret: string) =>
  fetch(`${install.origin}/api/v1/monitors`, {
    headers: { authorization: `Bearer ${secret}` },
  });

const secretShape = /^rqk_/;
const componentPath = /^\/admin\/components\/[0-9a-f-]{36}$/;
const incidentPath = /^\/admin\/incidents\/[0-9a-f-]{36}$/;

test("an operator makes a key, sees it once, calls the API with it, and revokes it", async ({
  page,
}) => {
  await signIn(page);
  await page.goto(`${install.origin}/admin/settings/api-keys`);
  await page.fill("[data-slot=api-key-form] input[name=name]", "Deploy job");
  await page.selectOption("[data-slot=api-key-form] select[name=role]", {
    value: "viewer",
  });
  await page.selectOption(
    "[data-slot=api-key-form] select[name=expiresInDays]",
    { value: "30" }
  );
  await page.click("[data-slot=api-key-create]");
  const shown = page.locator("[data-slot=api-key-secret]");
  await expect(shown).toHaveCount(1);
  const secret = (await shown.textContent()) ?? "";
  expect(secret).toMatch(secretShape);

  const answered = await list(secret);
  expect(answered.status).toBe(200);
  expect(await answered.json()).toMatchObject({ items: [], total: 0 });

  await page.click("[data-slot=api-key-done]");
  await expect(page.locator("[data-slot=api-key-secret]")).toHaveCount(0);
  const row = page.locator("[data-slot=own-keys] [data-slot=api-key]");
  await expect(row).toHaveCount(1);
  await expect(row).toContainText("Deploy job");
  // The operator's own key is not listed again among the other accounts'.
  await expect(page.locator("[data-slot=others-keys]")).toHaveCount(1);
  await expect(
    page.locator("[data-slot=others-keys] [data-slot=api-key]")
  ).toHaveCount(0);
  await page.reload();
  await expect(page.locator("body")).not.toContainText(secret);
  // The call above is its last use, shown with the address it came from.
  await expect(row.locator("[data-slot=api-key-last-used]")).toHaveCount(1);

  await row.locator("[data-slot=api-key-revoke]").click();
  await page.click("[data-slot=api-key-revoke-confirm]");
  await expect(row).toHaveCount(0);
  expect((await list(secret)).status).toBe(401);
});

test("an agent's key: its link opens the incident's form filled in, and a person publishes it", async ({
  page,
}) => {
  await signIn(page);
  await page.goto(`${install.origin}/admin/components/new`);
  await page.fill("input[name=name-en]", "Checkout");
  await page.click("[data-slot=save-component]");
  await expect.poll(() => new URL(page.url()).pathname).toMatch(componentPath);
  const componentId = new URL(page.url()).pathname.split("/").at(-1);

  await page.goto(`${install.origin}/admin/settings/api-keys`);
  await page.fill("[data-slot=api-key-form] input[name=name]", "Coding agent");
  await page.selectOption("[data-slot=api-key-form] select[name=role]", {
    value: "editor",
  });
  await page.click("[data-slot=api-key-agent]");
  await page.click("[data-slot=api-key-create]");
  const secret =
    (await page.locator("[data-slot=api-key-secret]").textContent()) ?? "";
  const call = async (path: string, body: object) => {
    const response = await fetch(`${install.origin}/api/v1/${path}`, {
      body: JSON.stringify(body),
      headers: { authorization: `Bearer ${secret}` },
      method: "POST",
    });
    expect(response.status).toBe(403);
    const { link, reason } = await response.json();
    expect(reason).toBe("person_required");
    // The install's stored address may not be the one this browser reaches it at.
    const { hash, pathname } = new URL(link);
    return `${install.origin}${pathname}${hash}`;
  };
  const statuses = [{ componentId, status: "partial_outage" }];
  const beganAt = Date.now() - 3 * 86_400_000;
  const beganDate = new Date(beganAt).toISOString().slice(0, 10);
  const opening = await call("incidents", {
    beganAt,
    impact: "critical",
    message: { en: "Card payments fail." },
    notify: false,
    stage: "identified",
    statuses,
    title: { en: "Checkout failing" },
  });

  await page.goto(opening);
  await expect(page.locator("[data-slot=incident-drafted]")).toBeVisible();
  await expect(page.locator("input[name=title-en]")).toHaveValue(
    "Checkout failing"
  );
  await expect(page.locator("textarea[name=message-en]")).toHaveValue(
    "Card payments fail."
  );
  await expect(page.locator("[data-slot=incident-notify]")).toHaveAttribute(
    "aria-checked",
    "false"
  );
  const began = page.locator("input[name=began-date]");
  await expect(began).toHaveValue(beganDate);
  // Taken out of the address, so a reload starts the form afresh.
  expect(new URL(page.url()).hash).toBe("");
  // The impact is the agent's choice, which a changed component leaves as it is.
  await page.click(
    "[data-slot=incident-component-status] [role=radio][data-value=degraded_performance]"
  );
  await page.click("[data-slot=create-incident]");
  await expect.poll(() => new URL(page.url()).pathname).toMatch(incidentPath);
  await expect(
    page.locator("[data-slot=incident-summary] [data-slot=incident-impact]")
  ).toHaveAttribute("data-impact", "critical");
  await expect(began).toHaveValue(beganDate);
  const id = new URL(page.url()).pathname.split("/").at(-1);
  await expect(page.locator("[data-slot=incident-update]")).toHaveCount(1);

  const updating = await call(`incidents/${id}/updates`, {
    keep: true,
    message: { en: "Payments work again." },
    stage: "resolved",
  });
  await page.goto("about:blank");
  await page.goto(updating);
  await expect(page.locator("[data-slot=incident-drafted]")).toBeVisible();
  await expect(page.locator("textarea[name=message-en]")).toHaveValue(
    "Payments work again."
  );
  await page.click("[data-slot=post-update]");
  await expect(page.locator("[data-slot=incident-update]")).toHaveCount(2);

  // Named twice, a component has the status the form shows once it is published.
  const twice = await call("incidents", {
    impact: "minor",
    message: { en: "Payments are slow." },
    notify: false,
    stage: "investigating",
    statuses: [
      { componentId, status: "degraded_performance" },
      { componentId, status: "major_outage" },
    ],
    title: { en: "Slow checkout" },
  });
  await page.goto("about:blank");
  await page.goto(twice);
  const shown = await page
    .locator("[data-slot=incident-component-status] [aria-checked=true]")
    .getAttribute("data-value");
  await page.click("[data-slot=create-incident]");
  await expect.poll(() => new URL(page.url()).pathname).toMatch(incidentPath);
  const published = await fetch(
    `${install.origin}/api/v1/incidents/${new URL(page.url()).pathname.split("/").at(-1)}`,
    { headers: { authorization: `Bearer ${secret}` } }
  );
  expect((await published.json()).updates[0].statuses).toMatchObject([
    { componentId, status: shown },
  ]);

  const noClockHasIt = {
    beganAt: 8.7e15,
    impact: "minor",
    message: { en: "Slow." },
    stage: "investigating",
    statuses,
    title: { en: "Slow checkout" },
  };
  for (const draft of ["{", JSON.stringify(noClockHasIt)]) {
    // biome-ignore lint/performance/noAwaitInLoops: one link after another in one tab
    await page.goto("about:blank");
    await page.goto(
      `${install.origin}/admin/incidents/new#draft=${encodeURIComponent(draft)}`
    );
    await expect(page.locator("[data-slot=incident-drafted]")).toHaveText(
      "This link is not valid or has expired. Ask for a new one."
    );
    await expect(page.locator("input[name=title-en]")).toHaveValue("");
  }
});

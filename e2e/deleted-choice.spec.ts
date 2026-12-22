// A record chosen in a form and deleted elsewhere before Save, on an install of its own: each form
// refuses the save, names the record, takes it out, keeps the rest, and saves at the next press.

import type { Page } from "@playwright/test";
import { hashApiKey } from "@/server/api/keys.ts";
import { managementOperations } from "@/shared/api/management.ts";
import { expect, expectPath, test } from "./support/fixtures.ts";
import { operatorEmail, operatorPassword } from "./support/servers.ts";
import { type Install, spawnInstall } from "./support/spawn.ts";
import { openAdvanced } from "./support/status-page.ts";

const key = "rqk_e2e-deleted-choice";
const hour = 3_600_000;
const parameter = /\{\w+\}/;
const recordPath = /\/admin\/(components|maintenance|monitors)\/[0-9a-f-]{36}$/;
let install: Install;

test.beforeAll(async () => {
  install = await spawnInstall({
    account: true,
    language: "en",
    records: async (storage) => {
      const [account] = await storage.operatorAccounts.list();
      await storage.apiKeys.create({
        accountId: account?.id ?? "",
        agent: false,
        createdAt: Date.now(),
        expiresAt: null,
        id: "key",
        name: "e2e",
        role: "owner",
        tokenHash: hashApiKey(key),
      });
    },
  });
});
test.afterAll(async () => {
  await install.stop();
});

type Made =
  | "Channel"
  | "Component"
  | "Maintenance"
  | "Monitor"
  | "Page"
  | "Series";

/** A record made through the management API; its id. */
async function made(record: Made, body: object): Promise<string> {
  const { path } = managementOperations[`create${record}`];
  const answer = await fetch(`${install.origin}${path}`, {
    body: JSON.stringify(body),
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
    },
    method: "POST",
  });
  expect(answer.status).toBe(201);
  const { id } = await answer.json();
  return id;
}

/** Deletes the record as another operator would, while the page stays open. */
async function removed(
  record: "Channel" | "Component" | "Monitor",
  id: string
) {
  const { path } = managementOperations[`delete${record}`];
  const answer = await fetch(
    `${install.origin}${path.replace(parameter, id)}`,
    { headers: { authorization: `Bearer ${key}` }, method: "DELETE" }
  );
  expect(answer.status).toBe(204);
}

const component = (name: string) =>
  made("Component", {
    monitorIds: [],
    name: { en: name },
    status: "operational",
  });
const monitor = (name: string) =>
  made("Monitor", {
    config: { host: "127.0.0.1", port: 9, type: "tcp" },
    intervalMs: 86_400_000,
    name,
    retries: 0,
    timeoutMs: 1000,
  });

async function open(page: Page, path: string): Promise<void> {
  await page.goto(`${install.origin}/sign-in`);
  await page.fill("input[name=email]", operatorEmail);
  await page.fill("input[name=password]", operatorPassword);
  await page.click("form button[type=submit]");
  await expectPath(page, "/admin/monitors");
  await page.goto(`${install.origin}${path}`);
}

/** The refused save: the line names the record and its row is gone. */
async function refusedFor(page: Page, slot: string, name: string, row: string) {
  await page.click(`[data-slot=${slot}]`);
  const line = page.locator("[data-slot=save-outcome][data-state=failed]");
  await expect(line).toContainText(name);
  await expect(page.locator(row)).toHaveCount(0);
}

test("a new monitor names a deleted channel, keeps what was typed and saves at the next press", async ({
  page,
}) => {
  const id = await made("Channel", {
    appliesToNew: false,
    name: "Night shift",
    type: "webhook",
    values: { url: "https://hooks.example.test/a" },
  });
  await open(page, "/admin/monitors/new");
  await page.fill("input[name=name]", "Shop");
  await page.fill("input[name=url]", "https://shop.example.test/");
  const row = `[data-slot=monitor-channels] [data-channel="${id}"]`;
  await page.click(row);
  await removed("Channel", id);
  await refusedFor(page, "save-monitor", "Night shift", row);
  await expect(page.locator("input[name=name]")).toHaveValue("Shop");
  await page.click("[data-slot=save-monitor]");
  await expect.poll(() => page.url()).toMatch(recordPath);
});

test("a stored monitor names a deleted monitor it was to depend on", async ({
  page,
}) => {
  const id = await monitor("Child");
  const parent = await monitor("Gateway");
  await open(page, `/admin/monitors/${id}/edit`);
  const row = `[data-monitor="${parent}"]`;
  await page.locator(`${row} label`).click();
  await page.fill("input[name=name]", "Child, renamed");
  await removed("Monitor", parent);
  await refusedFor(page, "save-monitor", "Gateway", row);
  await page.click("[data-slot=save-monitor]");
  await expectPath(page, `/admin/monitors/${id}`);
});

/** Adds a probe on the locations page in a tab of its own, which stays open to delete it; its id. */
async function probeAdded(admin: Page, name: string): Promise<string> {
  await admin.goto(`${install.origin}/admin/settings/locations`);
  await admin.fill("[data-slot=add-probe] input[name=name]", name);
  await admin.click("[data-slot=probe-add]");
  await admin.click("[data-slot=probe-token-done]");
  const row = admin.locator("li[data-probe]", { hasText: name });
  return (await row.getAttribute("data-probe")) ?? "";
}

for (const stored of [false, true]) {
  test(`a ${stored ? "stored" : "new"} monitor whose only location was deleted is checked from the main one`, async ({
    page,
  }) => {
    const path = stored
      ? `/admin/monitors/${await monitor("Remote")}/edit`
      : "/admin/monitors/new";
    await open(page, "/admin/monitors");
    const admin = await page.context().newPage();
    const probe = await probeAdded(admin, "Frankfurt");
    await page.goto(`${install.origin}${path}`);
    await page.fill("input[name=name]", "Shop");
    if (!stored) {
      await page.fill("input[name=url]", "https://shop.example.test/");
      await openAdvanced(page);
    }
    const row = `[data-slot=monitor-locations] [data-location="${probe}"]`;
    await page.click(row);
    await page.click("[data-slot=monitor-locations] [data-location=main]");
    await admin.click(`li[data-probe="${probe}"] [data-slot=probe-delete]`);
    await admin.click("[data-slot=confirm-delete-probe]");
    await expect(admin.locator(`li[data-probe="${probe}"]`)).toHaveCount(0);
    await refusedFor(page, "save-monitor", "Frankfurt", row);
    await page.click("[data-slot=save-monitor]");
    await expect.poll(() => page.url()).toMatch(recordPath);
  });
}

test("a component names a deleted monitor", async ({ page }) => {
  const id = await monitor("Checkout");
  await open(page, "/admin/components/new");
  await page.fill("input[name=name-en]", "Payments");
  const row = `[data-slot=component-monitor][data-monitor="${id}"]`;
  await page.locator(`${row} label`).click();
  await removed("Monitor", id);
  await refusedFor(page, "save-component", "Checkout", row);
  await page.click("[data-slot=save-component]");
  await expect.poll(() => page.url()).toMatch(recordPath);
});

test("a status page names a deleted component", async ({ page }) => {
  const id = await component("Search");
  const pageId = await made("Page", {
    locale: "en",
    slug: "shop",
    title: "Shop",
  });
  await open(page, `/admin/pages/${pageId}`);
  await page.selectOption("select[name=add-component]", id);
  await page.fill("input[name=title-en]", "Shop status");
  await removed("Component", id);
  await refusedFor(page, "save-page", "Search", `[data-component="${id}"]`);
  await page.click("[data-slot=save-page]");
  await expect(
    page.locator("[data-slot=save-outcome][data-state=saved]")
  ).toBeVisible();
});

const chosen = (id: string) =>
  `[data-slot=window-component][data-component="${id}"]`;

test("a new maintenance window names a deleted component", async ({ page }) => {
  const [stays, leaves] = [await component("Stays"), await component("Leaves")];
  await open(page, "/admin/maintenance/new");
  await page.fill("input[name=title-en]", "Upgrade");
  await page.locator(`${chosen(stays)} label`).click();
  await page.locator(`${chosen(leaves)} label`).click();
  await removed("Component", leaves);
  await refusedFor(page, "create-window", "Leaves", chosen(leaves));
  await page.click("[data-slot=create-window]");
  await expect.poll(() => page.url()).toMatch(recordPath);
});

const notice = (componentId: string) => ({
  componentIds: [componentId],
  message: { en: "The database moves to a new server." },
  title: { en: "Database upgrade" },
});

for (const [record, path, slot, times] of [
  [
    "Maintenance",
    "/admin/maintenance",
    "save-window",
    () => ({ endsAt: Date.now() + 2 * hour, startsAt: Date.now() + hour }),
  ],
  [
    "Series",
    "/admin/maintenance/series",
    "save-series",
    () => ({
      recurrence: {
        days: { repeat: "weekly", weekdays: [0] },
        minutes: 60,
        time: "02:00",
        timeZone: "Asia/Riyadh",
      },
    }),
  ],
] as const) {
  test(`a stored ${record} names a deleted component`, async ({ page }) => {
    const [stays, leaves] = [await component("Kept"), await component("Lost")];
    const id = await made(record, { ...notice(stays), ...times() });
    await open(page, `${path}/${id}`);
    await page.locator(`${chosen(leaves)} label`).click();
    await page.fill("input[name=title-en]", "Database upgrade, renamed");
    await removed("Component", leaves);
    await refusedFor(page, slot, "Lost", chosen(leaves));
    await page.click(`[data-slot=${slot}]`);
    await expect(
      page.locator("[data-slot=save-outcome][data-state=saved]")
    ).toBeVisible();
  });
}

// A form sent before the page's scripts have run, as a quick hand on a slow
// network or a test driver does: the press waits for them, so nothing typed
// is lost and the first press after they run goes through. On an install of
// its own, so the account and the invitation are this spec's.

import type { Page } from "@playwright/test";
import {
  invitationTokenHash,
  newInvitationToken,
} from "@/server/auth/invitation.ts";
import { authEmailChannel, authEmailTestedOf } from "@/server/auth/mail.ts";
import { expect, expectPath, hydrated, test } from "./support/fixtures.ts";
import { operatorEmail, operatorPassword } from "./support/servers.ts";
import { type Install, spawnInstall } from "./support/spawn.ts";

const token = newInvitationToken();
let install: Install | undefined;
let origin = "";
let windowId = "";

test.beforeAll(async () => {
  install = await spawnInstall({
    account: true,
    language: "en",
    records: async (storage) => {
      const owner = await storage.operatorAccounts.findByEmail(operatorEmail);
      await storage.invitations.put({
        createdAt: Date.now(),
        email: "early@example.com",
        expiresAt: Date.now() + 86_400_000,
        id: "early-invitation",
        invitedBy: owner?.id ?? null,
        role: "viewer",
        tokenHash: invitationTokenHash(token),
      });
      // The second step's form shows its password field once a test email went through.
      const mail = await storage.channels.create({
        appliesToNew: false,
        config: {},
        locale: undefined,
        name: "Mail",
        type: "email",
      });
      await storage.settings.set(authEmailChannel, mail.id);
      await storage.settings.set(authEmailTestedOf(owner?.id ?? ""), {
        channelId: mail.id,
        email: operatorEmail,
        updatedAt: mail.updatedAt,
      });
      const { id: component } = await storage.components.create({
        description: undefined,
        monitorIds: [],
        name: { en: "Shop" },
        status: "operational",
      });
      // As the management API and an import store a text written on Windows.
      const window = await storage.maintenance.create({
        componentIds: [component],
        endsAt: Date.now() + 7_200_000,
        message: { en: "Line one\r\nLine two" },
        startsAt: Date.now() + 3_600_000,
        title: { ar: "أسطر ويندوز", en: "Windows lines" },
      });
      windowId = window.id;
    },
  });
  ({ origin } = install);
});

test.afterAll(async () => {
  await install?.stop();
});

/** Opens the address with its scripts held back; the returned function lets them load. */
async function openBeforeScripts(
  page: Page,
  address: string
): Promise<() => void> {
  let release = (): void => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/*.js", async (route) => {
    await held;
    await route.continue();
  });
  // The frame's own goto: the harness's page.goto waits for hydration, which the held scripts never allow.
  await page.mainFrame().goto(address, { waitUntil: "commit" });
  return release;
}

test("an invitation accepted before the page's scripts run keeps the name and password, and the first press after goes through", async ({
  page,
}) => {
  const release = await openBeforeScripts(
    page,
    `${origin}/invitation?token=${token}`
  );
  await page.fill("input[name=name]", "Early");
  await page.fill("input[name=password]", "an early operator's password");
  await page.press("input[name=password]", "Enter");
  release();
  await page.click("[data-slot=invitation-accept]");
  await expectPath(page, "/admin/monitors");
});

test("a sign-in sent before the page's scripts run keeps the email and password, and the first press after goes through", async ({
  page,
}) => {
  const release = await openBeforeScripts(page, `${origin}/sign-in`);
  await page.fill("input[name=email]", operatorEmail);
  await page.fill("input[name=password]", operatorPassword);
  await page.press("input[name=password]", "Enter");
  release();
  await page.click("form button[type=submit]");
  await expectPath(page, "/admin/monitors");
});

async function signIn(page: Page): Promise<void> {
  await page.goto(`${origin}/sign-in`);
  await page.fill("input[name=email]", operatorEmail);
  await page.fill("input[name=password]", operatorPassword);
  await page.click("form button[type=submit]");
  await expectPath(page, "/admin/monitors");
}

/** Every document the page asks for from now on. */
function documentsOf(page: Page): string[] {
  const asked: string[] = [];
  page.on("request", (request) => {
    if (request.isNavigationRequest()) {
      asked.push(`${request.method()} ${request.url()}`);
    }
  });
  return asked;
}

test("a new monitor sent before the page's scripts run is not posted, and keeps what was typed", async ({
  page,
}) => {
  await signIn(page);
  const release = await openBeforeScripts(page, `${origin}/admin/monitors/new`);
  const asked = documentsOf(page);
  const name = page.locator("input[name=name]");
  await name.fill("Early");
  await name.press("Enter");
  release();
  await hydrated(page);
  // The next field's first key renders the form again, from what it holds.
  await page.locator("input[name=url]").pressSequentially("https://a.example");
  await expect(name).toHaveValue("Early");
  expect(asked).toEqual([]);
});

test("the second step's password sent before the page's scripts run stays in its field, never in a request", async ({
  page,
}) => {
  await signIn(page);
  const release = await openBeforeScripts(
    page,
    `${origin}/admin/settings/sign-in`
  );
  const asked = documentsOf(page);
  const password = page.locator(
    "[data-slot=second-step-form] input[name=password]"
  );
  await password.fill("early password");
  await password.press("Enter");
  release();
  await hydrated(page);
  await expect(password).toHaveValue("early password");
  expect(asked).toEqual([]);
});

test("a location named before the page's scripts run keeps its name, and the first press after adds it", async ({
  page,
}) => {
  await signIn(page);
  const release = await openBeforeScripts(
    page,
    `${origin}/admin/settings/locations`
  );
  const asked = documentsOf(page);
  const name = page.locator("[data-slot=add-probe] input[name=name]");
  await name.fill("Early");
  await name.press("Enter");
  release();
  await hydrated(page);
  await expect(name).toHaveValue("Early");
  await page.click("[data-slot=probe-add]");
  await expect(page.locator("[data-slot=probe-token]")).toHaveCount(1);
  expect(asked).toEqual([]);
});

test("a text typed in both languages before the page's scripts run keeps both", async ({
  page,
}) => {
  await signIn(page);
  // Written in both already, so both fields show without the scripts.
  const release = await openBeforeScripts(
    page,
    `${origin}/admin/maintenance/${windowId}`
  );
  await page.fill("input[name=title-en]", "Early");
  await page.fill("input[name=title-ar]", "مبكر");
  release();
  await hydrated(page);
  await expect(page.locator("[data-save]")).toHaveAttribute(
    "aria-disabled",
    "false"
  );
  await expect(page.locator("input[name=title-en]")).toHaveValue("Early");
  await expect(page.locator("input[name=title-ar]")).toHaveValue("مبكر");
});

test("a stored text with Windows line endings opens unchanged", async ({
  page,
}) => {
  await signIn(page);
  await page.goto(`${origin}/admin/maintenance/${windowId}`);
  await expect(page.locator("textarea[name=message-en]")).toHaveValue(
    "Line one\nLine two"
  );
  await expect(page.locator("[data-save]")).toHaveAttribute(
    "aria-disabled",
    "true"
  );
});

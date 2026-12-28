// An operator whose session cannot be read is told so on every way into the admin, and never signed out.

import type { Page } from "@playwright/test";
import { runSql } from "@/server/storage/fixture.ts";
import { expect, expectPath, test } from "./support/fixtures.ts";
import { operatorEmail, operatorPassword } from "./support/servers.ts";
import { type Install, spawnInstall } from "./support/spawn.ts";

const away = "[data-slot=page-error][data-stop=database]";
const retry = "[data-slot=page-error] button[name=retry]";

/** Takes the sessions out of the database's reach, and answers what brings them back. */
async function loseSessions(install: Install): Promise<() => Promise<void>> {
  const location = {
    backend: "sqlite",
    file: `${install.dataDir}/raaqeb.sqlite`,
  } as const;
  await runSql(location, "ALTER TABLE auth_session RENAME TO away");
  return async () => {
    await runSql(location, "ALTER TABLE away RENAME TO auth_session");
  };
}

/** Runs `walk` as the signed-in operator of an install of its own. */
async function signedIn(
  page: Page,
  walk: (install: Install) => Promise<void>
): Promise<void> {
  const install = await spawnInstall({ account: true, language: "en" });
  try {
    await page.goto(`${install.origin}/sign-in`);
    await page.fill("input[name=email]", operatorEmail);
    await page.fill("input[name=password]", operatorPassword);
    await page.click("form button[type=submit]");
    await expectPath(page, "/admin/monitors");
    await expect(page.locator("[data-slot=new-monitor]")).toBeVisible();
    await walk(install);
  } finally {
    await install.stop();
  }
}

test("an admin address opened, the session unreadable: the page says so, and Try again opens it", async ({
  page,
}) => {
  await signedIn(page, async (install) => {
    const restore = await loseSessions(install);
    const answer = await page.goto(`${install.origin}/admin/components`);
    expect(answer?.status()).toBe(503);
    await expect(page.locator(away)).toBeVisible();
    await expect(page.locator("[data-slot=sidebar]")).toHaveCount(0);
    await restore();
    await page.click(retry);
    await expect(page.locator("a[data-nav=components]")).toBeVisible();
    await expect(page.locator("[data-slot=page-error]")).toHaveCount(0);
    await expectPath(page, "/admin/components");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
  });
});

test("a link followed in the admin, the session unreadable: its page says so, and Try again opens it", async ({
  page,
}) => {
  await signedIn(page, async (install) => {
    const restore = await loseSessions(install);
    await page.click("a[data-nav=components]");
    await expect(page.locator(away)).toBeVisible();
    await expectPath(page, "/admin/components");
    await restore();
    await page.click(retry);
    await expect(page.locator("[data-slot=page-error]")).toHaveCount(0);
    await expectPath(page, "/admin/components");
  });
});

test("the admin entered from another page, the session unreadable: it says so, with nothing of the admin", async ({
  page,
}) => {
  await signedIn(page, async (install) => {
    await page.goto(`${install.origin}/sign-out`);
    const stay = page.locator("a[href='/admin/monitors']");
    await expect(stay).toBeVisible();
    const restore = await loseSessions(install);
    await stay.click();
    await expect(page.locator(away)).toBeVisible();
    await expect(page.locator("[data-slot=sidebar]")).toHaveCount(0);
    await restore();
    await page.click(retry);
    await expect(page.locator("[data-slot=new-monitor]")).toBeVisible();
  });
});

test("a save, the session unreadable: the form keeps its text and says so, and the next save goes through", async ({
  page,
}) => {
  await signedIn(page, async (install) => {
    await page.goto(`${install.origin}/admin/components/new`);
    await page.fill("input[name=name-en]", "Payments API");
    const restore = await loseSessions(install);
    await page.click("[data-slot=save-component]");
    await expect(page.locator("form [data-stop=database]")).toBeVisible();
    await expect(page.locator("input[name=name-en]")).toHaveValue(
      "Payments API"
    );
    await expectPath(page, "/admin/components/new");
    await restore();
    await page.click("[data-slot=save-component]");
    await expect(page.locator("[data-slot=delete-component]")).toBeVisible();
  });
});

test("a command, the session unreadable: the page stays, and says it was not done", async ({
  page,
}) => {
  await signedIn(page, async (install) => {
    // Another browser's session, for the command to end.
    await fetch(`${install.origin}/api/auth/sign-in/email`, {
      body: JSON.stringify({
        email: operatorEmail,
        password: operatorPassword,
      }),
      headers: { "content-type": "application/json", origin: install.origin },
      method: "POST",
    });
    await page.goto(`${install.origin}/admin/settings/account`);
    const end = page.locator("[data-slot=end-other-sessions]");
    await expect(end).toBeEnabled();
    const restore = await loseSessions(install);
    await end.click();
    await expect(
      page.locator("[data-slot=sessions] [data-slot=field-error]")
    ).toBeVisible();
    await expectPath(page, "/admin/settings/account");
    await restore();
  });
});

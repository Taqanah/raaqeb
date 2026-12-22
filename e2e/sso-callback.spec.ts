// The identity provider's callback on the built server, posted to by a script and by another site's
// page: neither signs in, and neither writes to the audit log.

import {
  type OidcProviderFixture,
  startOidcProvider,
} from "@/server/auth/oidc-fixture.ts";
import { expect, expectPath, test } from "./support/fixtures.ts";
import { operatorEmail, operatorPassword } from "./support/servers.ts";
import { type Install, spawnInstall } from "./support/spawn.ts";

let provider: OidcProviderFixture | undefined;
let install: Install | undefined;
test.beforeAll(async () => {
  provider = await startOidcProvider();
  install = await spawnInstall({ account: true, language: "en" });
});
test.afterAll(async () => {
  await install?.stop();
  provider?.stop();
});

test("a POST to the callback is not in the audit log, and one from another site is refused", async ({
  page,
}) => {
  const origin = install?.origin ?? "";
  await page.goto(`${origin}/sign-in`);
  await page.fill("input[name=email]", operatorEmail);
  await page.fill("input[name=password]", operatorPassword);
  await page.click("form button[type=submit]");
  await expectPath(page, "/admin/monitors");
  // The callback is there only while single sign-on is on.
  await page.goto(`${origin}/admin/settings/single-sign-on`);
  await page.click("label[for=enabled]");
  await page.fill("input[name=name]", "Company login");
  await page.fill("input[name=discoveryUrl]", provider?.discoveryUrl ?? "");
  await page.fill("input[name=clientId]", provider?.clientId ?? "");
  await page.fill("input[name=clientSecret]", provider?.clientSecret ?? "");
  await page.click("[data-slot=save-sso]");
  await expect(
    page.locator("[data-slot=save-outcome][data-state=saved]")
  ).toBeVisible();

  const callback = `${origin}/api/auth/callback/oidc`;
  const post = (headers: Record<string, string> = {}) =>
    fetch(callback, {
      body: new URLSearchParams({ code: "junk", state: "junk" }),
      headers,
      method: "POST",
      redirect: "manual",
    });
  for (let sent = 0; sent < 3; sent += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: one after another, as a script would
    expect((await post()).status).toBe(302);
  }
  const crossSite = await post({ "sec-fetch-site": "cross-site" });
  expect(crossSite.status).toBe(403);
  await page.goto(`${origin}/admin/audit`);
  const refused = page.locator(
    "[data-slot=audit-entry][data-action='sign_in.refuse']"
  );
  await expect(page.locator("[data-slot=audit-entry]").first()).toBeVisible();
  await expect(refused).toHaveCount(0);

  // The GET a browser would be sent on to is where a sign-in is decided, and refused.
  await fetch(`${callback}?code=junk&state=junk`, { redirect: "manual" });
  await page.reload();
  await expect(refused).toHaveCount(1);
});

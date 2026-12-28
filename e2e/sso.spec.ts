// Single sign-on on an install of its own, against a local OpenID Connect
// provider: the owner sets the provider up on its settings page, an invited
// operator signs in through it under the invitation's role, and someone with
// no invitation comes back to the sign-in page told why.

import type { Page } from "@playwright/test";
import { authFor } from "@/server/auth/auth.ts";
import { appCode } from "@/server/auth/fixture.ts";
import {
  invitationTokenHash,
  newInvitationToken,
} from "@/server/auth/invitation.ts";
import {
  type OidcProviderFixture,
  startOidcProvider,
} from "@/server/auth/oidc-fixture.ts";
import { saveSso } from "@/server/auth/sso.ts";
import { scratchInstallKey } from "@/server/boot/fixture.ts";
import { expect, expectPath, hydrated, test } from "./support/fixtures.ts";
import { operatorEmail, operatorPassword } from "./support/servers.ts";
import {
  type Install,
  seedAccount,
  seedAccountWithApp,
  spawnInstall,
} from "./support/spawn.ts";
import { openAdvanced } from "./support/status-page.ts";

test.describe("single sign-on", () => {
  let provider: OidcProviderFixture | undefined;
  let install: Install | undefined;
  test.beforeAll(async () => {
    provider = await startOidcProvider();
    install = await spawnInstall({
      account: true,
      language: "en",
      records: async (storage) => {
        const owner = await storage.operatorAccounts.findByEmail(operatorEmail);
        await storage.invitations.put({
          createdAt: Date.now(),
          email: "nadia@example.com",
          expiresAt: Date.now() + 86_400_000,
          id: "sso-invitation",
          invitedBy: owner?.id ?? null,
          role: "editor",
          tokenHash: invitationTokenHash(newInvitationToken()),
        });
      },
    });
  });
  test.afterAll(async () => {
    await install?.stop();
    provider?.stop();
  });

  test("the owner sets the provider up, an invited operator signs in through it as an editor, and an address with no invitation is told why", async ({
    page,
  }) => {
    const origin = install?.origin ?? "";
    await page.goto(`${origin}/sign-in`);
    await expect(page.locator("[data-slot=sso-sign-in]")).toHaveCount(0);
    await page.fill("input[name=email]", operatorEmail);
    await page.fill("input[name=password]", operatorPassword);
    await page.click("form button[type=submit]");
    await expectPath(page, "/admin/monitors");
    await page.goto(`${origin}/admin/settings/single-sign-on`);
    // Off with no provider stored, the page is its switch.
    await expect(page.locator("input[name=discoveryUrl]")).toHaveCount(0);
    await page.click("label[for=enabled]");
    await page.fill("input[name=name]", "Company login");
    await page.fill("input[name=discoveryUrl]", provider?.discoveryUrl ?? "");
    await page.fill("input[name=clientId]", provider?.clientId ?? "");
    await page.fill("input[name=clientSecret]", provider?.clientSecret ?? "");
    await page.click("[data-slot=sso-test]");
    await expect(page.locator("[data-slot=sso-tested]")).toHaveAttribute(
      "data-state",
      "ok"
    );
    // A refused rule in the closed section opens it on the field.
    const rules = page.locator("textarea[name=roleRules]");
    await openAdvanced(page);
    await rules.fill("sre is an editor");
    await page.click("[data-slot=advanced] > summary");
    await expect(rules).toBeHidden();
    await page.click("[data-slot=save-sso]");
    await expect(rules).toBeFocused();
    await expect(page.locator("[data-error-for=roleRules]")).toBeVisible();
    await rules.fill("");
    await page.click("[data-slot=save-sso]");
    // Settled, not only pending: a disabled button is also a save still on its way.
    await expect(
      page.locator("[data-slot=save-outcome][data-state=saved]")
    ).toBeVisible();
    // The stored secret stays with the discovery URL it was typed for.
    const discoveryUrl = page.locator("input[name=discoveryUrl]");
    const secretRefused = page.locator("[data-error-for=clientSecret]");
    await expect(page.locator("[data-slot=sso-secret-kept]")).toBeVisible();
    await discoveryUrl.fill(`${provider?.issuer}/other`);
    await expect(page.locator("[data-slot=sso-secret-kept]")).toHaveCount(0);
    await page.click("[data-slot=save-sso]");
    await expect(page.locator("input[name=clientSecret]")).toBeFocused();
    await expect(secretRefused).toBeVisible();
    await discoveryUrl.fill(provider?.discoveryUrl ?? "");
    await expect(secretRefused).toHaveCount(0);

    await page.context().clearCookies();
    provider?.signInAs({
      email: "nadia@example.com",
      emailVerified: true,
      name: "Nadia",
      sub: "nadia",
    });
    await page.goto(`${origin}/sign-in`);
    await page.click("[data-slot=sso-sign-in]");
    await expectPath(page, "/admin/monitors");
    // An editor adds monitors, which a viewer cannot, and has no team in the sidebar.
    await expect(page.locator("[data-slot=new-monitor]")).toBeVisible();
    await expect(page.locator("[data-nav=team]")).toHaveCount(0);

    await page.context().clearCookies();
    provider?.signInAs({
      email: "stranger@example.com",
      emailVerified: true,
      name: "Stranger",
      sub: "stranger",
    });
    await page.goto(`${origin}/sign-in`);
    await page.click("[data-slot=sso-sign-in]");
    await expectPath(page, "/sign-in");
    await expect(page.locator("[data-failure=sso_not_invited]")).toBeVisible();
  });
});

test.describe("required single sign-on", () => {
  let provider: OidcProviderFixture | undefined;
  let install: Install | undefined;
  test.beforeAll(async () => {
    provider = await startOidcProvider();
    install = await spawnInstall({
      account: true,
      language: "en",
      records: (storage) =>
        seedAccount(storage, {
          email: "heir@example.com",
          name: "Heir",
          password: "an admin's password",
          role: "admin",
        }),
    });
  });
  test.afterAll(async () => {
    await install?.stop();
    provider?.stop();
  });

  test("an owner who hands ownership on from a password session is signed out, the password no longer lets them in, and the hand-over is in the audit log", async ({
    page,
  }) => {
    const origin = install?.origin ?? "";
    const signIn = async () => {
      await page.goto(`${origin}/sign-in`);
      await page.fill("input[name=email]", operatorEmail);
      await page.fill("input[name=password]", operatorPassword);
      await page.click("form button[type=submit]");
    };
    await signIn();
    await expectPath(page, "/admin/monitors");
    await page.goto(`${origin}/admin/settings/single-sign-on`);
    // Off with no provider stored, the page is its switch.
    await expect(page.locator("input[name=discoveryUrl]")).toHaveCount(0);
    await page.click("label[for=enabled]");
    await page.fill("input[name=name]", "Company login");
    await page.fill("input[name=discoveryUrl]", provider?.discoveryUrl ?? "");
    await page.fill("input[name=clientId]", provider?.clientId ?? "");
    await page.fill("input[name=clientSecret]", provider?.clientSecret ?? "");
    // Saved first with the switch off, the provider stays and so does the focus on Save.
    const save = page.locator("[data-slot=save-sso]");
    const saved = page.locator("[data-slot=save-outcome][data-state=saved]");
    await page.click("label[for=enabled]");
    await save.focus();
    await page.keyboard.press("Enter");
    await expect(saved).toBeVisible();
    await expect(save).toBeFocused();
    await expect(page.locator("input[name=clientId]")).toBeVisible();
    await page.click("label[for=enabled]");
    await openAdvanced(page);
    await page.click("label[for=requireSso]");
    await save.click();
    await expect(saved).toBeVisible();

    await page.goto(`${origin}/admin/team`);
    const heir = page.locator("[data-slot=team-member][data-role=admin]");
    await heir.locator("[data-slot=team-actions]").click();
    await page.click("[data-action=transfer]");
    await page.fill("input[name=password]", operatorPassword);
    await page.click("[role=dialog] button[type=submit]");
    await expectPath(page, "/sign-in");

    await signIn();
    await expect(page.locator("[data-failure=sso_required]")).toBeVisible();

    // The hand-over answered and was recorded although its session ended with it.
    await page.fill("input[name=email]", "heir@example.com");
    await page.fill("input[name=password]", "an admin's password");
    await page.click("form button[type=submit]");
    await expectPath(page, "/admin/monitors");
    await page.goto(`${origin}/admin/audit`);
    await expect(
      page.locator("[data-slot=audit-entry][data-action='ownership.change']")
    ).toHaveCount(1);
  });
});

test.describe("single sign-on required while a sign-in waits for its second step", () => {
  const editor = {
    email: "editor@example.com",
    name: "Editor",
    password: "an editor's password",
    role: "editor",
  } as const;
  let app = "";
  let provider: OidcProviderFixture | undefined;
  let install: Install | undefined;
  test.beforeAll(async () => {
    provider = await startOidcProvider();
    install = await spawnInstall({
      account: true,
      language: "en",
      records: async (storage) => {
        app = await seedAccountWithApp(storage, editor);
      },
    });
  });
  test.afterAll(async () => {
    await install?.stop();
    provider?.stop();
  });

  test("the right code is refused by name, and signing in again offers the provider's button", async ({
    context,
    page,
  }) => {
    const origin = install?.origin ?? "";
    const signIn = async (on: Page, email: string, password: string) => {
      await on.goto(`${origin}/sign-in`);
      await hydrated(on);
      await on.fill("input[name=email]", email);
      await on.fill("input[name=password]", password);
      await on.click("form button[type=submit]");
    };
    await signIn(page, editor.email, editor.password);
    await expect(page.locator("[data-slot=code-form]")).toBeVisible();

    const owner = await context.newPage();
    await signIn(owner, operatorEmail, operatorPassword);
    await expectPath(owner, "/admin/monitors");
    await owner.goto(`${origin}/admin/settings/single-sign-on`);
    await hydrated(owner);
    await owner.click("label[for=enabled]");
    await owner.fill("input[name=name]", "Company login");
    await owner.fill("input[name=discoveryUrl]", provider?.discoveryUrl ?? "");
    await owner.fill("input[name=clientId]", provider?.clientId ?? "");
    await owner.fill("input[name=clientSecret]", provider?.clientSecret ?? "");
    await openAdvanced(owner);
    await owner.click("label[for=requireSso]");
    await owner.click("[data-slot=save-sso]");
    await expect(
      owner.locator("[data-slot=save-outcome][data-state=saved]")
    ).toBeVisible();
    // The two share a browser here; the code is entered by one who is not signed in.
    await context.clearCookies({ name: "raaqeb.session_token" });

    await page.fill("input[name=code]", appCode(app));
    await page.click("[data-slot=code-form] button[type=submit]");
    await expect(page.locator("[data-failure=sso_required]")).toBeVisible();
    await expect(page.locator("[data-slot=use-backup]")).toHaveCount(0);
    await page.click("[data-slot=sign-in-again]");
    await expect(page.locator("[data-slot=sso-sign-in]")).toBeVisible();
  });
});

test.describe("identities linked to accounts", () => {
  const editor = {
    email: "editor@example.com",
    name: "Editor",
    password: "an editor's password",
    role: "editor",
  } as const;
  const claims = {
    email: operatorEmail,
    email_verified: "false",
    name: "Mallory",
    sub: "mallory-at-the-provider",
  };
  let provider: OidcProviderFixture | undefined;
  let install: Install | undefined;
  test.beforeAll(async () => {
    provider = await startOidcProvider();
    install = await spawnInstall({
      account: true,
      language: "en",
      records: async (storage) => {
        await seedAccount(storage, editor);
        await saveSso(storage, await scratchInstallKey(), {
          clientId: provider?.clientId ?? "",
          clientSecret: provider?.clientSecret ?? "",
          defaultRole: "viewer",
          discoveryUrl: provider?.discoveryUrl ?? "",
          domains: [],
          enabled: true,
          name: "Company login",
          requireSso: false,
          roleClaim: "groups",
          roleRules: [],
          signUp: "invitation",
        });
        const { adapter } = await (
          await authFor(storage, {
            betterAuthSecrets: undefined,
            installKey: await scratchInstallKey(),
          })
        ).$context;
        const owner = await storage.operatorAccounts.findByEmail(operatorEmail);
        // Written straight to the database, older than its migrations: only an old release linked an address that is not verified.
        await adapter.create({
          data: {
            accountId: claims.sub,
            createdAt: new Date(0),
            idToken: `e30.${btoa(JSON.stringify(claims))}.signature`,
            providerId: "oidc",
            updatedAt: new Date(),
            userId: owner?.id ?? "",
          },
          model: "account",
        });
      },
    });
  });
  test.afterAll(async () => {
    await install?.stop();
    provider?.stop();
  });

  test("an owner finds a stranger's identity on their own account, removes it, and the audit log says so", async ({
    page,
  }) => {
    const origin = install?.origin ?? "";
    await page.goto(`${origin}/sign-in`);
    await page.fill("input[name=email]", operatorEmail);
    await page.fill("input[name=password]", operatorPassword);
    await page.click("form button[type=submit]");
    await expectPath(page, "/admin/monitors");
    const banner = page.locator("[data-slot=identities-banner]");
    await expect(banner).toContainText("1 linked identity");
    await banner.locator("a").click();
    await expectPath(page, "/admin/team");
    await expect(page.locator("#team-identities")).toBeInViewport();
    const row = page.locator("[data-slot=team-identity]");
    await expect(row).toHaveAttribute("data-concern", "address_unverified");
    await expect(row).toContainText(claims.name);
    await expect(row).toContainText(claims.sub);
    await row.locator("[data-slot=identity-remove]").click();
    const dialog = page.locator("[data-slot=team-identity-remove]");
    await expect(dialog).toContainText(claims.sub);
    await expect(dialog).toContainText(`signs in as ${operatorEmail}`);
    await expect(dialog).toContainText("except the one you are using");
    await dialog.locator("[data-slot=team-confirm]").click();
    await expect(page.locator("[data-slot=team-identities]")).toHaveCount(0);
    await expect(banner).toHaveCount(0);
    // Still signed in, though the account's other sessions ended.
    await page.goto(`${origin}/admin/audit`);
    await expect(
      page.locator("[data-slot=audit-entry][data-action='identity.delete']")
    ).toContainText(claims.sub);
  });
});

test.describe("a provider put in place of another", () => {
  let first: OidcProviderFixture | undefined;
  let second: OidcProviderFixture | undefined;
  let install: Install | undefined;
  test.beforeAll(async () => {
    first = await startOidcProvider();
    second = await startOidcProvider();
    install = await spawnInstall({ account: true, language: "en" });
  });
  test.afterAll(async () => {
    await install?.stop();
    first?.stop();
    second?.stop();
  });

  test("a stranger with the owner's ID at the new provider does not get in, and the owner is told what ends", async ({
    context,
    page,
  }) => {
    const origin = install?.origin ?? "";
    const settings = "/admin/settings/single-sign-on";
    const store = async (provider: OidcProviderFixture | undefined) => {
      // A fill that waits in vain says neither where the page is nor what it shows.
      await expectPath(page, settings);
      await expect(page.locator("input[name=discoveryUrl]")).toBeVisible();
      await page.fill("input[name=discoveryUrl]", provider?.discoveryUrl ?? "");
      await page.fill("input[name=clientId]", provider?.clientId ?? "");
      await page.fill("input[name=clientSecret]", provider?.clientSecret ?? "");
      const said = await page
        .locator("[data-slot=sso-links-end], [data-slot=sso-sessions-end]")
        .count();
      await page.click("[data-slot=save-sso]");
      await expect(
        page.locator("[data-slot=save-outcome][data-state=saved]")
      ).toBeVisible();
      return said;
    };
    /** Signs in through the provider with no cookie of the owner's, who is signed in again after; `path` is where it ends. */
    const through = async (
      provider: OidcProviderFixture | undefined,
      person: { email: string; emailVerified: boolean },
      path: string
    ) => {
      provider?.signInAs({ ...person, name: "Five", sub: "5" });
      const kept = await context.cookies();
      await context.clearCookies();
      const other = await context.newPage();
      await other.goto(`${origin}/sign-in`);
      await hydrated(other);
      await other.click("[data-slot=sso-sign-in]");
      await expect
        .poll(
          () =>
            new URL(other.url()).search !== "" ||
            !other.url().endsWith("/sign-in")
        )
        .toBe(true);
      await expectPath(other, path);
      await other.close();
      await context.clearCookies();
      await context.addCookies(kept);
    };

    await page.goto(`${origin}/sign-in`);
    await page.fill("input[name=email]", operatorEmail);
    await page.fill("input[name=password]", operatorPassword);
    await page.click("form button[type=submit]");
    await expectPath(page, "/admin/monitors");
    await page.goto(origin + settings);
    await page.click("label[for=enabled]");
    await page.fill("input[name=name]", "Company login");
    expect(await store(first)).toBe(0);
    // A saved page reads itself again: refused once the session has ended, that read goes to sign-in.
    await page.reload();
    await through(
      first,
      { email: operatorEmail, emailVerified: true },
      "/admin/monitors"
    );

    expect(await store(second)).toBe(2);
    // Links of the old provider sign nobody in, so none needs a look.
    const banner = page.locator("[data-slot=identities-banner]");
    await expect(banner).toHaveCount(0);
    await through(
      second,
      { email: "mallory@elsewhere.example", emailVerified: false },
      "/sign-in"
    );
    await page.goto(`${origin}/admin/audit`);
    await expect(
      page.locator("[data-slot=audit-entry][data-action='identity.delete']")
    ).toContainText(first?.issuer ?? "no issuer");
  });
});

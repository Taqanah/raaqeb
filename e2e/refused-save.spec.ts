// A save the server refuses at a place no field of the form owns, on an install of its own: the
// page stands open while the install's language changes under it.
import { english, expect, test } from "./support/fixtures.ts";
import { operatorEmail, operatorPassword } from "./support/servers.ts";
import { type Install, spawnInstall } from "./support/spawn.ts";

let install: Install;
let component = "";

test.beforeAll(async () => {
  install = await spawnInstall({
    account: true,
    language: "en",
    records: async (storage) => {
      const made = await storage.components.create({
        description: undefined,
        monitorIds: [],
        name: { en: "Website" },
        status: "operational",
      });
      component = made.id;
    },
  });
});

test.afterAll(async () => {
  await install.stop();
});

test("a refusal no field of the form shows: the form says so, and points at no marked field", async ({
  context,
  page,
}) => {
  await page.goto(`${install.origin}/sign-in`);
  await page.fill("input[name=email]", operatorEmail);
  await page.fill("input[name=password]", operatorPassword);
  await page.click("form button[type=submit]");
  await page.waitForURL("**/admin/monitors");
  await page.goto(`${install.origin}/admin/components/${component}`);
  await page.fill("input[name=name-en]", "Storefront");

  const settings = await context.newPage();
  await settings.goto(`${install.origin}/admin/settings`);
  await settings.click(
    "[data-name=installLanguage] [role=radio][data-value=ar]"
  );
  await settings.click("form button[data-save]");
  await expect(
    settings.locator("[data-slot=save-outcome][data-state=saved]")
  ).toBeVisible();

  await page.click("[data-slot=save-component]");
  const outcome = page.locator("[data-slot=save-outcome][data-state=failed]");
  await expect(outcome).toHaveText(english("app_form_refused"));
  await expect(page.locator("[aria-invalid=true]")).toHaveCount(0);
});

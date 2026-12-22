// The monitor form in Arabic, on an install of its own with a probe: each comparison shows the sign
// that is stored, and what the operator must fix or type again under Advanced is never left closed.
import type { Locator, Page } from "@playwright/test";
import { runSql } from "@/server/storage/fixture.ts";
import type { DatabaseLocation, Storage } from "@/server/storage/storage.ts";
import {
  type HttpConfig,
  type MonitorInput,
  monitorEventKinds,
} from "@/shared/schemas/monitor.ts";
import { reasons } from "@/shared/schemas/reason.ts";
import { expect, expectPath, test } from "./support/fixtures.ts";
import { chooseCheckType } from "./support/monitors.ts";
import { operatorEmail, operatorPassword } from "./support/servers.ts";
import { type Install, spawnInstall } from "./support/spawn.ts";
import { openAdvanced } from "./support/status-page.ts";

const http = (assertions: HttpConfig["assertions"]): HttpConfig => ({
  assertions,
  captureMode: "off",
  followRedirects: true,
  ignoreTlsErrors: false,
  method: "GET",
  type: "http",
  url: "http://127.0.0.1:1/health",
});

const input = (name: string, config: MonitorInput["config"]): MonitorInput => ({
  channels: [],
  config,
  events: [...monitorEventKinds],
  intervalMs: 60_000,
  name,
  retries: 2,
  tags: [],
  timeoutMs: 10_000,
});

/** Written as a certificate is, so only the server can refuse it. */
const refusedCertificate =
  "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----";

let install: Install;
const ids = {
  onCall: "",
  database: "",
  limits: { "<": "", ">": "", ">=": "" },
  probe: "",
  queue: "",
  rules: "",
  signedIn: "",
  unreadable: "",
};

async function records(
  storage: Storage,
  location: DatabaseLocation
): Promise<void> {
  ids.probe = (await storage.probes.create("Riyadh", "no-token")).id;
  const rules = await storage.monitors.create(
    input(
      "Rules",
      http([
        { comparison: "<", kind: "json_number", path: "load", value: 9 },
        { comparison: ">", kind: "json_number", path: "free", value: 5 },
        { comparison: "<", kind: "json_length", path: "queue", value: 3 },
        { comparison: ">", kind: "json_length", path: "nodes", value: 1 },
      ])
    )
  );
  ids.rules = rules.id;
  const onCall = await storage.channels.create({
    appliesToNew: false,
    config: {},
    locale: undefined,
    name: "On call",
    type: "pagerduty",
  });
  ids.onCall = onCall.id;
  // A copy asks only whether the original has credentials, so these need not open.
  const signedIn = await storage.monitors.create(
    input("Signed in", http([{ codes: ["2xx"], kind: "status" }])),
    "sealed"
  );
  ids.signedIn = signedIn.id;
  const unreadable = await storage.monitors.create(
    input("Unreadable", http([{ codes: ["2xx"], kind: "status" }])),
    "sealed"
  );
  ids.unreadable = unreadable.id;
  await runSql(location, "UPDATE monitors SET config = ? WHERE id = ?", [
    '{"type":"http"}',
    unreadable.id,
  ]);
  const queue = await storage.monitors.create(
    input("Queue", http([{ codes: ["2xx"], kind: "status" }]))
  );
  ids.queue = queue.id;
  await storage.monitors.pause([queue.id]);
  const now = Date.now();
  for (const [index, path] of [
    "queue.size",
    "services.checkout.queues.size",
  ].entries()) {
    // biome-ignore lint/performance/noAwaitInLoops: one write a check, as the scheduler makes them
    await storage.checks.record({
      capture: undefined,
      check: {
        attempts: 1,
        bytes: 10,
        monitorId: queue.id,
        reason: reasons.assertion_failed,
        responseMs: 20,
        result: "down",
        startedAt: now - (index + 1) * 60_000,
        statusCode: 200,
      },
      detail: {
        assertion: { comparison: "<=", kind: "json_number", path, value: 3 },
        error: undefined,
        monitorId: queue.id,
        params: { expected: "<= 3", observed: "7", reason: "assertion_failed" },
        startedAt: now - (index + 1) * 60_000,
      },
    });
  }
  const database = await storage.monitors.create(
    input("Orders", { type: "postgres" }),
    "sealed"
  );
  ids.database = database.id;
  for (const comparison of ["<", ">", ">="] as const) {
    // biome-ignore lint/performance/noAwaitInLoops: one record after the other
    const limited = await storage.monitors.create(
      input(comparison, { comparison, expected: "1000", type: "redis" })
    );
    ids.limits[comparison] = limited.id;
  }
}

test.beforeAll(async () => {
  install = await spawnInstall({ account: true, language: "ar", records });
});

test.afterAll(async () => {
  await install.stop();
});

async function open(page: Page, path: string): Promise<void> {
  await page.goto(`${install.origin}/sign-in`);
  await page.fill("input[name=email]", operatorEmail);
  await page.fill("input[name=password]", operatorPassword);
  await page.click("form button[type=submit]");
  await expectPath(page, "/admin/monitors");
  await page.goto(`${install.origin}${path}`);
  await expect(page.locator("html[lang=ar][dir=rtl]")).toHaveCount(1);
}

/** The sign a picture holds, read from its pixels: the side its two strokes meet on. */
function signIn(page: Page, png: Uint8Array): Promise<"<" | ">"> {
  return page.evaluate(
    async (bytes) => {
      const image = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
      const { height, width } = image;
      const canvas = new OffscreenCanvas(width, height).getContext("2d");
      if (!canvas) {
        throw new Error("no canvas");
      }
      canvas.drawImage(image, 0, 0);
      const { data } = canvas.getImageData(0, 0, width, height);
      // How tall each column's ink stands, against the top left corner as the background.
      const background = data[(4 * width + 2) * 4] ?? 0;
      const tall: number[] = [];
      for (let x = 0; x < width; x += 1) {
        const inked: number[] = [];
        for (let y = 4; y < height - 4; y += 1) {
          const shade = data[(y * width + x) * 4] ?? 0;
          if (Math.abs(shade - background) > 60) {
            inked.push(y);
          }
        }
        if (inked.length > 0) {
          tall.push((inked.at(-1) ?? 0) - (inked[0] ?? 0));
        }
      }
      const middle = Math.floor(tall.length / 2);
      const sum = (part: number[]) => part.reduce((a, b) => a + b, 0);
      return sum(tall.slice(0, middle)) < sum(tall.slice(-middle)) ? "<" : ">";
    },
    [...png]
  );
}

/** The sign a closed select paints. */
async function signOf(page: Page, select: Locator): Promise<"<" | ">"> {
  await select.evaluate((element: HTMLElement) => {
    element.style.border = "none";
    element.parentElement?.querySelector("svg")?.remove();
  });
  return signIn(page, await select.screenshot());
}

test("a stored comparison, on the Arabic form: its select paints the same sign", async ({
  page,
}) => {
  await open(page, `/admin/monitors/${ids.rules}/edit`);
  const signs = {
    "assertions.0.operator": "<",
    "assertions.1.operator": ">",
    "assertions.2.comparison": "<",
    "assertions.3.comparison": ">",
  } as const;
  for (const [name, sign] of Object.entries(signs)) {
    const select = page.locator(`select[name="${name}"]`);
    // biome-ignore lint/performance/noAwaitInLoops: one select after the other on the same page
    await expect(select).toHaveValue(sign);
    expect([name, await signOf(page, select)]).toEqual([name, sign]);
  }
});

test("a database's stored limit, on a phone in Arabic: the whole sign, then its number to its right", async ({
  page,
}) => {
  await page.setViewportSize({ height: 900, width: 390 });
  for (const comparison of ["<", ">", ">="] as const) {
    // biome-ignore lint/performance/noAwaitInLoops: one page after the other
    await open(page, `/admin/monitors/${ids.limits[comparison]}/edit`);
    const select = page.locator("select[name=comparison]");
    await expect(select).toHaveValue(comparison);
    const sign = await select.boundingBox();
    const number = await page.locator("input[name=expected]").boundingBox();
    expect(sign && number && sign.x + sign.width <= number.x).toBe(true);
    expect(sign?.width).toBeGreaterThanOrEqual(80);
    if (comparison !== ">=") {
      expect(await signOf(page, select)).toBe(comparison);
    }
  }
});

test("a CA certificate the server refuses: Save and Test open Advanced on its field", async ({
  page,
}) => {
  await open(page, "/admin/monitors/new");
  await page.fill("input[name=name]", "Partner");
  await page.fill("input[name=url]", "https://127.0.0.1:1/");
  await openAdvanced(page);
  const field = page.locator("textarea[name=caCertificates]");
  await field.fill(refusedCertificate);
  const advanced = page.locator("[data-slot=advanced]");
  for (const button of ["save-monitor", "test-now"]) {
    // biome-ignore lint/performance/noAwaitInLoops: one button after the other, each from a closed section
    await advanced.locator("> summary").click();
    await expect(advanced).not.toHaveAttribute("open");
    await page.click(`[data-slot=${button}]`);
    await expect(advanced).toHaveAttribute("open");
    await expect(field).toBeFocused();
    await expect(
      page.locator("[data-error-for='config.caCertificates']")
    ).toBeVisible();
  }
});

test("a copy of a monitor with a sign-in: Advanced is open on what must be typed again", async ({
  page,
}) => {
  await open(page, `/admin/monitors/new?copy=${ids.signedIn}`);
  await expect(
    page.locator("[data-slot=credentials-not-copied]")
  ).toBeVisible();
  await expect(page.locator("[data-name=auth]")).toBeVisible();
  // A database's sign-in is its connection URL, on the first screen.
  await page.goto(`${install.origin}/admin/monitors/new?copy=${ids.database}`);
  await expect(
    page.locator("[data-slot=credentials-not-copied]")
  ).toBeVisible();
  await expect(page.locator("input[name=connectionUrl]")).toBeVisible();
  await expect(page.locator("[data-slot=advanced]")).not.toHaveAttribute(
    "open"
  );
});

test("stored credentials the install key cannot open: Advanced is open on what a save would drop", async ({
  page,
}) => {
  await open(page, `/admin/monitors/${ids.signedIn}/edit`);
  await expect(page.locator("[data-name=auth]")).toBeVisible();
});

test("a save that would remove stored credentials: Advanced says so while it is closed too", async ({
  page,
}) => {
  await open(page, `/admin/monitors/${ids.signedIn}/edit`);
  const advanced = page.locator("[data-slot=advanced]");
  const closedLine = advanced.locator("[data-slot=advanced-warning]");
  await advanced.locator("> summary").click();
  await expect(advanced).not.toHaveAttribute("open");
  await expect(closedLine).toHaveCount(0);
  await page.fill("input[name=url]", "https://other.example.test/health");
  await expect(closedLine).toBeVisible();
  const said = (await closedLine.textContent()) ?? "";
  await advanced.locator("> summary").click();
  await expect(closedLine).toBeHidden();
  await expect(advanced.locator("[role=alert]")).toHaveText(said);
  // Back at the stored address, a save keeps them.
  await page.fill("input[name=url]", "http://127.0.0.1:1/health");
  await expect(advanced.locator("[role=alert]")).toHaveCount(0);
});

test("a monitor that cannot be read, its credentials neither: one line says what a save does to them", async ({
  page,
}) => {
  await open(page, `/admin/monitors/${ids.unreadable}/edit`);
  await expect(page.locator("[data-slot=unreadable-notice]")).toBeInViewport();
  await expect(page.locator("[data-slot=secrets-not-kept]")).toHaveCount(0);
  const advanced = page.locator("[data-slot=advanced]");
  await expect(advanced.locator("[role=alert]")).toBeVisible();
  await advanced.locator("> summary").click();
  await expect(advanced.locator("[data-slot=advanced-warning]")).toBeVisible();
});

test("a silent monitor's link: it lands on the channels, where one that wakes someone is not chosen", async ({
  page,
}) => {
  await open(page, `/admin/monitors/${ids.rules}`);
  await page.click("[data-slot=monitor-tells-no-one] a");
  await expectPath(page, `/admin/monitors/${ids.rules}/edit`);
  await expect(page.locator("#section-notifications")).toBeInViewport();
  await page.goto(`${install.origin}/admin/monitors/new`);
  const onCall = page.locator(`[data-channel="${ids.onCall}"]`);
  await expect(onCall).toBeVisible();
  await expect(onCall).toHaveAttribute("aria-checked", "false");
});

test("a refused choice under a closed Advanced: the focus goes to the choice", async ({
  page,
}) => {
  await open(page, "/admin/monitors/new");
  await chooseCheckType(page, "postgres");
  await page.fill("input[name=name]", "Orders");
  await page.fill(
    "input[name=connectionUrl]",
    "postgres://monitor@127.0.0.1:1/app"
  );
  const advanced = page.locator("[data-slot=advanced]");
  const main = page.locator("[data-location=main]");
  await openAdvanced(page);
  await main.click();
  await advanced.locator("> summary").click();
  await page.click("[data-slot=save-monitor]");
  await expect(main).toBeFocused();

  await page.click(`[data-location="${ids.probe}"]`);
  await advanced.locator("> summary").click();
  await page.click("[data-slot=save-monitor]");
  await expect(
    page.locator("[data-slot=monitor-share-credentials]")
  ).toBeFocused();
});

test("a Save the server did not answer, then a Test it refuses: the certificate is marked", async ({
  page,
}) => {
  await open(page, "/admin/monitors/new");
  await page.fill("input[name=name]", "Partner");
  await page.fill("input[name=url]", "https://127.0.0.1:1/");
  await openAdvanced(page);
  const field = page.locator("textarea[name=caCertificates]");
  await field.fill(refusedCertificate);
  const failed = page.locator("[data-slot=save-outcome][data-state=failed]");
  await page.route("**/*", (route) =>
    route.request().method() === "POST" ? route.abort() : route.continue()
  );
  await page.click("[data-slot=save-monitor]");
  await expect(failed).toBeVisible();
  await page.unrouteAll({ behavior: "wait" });
  await page.click("[data-slot=test-now]");
  await expect(
    page.locator("[data-error-for='config.caCertificates']")
  ).toBeVisible();
  await expect(field).toBeFocused();
});

test("a JSON rule on a monitor's page at 360 px: it breaks for want of room alone, never at its sign", async ({
  page,
}) => {
  await open(page, `/admin/monitors/${ids.queue}`);
  await page.setViewportSize({ height: 800, width: 360 });
  for (const button of await page.locator("[data-slot=check-details]").all()) {
    // biome-ignore lint/performance/noAwaitInLoops: one check after the other on the same page
    await button.click();
  }
  const rules = page.locator("[data-slot=check-record] dd", { hasText: "<=" });
  await expect(rules).toHaveCount(2);
  /** On how many lines the text from `start` to the rule's end stands. */
  const lines = (rule: Locator, start: string) =>
    rule.locator("[data-slot=token]").evaluate((token, text) => {
      const walker = document.createTreeWalker(token, NodeFilter.SHOW_TEXT);
      const tops = new Set<number>();
      let within = false;
      while (walker.nextNode()) {
        const node = walker.currentNode;
        const at = node.textContent?.indexOf(text) ?? -1;
        if (!(within || at >= 0)) {
          continue;
        }
        const range = document.createRange();
        range.selectNodeContents(node);
        if (!within) {
          range.setStart(node, at);
        }
        within = true;
        for (const { top } of range.getClientRects()) {
          tops.add(Math.round(top));
        }
      }
      return tops.size;
    }, start);
  expect(await lines(rules.nth(0), "queue.size")).toBe(1);
  expect(await lines(rules.nth(1), "<=")).toBe(1);
});

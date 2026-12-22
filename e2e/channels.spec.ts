// The notification channels pages and the monitor
// form's channel selection, on the built entry, signed in on the English
// server, with the webhook pointed at the run's receiver
// (e2e/support/sink.ts). The tests that build on one channel run in order;
// beside them, one case per chat channel type fills its declared fields, and
// two tests with channels of their own pin the switches and the refusals.

import type { Page } from "@playwright/test";
import {
  type MonitorInput,
  monitorEventKinds,
} from "@/shared/schemas/monitor.ts";
import { chooseChannelType } from "./support/channel-type.ts";
import { declineOffer, expect, expectPath, test } from "./support/fixtures.ts";
import {
  englishOrigin,
  operatorEmail,
  operatorPassword,
  sinkOrigin,
  sinkPort,
} from "./support/servers.ts";
import { type Install, spawnInstall } from "./support/spawn.ts";
import { openAdvanced } from "./support/status-page.ts";

// A token in the URL's path, as a Slack or Discord webhook carries one; the channel's name must not repeat it.
const run = Date.now().toString(36);
const token = `secret${run.split("").reverse().join("")}`;
const channelName = `Ops ${run}`;
const channelPath = /^\/admin\/channels\/[0-9a-f-]{36}$/;
const signingSecret = /^whsec_[A-Za-z0-9+/]{43}=$/;

/** A heartbeat monitor notifying no channel: it makes no request of its own. */
const silentMonitor: MonitorInput = {
  channels: [],
  config: {
    graceMs: 60_000,
    schedule: { everyMs: 3_600_000, kind: "every" },
    type: "heartbeat",
  },
  events: [...monitorEventKinds],
  intervalMs: 60_000,
  name: "Nightly backup",
  retries: 0,
  tags: [],
  timeoutMs: 10_000,
};

interface Received {
  readonly body: string;
  readonly headers: Record<string, string | undefined>;
  readonly path: string;
}

async function receivedAt(path: string): Promise<Received[]> {
  const response = await fetch(`${sinkOrigin}/received`);
  const all = (await response.json()) as Received[];
  return all.filter((each) => each.path === path);
}

/** Whether a send's Standard Webhooks signature verifies under the secret. */
async function signedBy(
  secret: string,
  got: Received | undefined
): Promise<boolean> {
  const headers = got?.headers ?? {};
  const key = await crypto.subtle.importKey(
    "raw",
    Buffer.from(secret.slice("whsec_".length), "base64"),
    { hash: "SHA-256", name: "HMAC" },
    false,
    ["verify"]
  );
  return crypto.subtle.verify(
    "HMAC",
    key,
    Buffer.from((headers["webhook-signature"] ?? "").slice(3), "base64"),
    new TextEncoder().encode(
      `${headers["webhook-id"]}.${headers["webhook-timestamp"]}.${got?.body}`
    )
  );
}

async function signIn(page: Page, origin = englishOrigin): Promise<void> {
  await page.goto(`${origin}/sign-in`);
  await page.fill("input[name=email]", operatorEmail);
  await page.fill("input[name=password]", operatorPassword);
  await page.click("form button[type=submit]");
  await expectPath(page, "/admin/monitors");
}

async function openChannel(page: Page): Promise<string> {
  await signIn(page);
  await page.goto(`${englishOrigin}/admin/channels`);
  await page
    .locator("[data-channel] [data-slot=channel-name]", {
      hasText: channelName,
    })
    .click();
  await expect.poll(() => new URL(page.url()).pathname).toMatch(channelPath);
  await expect(page.locator("[data-slot=channel-form]")).toBeVisible();
  return new URL(page.url()).pathname;
}

test.describe("one webhook channel, from its creation to its deletion", () => {
  test.describe.configure({ mode: "serial" });

  test("a new webhook channel stores its URL out of sight, and its page shows the signing secret and the URL's host", async ({
    page,
  }) => {
    await signIn(page);
    await page.goto(`${englishOrigin}/admin/channels`);
    await page.click("[data-slot=add-channel]");
    await expectPath(page, "/admin/channels/new");
    await chooseChannelType(page, "webhook");
    await page.fill("[data-slot=channel-form] input[name=name]", channelName);
    await declineOffer(page);
    await page.fill(
      "[data-slot=channel-form] input[name=url]",
      `${sinkOrigin}/ok/${token}`
    );
    await page.click("[data-slot=channel-form] button[type=submit]");
    await expect.poll(() => new URL(page.url()).pathname).toMatch(channelPath);
    await expect(page.locator("[data-slot=signing-secret]")).toHaveText(
      signingSecret
    );
    await expect(page.locator("[data-slot=channel-summary]")).toHaveText(
      `127.0.0.1:${sinkPort}`
    );
    await expect(
      page.locator("[data-slot=channel-form] input[name=url]")
    ).toHaveValue("");
    expect(await page.content()).not.toContain(token);
  });

  test("send test posts one signed channel.test to the receiver and lists it as sent", async ({
    page,
  }) => {
    await openChannel(page);
    const secret =
      (await page.locator("[data-slot=signing-secret]").textContent()) ?? "";
    await page.click("[data-slot=send-test]");
    await expect(
      page.locator("[data-slot=test-result][data-status=sent]")
    ).toBeVisible({ timeout: 15_000 });
    await expect(
      page.locator("[data-slot=recent-sends] [data-send][data-status=sent]")
    ).toHaveCount(1);
    const [got] = await receivedAt(`/ok/${token}`);
    expect(JSON.parse(got?.body ?? "{}").type).toBe("channel.test");
    expect(await signedBy(secret, got)).toBe(true);
  });

  test("a receiver that answers an error shows the failed send with its reason", async ({
    page,
  }) => {
    await openChannel(page);
    await page.fill(
      "[data-slot=channel-form] input[name=url]",
      `${sinkOrigin}/broken/${token}`
    );
    await page.click("[data-slot=channel-form] button[type=submit]");
    await expect(
      page.locator("[data-slot=save-outcome][data-state=saved]")
    ).toBeVisible();
    await page.click("[data-slot=send-test]");
    await expect(
      page.locator("[data-slot=test-result][data-status=failed]")
    ).toBeVisible({ timeout: 15_000 });
    await expect(
      page.locator("[data-slot=test-result] [data-reason=unexpected_status]")
    ).toBeVisible();
    await expect(
      page.locator("[data-slot=recent-sends] [data-send]")
    ).toHaveCount(2);
  });

  test("the list shows the channel with its host and its newest send", async ({
    page,
  }) => {
    await signIn(page);
    await page.goto(`${englishOrigin}/admin/channels`);
    const row = page.locator("[data-channel]", { hasText: channelName });
    await expect(row.locator("[data-slot=channel-summary]")).toHaveText(
      `127.0.0.1:${sinkPort}`
    );
    await expect(row.locator("[data-slot=last-send]")).toHaveAttribute(
      "data-status",
      "failed"
    );
  });

  test("a new monitor starts with the channel that applies to new monitors, and the operator can clear it", async ({
    page,
  }) => {
    const path = await openChannel(page);
    const id = path.split("/").at(-1) ?? "";
    await page.goto(`${englishOrigin}/admin/monitors/new`);
    const choice = page.locator(
      `[data-slot=monitor-channels] [role=checkbox][data-channel="${id}"]`
    );
    await expect(choice).toHaveAttribute("aria-checked", "true");
    await choice.click();
    await expect(choice).toHaveAttribute("aria-checked", "false");
  });

  test("deleting a channel asks first, then removes it from the list", async ({
    page,
  }) => {
    await openChannel(page);
    await page.click("[data-slot=delete-channel]");
    await page.click("[data-slot=confirm-delete]");
    await expectPath(page, "/admin/channels");
    await expect(
      page.locator("[data-channel]", { hasText: channelName })
    ).toHaveCount(0);
  });
});

interface ChatCase {
  /** The field of its body that holds the text or the topic, which the receiver checks. */
  readonly carries: string;
  readonly fields: Readonly<Record<string, string>>;
  /** Where the receiver gets its sends; absent for a platform the run cannot reach. */
  readonly path?: string;
  readonly summary: string;
  readonly type: string;
}

const chats: readonly ChatCase[] = [
  {
    carries: "text",
    fields: { url: `${sinkOrigin}/ok/slack-${token}` },
    path: `/ok/slack-${token}`,
    summary: `127.0.0.1:${sinkPort}`,
    type: "slack",
  },
  {
    carries: "content",
    fields: { url: `${sinkOrigin}/ok/discord-${token}` },
    path: `/ok/discord-${token}`,
    summary: `127.0.0.1:${sinkPort}`,
    type: "discord",
  },
  {
    carries: "topic",
    fields: { server: sinkOrigin, topic: `raaqeb-${run}` },
    path: "/",
    summary: `127.0.0.1:${sinkPort}`,
    type: "ntfy",
  },
  {
    carries: "chat_id",
    fields: {
      botToken: "123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw",
      chatId: "-1001234567890",
    },
    summary: "-1001234567890",
    type: "telegram",
  },
  {
    carries: "fallbackText",
    fields: { url: `${sinkOrigin}/ok/googlechat-${token}` },
    path: `/ok/googlechat-${token}`,
    summary: `127.0.0.1:${sinkPort}`,
    type: "googlechat",
  },
  {
    carries: "text",
    fields: { url: `${sinkOrigin}/ok/mattermost-${token}` },
    path: `/ok/mattermost-${token}`,
    summary: `127.0.0.1:${sinkPort}`,
    type: "mattermost",
  },
  {
    carries: "type",
    fields: { url: `${sinkOrigin}/ok/teams-${token}` },
    path: `/ok/teams-${token}`,
    summary: `127.0.0.1:${sinkPort}`,
    type: "teams",
  },
  {
    carries: "title",
    fields: {
      authorizationKey: `key-${token}`,
      url: `${sinkOrigin}/ok/gitlab-${token}`,
    },
    path: `/ok/gitlab-${token}`,
    summary: `127.0.0.1:${sinkPort}`,
    type: "gitlab",
  },
  {
    carries: "routing_key",
    fields: { routingKey: "R0uT1nGk3yR0uT1nGk3yR0uT1nGk3yAb" },
    summary: "events.pagerduty.com",
    type: "pagerduty",
  },
];

for (const chat of chats) {
  test(`a ${chat.type} channel's form draws the fields its type declares and saves them${chat.path === undefined ? "" : ", and its test reaches the receiver"}`, async ({
    page,
  }) => {
    await signIn(page);
    await page.goto(`${englishOrigin}/admin/channels/new`);
    await chooseChannelType(page, chat.type);
    const form = page.locator("[data-slot=channel-form]");
    await expect(
      form.locator("[role=radiogroup][data-name=locale]")
    ).toBeVisible();
    await form.locator("input[name=name]").fill(`${chat.type} ${run}`);
    await declineOffer(page);
    // Applying to no new monitor keeps every other spec's down monitor from sending to the platform's real host (Telegram's is fixed).
    const appliesToNew = form.locator(
      "[role=switch][aria-labelledby=appliesToNew-label]"
    );
    // A channel that wakes someone starts so.
    const wakes = ["gitlab", "ntfy", "pagerduty"].includes(chat.type);
    await expect(appliesToNew).toHaveAttribute("aria-checked", String(!wakes));
    if (!wakes) {
      await appliesToNew.click();
    }
    await expect(appliesToNew).toHaveAttribute("aria-checked", "false");
    // Filled one after another; the form redraws its fields on each input.
    await Object.entries(chat.fields).reduce(async (before, [name, value]) => {
      await before;
      const input = form.locator(`input[name=${name}]`);
      await expect(input).toBeVisible();
      await input.fill(value);
    }, Promise.resolve());
    await form.locator("button[type=submit]").click();
    await expect.poll(() => new URL(page.url()).pathname).toMatch(channelPath);
    await expect(page.locator("[data-slot=channel-summary]")).toHaveText(
      chat.summary
    );
    expect(await page.content()).not.toContain(token);
    if (chat.path === undefined) {
      return;
    }
    await page.click("[data-slot=send-test]");
    await expect(
      page.locator("[data-slot=test-result][data-status=sent]")
    ).toBeVisible({ timeout: 15_000 });
    // The test message names its channel, so this send is told from the other types' sends.
    const sends = (await receivedAt(chat.path)).map((each) =>
      JSON.parse(each.body)
    );
    expect(
      sends.filter(
        (each) =>
          typeof each[chat.carries] === "string" &&
          JSON.stringify(each).includes(`${chat.type} ${run}`)
      )
    ).toHaveLength(1);
  });
}

interface SavedTwiceCase {
  /** Each field and its value, in the order the form draws them: the email's password shows once a user name is typed. */
  readonly fields: readonly (readonly [string, string])[];
  /** The fields that empty after a save, whose stored value an empty field keeps. */
  readonly secrets: readonly string[];
  readonly type: string;
}

const savedTwice: readonly SavedTwiceCase[] = [
  {
    fields: [
      ["server", sinkOrigin],
      ["topic", `twice-${run}`],
      ["token", `tk_${run}`],
    ],
    secrets: ["topic", "token"],
    type: "ntfy",
  },
  {
    fields: [
      ["from", "alerts@example.com"],
      ["to", "ops@example.com"],
      ["host", "smtp.example.test"],
      ["port", "2525"],
      ["username", "alerts"],
      ["password", `pw-${run}`],
    ],
    secrets: ["password"],
    type: "email",
  },
  {
    fields: [
      ["botToken", "123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw"],
      ["chatId", "-1009876543210"],
    ],
    secrets: ["botToken"],
    type: "telegram",
  },
  {
    fields: [["routingKey", "R0uT1nGk3yR0uT1nGk3yR0uT1nGk3yAb"]],
    secrets: ["routingKey"],
    type: "pagerduty",
  },
];

// On an install of its own: an email channel on the English install would pass the setup check another spec reads.
test.describe("a channel saved twice", () => {
  let install: Install | undefined;
  test.beforeAll(async () => {
    install = await spawnInstall({ account: true });
  });
  test.afterAll(async () => {
    await install?.stop();
  });

  for (const saved of savedTwice) {
    test(`a ${saved.type} channel saved twice without a reload keeps every field it stored, its secrets kept`, async ({
      page,
    }) => {
      const origin = install?.origin ?? "";
      await signIn(page, origin);
      await page.goto(`${origin}/admin/channels/new`);
      await chooseChannelType(page, saved.type);
      const form = page.locator("[data-slot=channel-form]");
      const name = form.locator("input[name=name]");
      await name.fill(`Twice ${saved.type} ${run}`);
      // Filled one after another; the form redraws its fields on each input.
      await saved.fields.reduce(async (before, [field, value]) => {
        await before;
        await form.locator(`input[name=${field}]`).fill(value);
      }, Promise.resolve());
      await form.locator("button[type=submit]").click();
      await expect
        .poll(() => new URL(page.url()).pathname)
        .toMatch(channelPath);
      // The address changes before the stored channel's page commits; typed sooner, the rename lands in the new-channel form that is leaving.
      await expect(page.locator("[data-slot=send-test]")).toBeVisible();

      const saveAs = async (renamed: string) => {
        await name.fill(renamed);
        await form.locator("button[type=submit]").click();
        await expect(
          page.locator("[data-slot=save-outcome][data-state=saved]")
        ).toBeVisible();
      };
      await saveAs(`Once ${saved.type} ${run}`);
      await saveAs(`Twice ${saved.type} ${run}`);

      await page.reload();
      await expect(name).toHaveValue(`Twice ${saved.type} ${run}`);
      await Promise.all(
        saved.fields.map(([field, value]) =>
          expect(form.locator(`input[name=${field}]`)).toHaveValue(
            saved.secrets.includes(field) ? "" : value
          )
        )
      );
    });
  }
});

test("a channel moved to another server: its form says the secrets are not kept, and a save drops them", async ({
  page,
}) => {
  await signIn(page);
  await page.goto(`${englishOrigin}/admin/channels/new`);
  await chooseChannelType(page, "ntfy");
  await declineOffer(page);
  const form = page.locator("[data-slot=channel-form]");
  const field = (name: string) => form.locator(`input[name=${name}]`);
  const row = (name: string) =>
    form.locator("[data-slot=field]", { has: page.locator(`#${name}`) });
  const kept = "Stored. Leave it empty to keep it.";
  const dropped =
    "Left empty, the stored one is removed: it is for the old address.";
  await field("name").fill(`Moved ${run}`);
  await field("server").fill("https://old.example.test");
  await field("topic").fill(`topic-${run}`);
  await field("token").fill("tk_old");
  await form.locator("button[type=submit]").click();
  await expect.poll(() => new URL(page.url()).pathname).toMatch(channelPath);
  await expect(page.locator("[data-slot=send-test]")).toBeVisible();
  await expect(row("token")).toContainText(kept);

  // Another path on the same server keeps them.
  await field("server").fill("https://old.example.test/push");
  await expect(row("token")).toContainText(kept);
  await field("server").fill("https://new.example.test");
  await expect(row("token")).toContainText(dropped);
  await expect(row("topic")).not.toContainText(kept);
  await form.locator("button[type=submit]").click();
  await expect(row("topic")).toContainText("This field is required.");

  await field("topic").fill(`moved-${run}`);
  await form.locator("button[type=submit]").click();
  await expect(
    page.locator("[data-slot=save-outcome][data-state=saved]")
  ).toBeVisible();
  await page.reload();
  await expect(row("topic")).toContainText(kept);
  await expect(row("token")).not.toContainText(kept);
});

test("a channel that does not apply to new monitors starts unticked on the new-monitor form, and a renewed signing secret signs the next send", async ({
  page,
}) => {
  const path = `/ok/renew-${token}`;
  await signIn(page);
  await page.goto(`${englishOrigin}/admin/channels/new`);
  const form = page.locator("[data-slot=channel-form]");
  const appliesToNew = form.locator(
    "[role=switch][aria-labelledby=appliesToNew-label]"
  );
  await chooseChannelType(page, "webhook");
  await form.locator("input[name=name]").fill(`Renew ${run}`);
  await declineOffer(page);
  await expect(appliesToNew).toHaveAttribute("aria-checked", "true");
  await appliesToNew.click();
  await form.locator("input[name=url]").fill(`${sinkOrigin}${path}`);
  await form.locator("button[type=submit]").click();
  await expect.poll(() => new URL(page.url()).pathname).toMatch(channelPath);
  const channelPage = page.url();
  const id = new URL(channelPage).pathname.split("/").at(-1) ?? "";
  const before =
    (await page.locator("[data-slot=signing-secret]").textContent()) ?? "";
  await page.reload();
  await expect(appliesToNew).toHaveAttribute("aria-checked", "false");

  await page.goto(`${englishOrigin}/admin/monitors/new`);
  await expect(
    page.locator(
      `[data-slot=monitor-channels] [role=checkbox][data-channel="${id}"]`
    )
  ).toHaveAttribute("aria-checked", "false");

  await page.goto(channelPage);
  const renew = form.locator(
    "[role=switch][aria-labelledby=renewGenerated-label]"
  );
  await renew.click();
  await form.locator("button[type=submit]").click();
  await expect(
    page.locator("[data-slot=save-outcome][data-state=saved]")
  ).toBeVisible();
  const secret = page.locator("[data-slot=signing-secret]");
  await expect(secret).toHaveText(signingSecret);
  await expect(secret).not.toHaveText(before);
  // The switch is for one save; the next save keeps the new secret.
  await expect(renew).toHaveAttribute("aria-checked", "false");
  const after = (await secret.textContent()) ?? "";
  await page.click("[data-slot=send-test]");
  await expect(
    page.locator("[data-slot=test-result][data-status=sent]")
  ).toBeVisible({ timeout: 15_000 });
  const [got] = await receivedAt(path);
  expect(await signedBy(after, got)).toBe(true);
  expect(await signedBy(before, got)).toBe(false);
});

test("a phone's events: down and recovered at first, one added, and the monitor form names the rest", async ({
  page,
}) => {
  await signIn(page);
  await page.goto(`${englishOrigin}/admin/channels/new`);
  const form = page.locator("[data-slot=channel-form]");
  const advanced = form.locator("[data-slot=advanced]");
  const event = (kind: string) => form.locator(`[data-event=${kind}]`);
  await chooseChannelType(page, "slack");
  await expect(advanced).not.toHaveAttribute("open");
  await chooseChannelType(page, "ntfy");
  await expect(advanced).toHaveAttribute("open");
  await expect(event("recovered")).toHaveAttribute("aria-checked", "true");
  await expect(event("certificate_expiring")).toHaveAttribute(
    "aria-checked",
    "false"
  );
  await event("certificate_expiring").click();
  await form.locator("input[name=name]").fill(`Phone ${run}`);
  await form.locator("input[name=topic]").fill("raaqeb-events");
  await form.locator("button[type=submit]").click();
  await expect.poll(() => new URL(page.url()).pathname).toMatch(channelPath);
  const id = new URL(page.url()).pathname.split("/").at(-1) ?? "";
  await page.reload();
  await expect(advanced).toHaveAttribute("open");
  await expect(event("certificate_expiring")).toHaveAttribute(
    "aria-checked",
    "true"
  );
  await expect(event("domain_expiring")).toHaveAttribute(
    "aria-checked",
    "false"
  );

  await page.goto(`${englishOrigin}/admin/monitors/new`);
  await page.locator("input[name=url]").fill("https://www.example.com/");
  const missed = page.locator("[data-slot=events-not-taken]", {
    hasText: "Domain expiring",
  });
  await expect(missed).toHaveCount(0);
  const choice = page.locator(
    `[data-slot=monitor-channels] [role=checkbox][data-channel="${id}"]`
  );
  await choice.click();
  await expect(missed).toHaveText("Not sent here: Domain expiring");
  await openAdvanced(page);
  await page
    .locator("[data-slot=monitor-events] [data-event=domain_expiring]")
    .click();
  await expect(missed).toHaveCount(0);
});

test("a webhook's own header reaches the receiver, and its value never comes back to the form", async ({
  page,
}) => {
  const path = `/ok/headers-${token}`;
  await signIn(page);
  await page.goto(`${englishOrigin}/admin/channels/new`);
  const form = page.locator("[data-slot=channel-form]");
  const advanced = form.locator("[data-slot=advanced]");
  const name = form.locator("input[name='headers.0.name']");
  const value = form.locator("input[name='headers.0.value']");
  await chooseChannelType(page, "webhook");
  await form.locator("input[name=name]").fill(`Agent ${run}`);
  await form.locator("input[name=url]").fill(`${sinkOrigin}${path}`);
  await advanced.locator("summary").click();
  await form.locator("[data-slot=add-header]").click();
  await name.fill("Host");
  await value.fill("Bearer agent-51c0");
  // Closed over its refused field, the section opens on it.
  await advanced.locator("summary").click();
  await form.locator("button[type=submit]").click();
  await expect(form.locator("[data-error-for='headers.0.name']")).toBeVisible();
  await expect(name).toBeFocused();
  await name.fill("Authorization");
  await form.locator("button[type=submit]").click();
  await expect.poll(() => new URL(page.url()).pathname).toMatch(channelPath);
  await page.reload();
  await expect(advanced).toHaveAttribute("open");
  await expect(name).toHaveValue("Authorization");
  await expect(value).toHaveValue("");
  expect(await page.content()).not.toContain("agent-51c0");
  await page.click("[data-slot=send-test]");
  await expect(
    page.locator("[data-slot=test-result][data-status=sent]")
  ).toBeVisible({ timeout: 15_000 });
  const [got] = await receivedAt(path);
  expect(got?.headers.authorization).toBe("Bearer agent-51c0");
  expect(JSON.parse(got?.body ?? "")).toMatchObject({
    text: "Test message from Raaqeb",
    type: "channel.test",
  });
});

test("the type picker by keyboard: a search by a common name, Enter and the type's fields", async ({
  page,
}) => {
  await signIn(page);
  await page.goto(`${englishOrigin}/admin/channels/new`);
  const field = page.locator("[data-slot=channel-type-picker]");
  await field.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("[data-slot=channel-type-search]")).toBeFocused();
  await page.keyboard.type("sms");
  await expect(page.locator("[role=option]")).toHaveCount(1);
  await page.keyboard.press("Enter");
  await expect(page.locator("[role=option]")).toHaveCount(0);
  await expect(field).toBeFocused();
  await expect(page.locator("input[name=accountSid]")).toBeVisible();
  // Escape closes the list and keeps the choice.
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await expect(page.locator("[role=option]")).toHaveCount(0);
  await expect(page.locator("input[name=accountSid]")).toBeVisible();
});

test("a save with a type missing or a value refused: each field is marked and nothing is stored", async ({
  page,
}) => {
  const name = `Refused ${run}`;
  await signIn(page);
  await page.goto(`${englishOrigin}/admin/channels/new`);
  const form = page.locator("[data-slot=channel-form]");
  const invalid = (field: string) =>
    form.locator(`[name=${field}][aria-invalid=true]`);
  const refused = page.locator(
    "[data-slot=save-outcome][data-state=failed][data-reason=invalid]"
  );
  // Nothing is chosen for the operator: a save asks for the type.
  await form.locator("input[name=name]").fill("x");
  await form.locator("button[type=submit]").click();
  const type = form.locator(
    "[data-slot=channel-type-picker][aria-invalid=true]"
  );
  await expect(type).toBeFocused();
  await expect(form.locator("input[name=url]")).toHaveCount(0);
  await chooseChannelType(page, "webhook");
  await expect(type).toHaveCount(0);
  await form.locator("input[name=name]").fill("");
  await form.locator("input[name=url]").fill("not a url");
  await form.locator("button[type=submit]").click();
  await expect(invalid("url")).toBeVisible();
  await expect(invalid("name")).toBeVisible();
  await expect(refused).toBeVisible();
  // The first marked field takes the focus, and a refusal clears as its field is edited, without another save.
  await expect(form.locator("input[name=name]")).toBeFocused();
  await form.locator("input[name=name]").fill(name);
  await expect(invalid("name")).toHaveCount(0);
  await expect(invalid("url")).toBeVisible();
  await form.locator("input[name=url]").fill("https://example.test/hook");
  await expect(invalid("url")).toHaveCount(0);

  await chooseChannelType(page, "email");
  await form.locator("input[name=from]").fill("not-an-address");
  await form.locator("input[name=to]").fill("ops@example.com");
  await form.locator("button[type=submit]").click();
  await expect(invalid("from")).toBeVisible();
  await expect(invalid("from")).toBeFocused();
  await expect(invalid("host")).toBeVisible();
  await expect(invalid("to")).toHaveCount(0);
  await expect(invalid("name")).toHaveCount(0);
  await expect(refused).toBeVisible();
  await expectPath(page, "/admin/channels/new");

  await page.goto(`${englishOrigin}/admin/channels`);
  await expect(page.locator("[data-channel]", { hasText: name })).toHaveCount(
    0
  );
});

// The journey of a first install: the monitor is added before the first channel, on an install of its own.
test("the first channel is saved onto the monitor that has none, which says no one is told until then", async ({
  page,
}) => {
  const install = await spawnInstall({
    account: true,
    records: async (storage) => {
      await storage.monitors.create(silentMonitor);
    },
  });
  try {
    await signIn(page, install.origin);
    const quiet = page.locator("[data-slot=monitor-tells-no-one]");
    const step = page.locator(
      "[data-slot=getting-started] [data-line=channel]"
    );
    await expect(quiet).toHaveCount(1);
    await expect(step).toHaveAttribute("data-done", "false");
    await page.click("[data-slot=monitor-name]");
    await expect(
      page.locator(
        "[data-slot=monitor-summary] [data-slot=monitor-tells-no-one]"
      )
    ).toBeVisible();

    await page.goto(`${install.origin}/admin/channels/new`);
    const offer = page.locator(
      "[role=switch][aria-labelledby=appliesToMonitors-label]"
    );
    await chooseChannelType(page, "pagerduty");
    await expect(page.locator("#appliesToNew")).not.toBeChecked();
    await expect(offer).toBeChecked();
    // The answer is about the monitors, so another type keeps it.
    await offer.uncheck();
    await chooseChannelType(page, "webhook");
    await expect(page.locator("#appliesToNew")).toBeChecked();
    await expect(offer).not.toBeChecked();
    await offer.check();
    // A channel with Down off would leave them telling no one.
    const down = page.locator("[data-slot=channel-events] [data-event=down]");
    await page.click("[data-slot=advanced] summary");
    await down.click();
    await expect(offer).toHaveCount(0);
    await down.click();
    await expect(offer).toBeChecked();
    await page.fill("[data-slot=channel-form] input[name=name]", "First");
    await page.fill(
      "[data-slot=channel-form] input[name=url]",
      `${sinkOrigin}/ok/first`
    );
    await page.click("[data-slot=channel-form] button[type=submit]");
    await expect.poll(() => new URL(page.url()).pathname).toMatch(channelPath);

    await page.goto(`${install.origin}/admin/monitors`);
    await expect(step).toHaveAttribute("data-done", "true");
    await expect(quiet).toHaveCount(0);
    await page.click("[data-slot=monitor-name]");
    await expect(page.locator("[data-slot=monitor-summary]")).toBeVisible();
    await expect(quiet).toHaveCount(0);

    // Every monitor has a channel now, so a second one offers nothing.
    await page.goto(`${install.origin}/admin/channels/new`);
    await chooseChannelType(page, "webhook");
    await expect(page.locator("#appliesToNew")).toBeVisible();
    await expect(offer).toHaveCount(0);
  } finally {
    await install.stop();
  }
});

test("the first channel, saved with its switch on: a target killed after it sends its message there", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const target = Bun.serve({
    fetch: () => new Response("up"),
    hostname: "127.0.0.1",
    port: 0,
  });
  const install = await spawnInstall({
    account: true,
    records: async (storage) => {
      await storage.monitors.create({
        ...silentMonitor,
        config: { host: "127.0.0.1", port: target.port ?? 0, type: "tcp" },
        intervalMs: 20_000,
        name: "Checkout",
      });
    },
  });
  const path = `/ok/killed-${run}`;
  try {
    await signIn(page, install.origin);
    await expect(
      page.locator("[data-monitor] [data-slot=monitor-state][data-state=up]")
    ).toHaveCount(1, { timeout: 30_000 });
    await page.goto(`${install.origin}/admin/channels/new`);
    await chooseChannelType(page, "webhook");
    await expect(page.locator("#appliesToMonitors")).toBeChecked();
    await page.fill("[data-slot=channel-form] input[name=name]", "First");
    await page.fill(
      "[data-slot=channel-form] input[name=url]",
      `${sinkOrigin}${path}`
    );
    await page.click("[data-slot=channel-form] button[type=submit]");
    await expect.poll(() => new URL(page.url()).pathname).toMatch(channelPath);
    await target.stop(true);
    await expect
      .poll(async () => (await receivedAt(path)).length, { timeout: 60_000 })
      .toBe(1);
    const [message] = await receivedAt(path);
    expect(JSON.parse(message?.body ?? "")).toMatchObject({
      data: { monitor: { name: "Checkout" } },
      type: "monitor.down",
    });
  } finally {
    await install.stop();
    await target.stop(true);
  }
});

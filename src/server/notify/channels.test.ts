import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { authEmailChannelOf } from "@/server/auth/mail.ts";
import { scratchInstallKey } from "@/server/boot/fixture.ts";
import { encrypt } from "@/server/boot/installkey.ts";
import { timeZone } from "@/server/settings/clock.ts";
import { notificationHold } from "@/server/settings/hold.ts";
import {
  landingAfterRead,
  runSql,
  scratchDatabase,
} from "@/server/storage/fixture.ts";
import {
  type DatabaseLocation,
  openStorage,
  type Storage,
} from "@/server/storage/storage.ts";
import type { MessageId } from "@/shared/i18n/messages.ts";
import {
  type Channel,
  type ChannelInput,
  type ChannelSaveResult,
  signingSecretShape,
} from "@/shared/schemas/channel.ts";
import type { Issue } from "@/shared/schemas/issue.ts";
import {
  type MonitorInput,
  monitorEventKinds,
} from "@/shared/schemas/monitor.ts";
import type { DeliverIo } from "./channel.ts";
import {
  channelFormFor,
  createChannel,
  deleteChannel,
  editChannel,
  listChannels,
  readChannelForm,
  readChannelOffer,
  recentShown,
  sendTest,
} from "./channels.ts";
import { bodyText, fakeSmtp, parse } from "./fixture.ts";
import { openSecrets } from "./secrets.ts";
import { signWebhook } from "./webhook.ts";

const key = await scratchInstallKey();

let open:
  | {
      storage: Storage;
      cleanup: () => Promise<void>;
      location: DatabaseLocation;
    }
  | undefined;

async function storage(): Promise<Storage> {
  const scratch = await scratchDatabase();
  const opened = await openStorage(scratch.location);
  if (!opened.ok) {
    throw new Error(opened.message);
  }
  open = {
    cleanup: scratch.cleanup,
    location: scratch.location,
    storage: opened.storage,
  };
  return opened.storage;
}

afterEach(async () => {
  if (open) {
    await open.storage.close();
    await open.cleanup();
    open = undefined;
  }
});

/** A receiver that answers 200 on /ok and 500 elsewhere, and keeps what it got. */
const received: { body: string; headers: Headers; path: string }[] = [];
const receiver: Bun.Server<undefined> = Bun.serve({
  fetch: async (request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    received.push({
      body: await request.text(),
      headers: request.headers,
      path: pathname,
    });
    return new Response(null, { status: pathname === "/ok" ? 200 : 500 });
  },
  port: 0,
});
afterAll(() => receiver.stop(true));
const origin = `http://127.0.0.1:${receiver.port}`;
const live: DeliverIo = { fetch, now: Date.now };

const token = "T0kenInThePath9f3a";
const url = `https://hooks.example.test/services/${token}`;

const ops: ChannelInput = {
  appliesToNew: true,
  name: "فريق التشغيل",
  type: "webhook",
  values: { url },
};

async function created(store: Storage, input: ChannelInput = ops) {
  const result = await createChannel(store, key, input);
  if (!result.ok) {
    throw new Error(`create refused: ${result.reason}`);
  }
  return result.channel;
}

async function secretsOf(store: Storage, id: string) {
  return openSecrets(key, (await store.channels.credentialsOf(id)) ?? "");
}

/** A refusal as invalid that names these parts of the input. */
const refusedAt = (...issues: Issue[]) => ({
  issues,
  ok: false as const,
  reason: "invalid" as const,
});
const missing = (field: string): Issue => ({
  code: "required",
  path: ["values", field],
});
/** A value refused in the words of its field. */
const misfit = (field: string, id: MessageId): Issue => ({
  code: "channel_value",
  id,
  path: ["values", field],
});

describe("a channel's credentials at rest", () => {
  test("credentials are unreadable in the database file and readable through the repository", async () => {
    const store = await storage();
    const channel = await created(store);
    const [row] = await runSql(
      open?.location ?? { backend: "sqlite", file: "" },
      "SELECT * FROM channels WHERE id = ?",
      [channel.id]
    );
    const text = JSON.stringify(row);
    expect(text).not.toContain(token);
    expect(text).not.toContain("whsec_");
    if (open?.location.backend === "sqlite") {
      const { file } = open.location;
      for (const path of [file, `${file}-wal`]) {
        // biome-ignore lint/performance/noAwaitInLoops: two files, read one after the other
        const bytes = (await Bun.file(path).exists())
          ? await Bun.file(path).text()
          : "";
        expect(bytes).not.toContain(token);
        expect(bytes).not.toContain("whsec_");
      }
    }
    const secrets = await secretsOf(store, channel.id);
    expect(secrets?.url).toBe(url);
    expect(secrets?.secret).toMatch(signingSecretShape);
  });
});

describe("the channels module", () => {
  test("a new channel gets its signing secret, and its page shows the secret and the URL's host, never the URL", async () => {
    const store = await storage();
    const channel = await created(store);
    expect(channel).toMatchObject({
      appliesToNew: true,
      config: {},
      locale: undefined,
      name: "فريق التشغيل",
      type: "webhook",
    });
    const read = await readChannelForm(store, key, channel.id);
    expect(read.ok).toBe(true);
    if (read.ok) {
      expect(read.form.generated.secret).toMatch(signingSecretShape);
      expect(read.form.generated.secret).toBe(
        (await secretsOf(store, channel.id))?.secret ?? ""
      );
      expect(read.form.kept).toEqual(["url"]);
      expect(read.form.locked).toBe(false);
      expect(read.form.summary).toBe("hooks.example.test");
      expect(JSON.stringify(read.form)).not.toContain(token);
    }
    expect(await readChannelForm(store, key, "nope")).toEqual({
      ok: false,
      reason: "not_found",
    });
  });

  test("a role that does not edit channels sees that a signing secret is stored, never the secret", async () => {
    const store = await storage();
    const channel = await created(store);
    const read = await readChannelForm(store, key, channel.id);
    const hidden = channelFormFor(read, { locked: false, reveal: false });
    expect(hidden.ok && hidden.form.generated).toEqual({});
    expect(hidden.ok && hidden.form.withheld).toEqual(["secret"]);
    expect(JSON.stringify(hidden)).not.toContain("whsec_");
    const shown = channelFormFor(read, { locked: true, reveal: true });
    expect(shown.ok && shown.form.generated.secret).toMatch(signingSecretShape);
    expect(shown.ok && shown.form.locked).toBe(true);
    expect(
      channelFormFor(
        { ok: false, reason: "not_found" },
        {
          locked: false,
          reveal: false,
        }
      )
    ).toEqual({ ok: false, reason: "not_found" });
  });

  test("a channel with a value missing or out of shape is refused and nothing is stored", async () => {
    const store = await storage();
    const refused: [Record<string, string>, Issue][] = [
      [{}, missing("url")],
      [{ url: "ftp://example.test/" }, misfit("url", "channel_refused_url")],
      [{ url: "" }, missing("url")],
    ];
    for (const [values, issue] of refused) {
      // biome-ignore lint/performance/noAwaitInLoops: each refusal is checked alone
      expect(await createChannel(store, key, { ...ops, values })).toEqual(
        refusedAt(issue)
      );
    }
    expect(await store.channels.list()).toEqual([]);
  });

  test("an ntfy server with a path, and a PagerDuty key of 33 characters, are refused naming the field", async () => {
    const store = await storage();
    expect(
      await createChannel(store, key, {
        ...ops,
        type: "ntfy",
        values: { server: "https://ntfy.example.test/path", topic: "alerts" },
      })
    ).toEqual(refusedAt(misfit("server", "channel_refused_server")));
    expect(
      await createChannel(store, key, {
        ...ops,
        type: "pagerduty",
        values: { routingKey: "0123456789abcdef0123456789abcdef0" },
      })
    ).toEqual(refusedAt(misfit("routingKey", "channel_refused_routing_key")));
    expect(await store.channels.list()).toEqual([]);
  });

  test("a choice the field does not offer is refused with the ones it does", async () => {
    const store = await storage();
    expect(
      await createChannel(store, key, {
        ...ops,
        type: "newrelic",
        values: { licenseKey: "a-key", region: "moon" },
      })
    ).toEqual(
      refusedAt({
        code: "unknown_option",
        path: ["values", "region"],
        values: { options: "us, eu, jp" },
      })
    );
  });

  test("every field that is missing or out of shape is named, not the first alone", async () => {
    const store = await storage();
    expect(
      await createChannel(store, key, {
        ...ops,
        type: "ntfy",
        values: { server: "https://ntfy.example.test/path", topic: "a b" },
      })
    ).toEqual(
      refusedAt(
        misfit("server", "channel_refused_server"),
        misfit("topic", "channel_refused_topic")
      )
    );
  });

  test("an edit that leaves the URL out keeps it, a typed URL replaces it, and the signing secret stays", async () => {
    const store = await storage();
    const channel = await created(store);
    const before = await secretsOf(store, channel.id);
    const kept = await editChannel(store, key, channel.id, {
      ...ops,
      appliesToNew: false,
      locale: "en",
      name: "Ops",
      values: {},
    });
    expect(kept.ok && kept.channel).toMatchObject({
      appliesToNew: false,
      locale: "en",
      name: "Ops",
    });
    expect(await secretsOf(store, channel.id)).toEqual(before);
    const other = "https://other.example.test/hook";
    await editChannel(store, key, channel.id, {
      ...ops,
      values: { url: other },
    });
    expect(await secretsOf(store, channel.id)).toEqual({
      secret: before?.secret ?? "",
      url: other,
    });
  });

  test("a save while another moves the channel leaves the old server no token typed for the new", async () => {
    const store = await storage();
    const at = (host: string, held?: string): ChannelInput => ({
      ...ops,
      type: "gotify",
      values: {
        server: `https://${host}.example.test`,
        ...(held && { token: held }),
      },
    });
    const { id } = await created(store, at("old", "old"));
    const channels = landingAfterRead(store.channels, () =>
      editChannel(store, key, id, at("new", "new"))
    );
    await editChannel({ ...store, channels }, key, id, at("old"));
    expect((await store.channels.find(id))?.config).toEqual({
      server: "https://old.example.test",
    });
    expect(await secretsOf(store, id)).toEqual({ token: "old" });
  });

  test("an edit whose URL is misspelled: refused, and the stored URL stays", async () => {
    const store = await storage();
    const channel = await created(store);
    const before = await secretsOf(store, channel.id);
    expect(
      await editChannel(store, key, channel.id, {
        ...ops,
        name: "Ops",
        values: { ulr: "https://other.example.test/hook" },
      })
    ).toEqual(
      refusedAt({
        code: "unknown_key",
        path: ["values"],
        values: { keys: "ulr" },
      })
    );
    expect(await secretsOf(store, channel.id)).toEqual(before);
    expect((await store.channels.find(channel.id))?.name).toBe(ops.name);
  });

  test("asking for a new signing secret replaces it on save", async () => {
    const store = await storage();
    const channel = await created(store);
    const before = await secretsOf(store, channel.id);
    await editChannel(
      store,
      key,
      channel.id,
      { ...ops, values: {} },
      { renewGenerated: true }
    );
    const after = await secretsOf(store, channel.id);
    expect(after?.secret).toMatch(signingSecretShape);
    expect(after?.secret).not.toBe(before?.secret ?? "");
    expect(after?.url).toBe(url);
  });

  test("an edit cannot change the type, and an unknown channel is not found", async () => {
    const store = await storage();
    const channel = await created(store);
    const retyped: ChannelInput = { ...ops, type: "slack" };
    expect(await editChannel(store, key, channel.id, retyped)).toEqual(
      refusedAt({ code: "channel_type_change", path: ["type"] })
    );
    expect(await editChannel(store, key, "nope", ops)).toEqual({
      ok: false,
      reason: "not_found",
    });
  });

  test("secrets the install key cannot open are replaced by typed ones, and an edit that keeps them is refused", async () => {
    const store = await storage();
    const channel = await store.channels.create(
      {
        appliesToNew: false,
        config: {},
        locale: undefined,
        name: "x",
        type: "webhook",
      },
      await encrypt(await scratchInstallKey(), JSON.stringify({ url }))
    );
    expect(
      await editChannel(store, key, channel.id, { ...ops, values: {} })
    ).toEqual(refusedAt(missing("url")));
    const typed = await editChannel(store, key, channel.id, ops);
    expect(typed.ok).toBe(true);
    expect((await secretsOf(store, channel.id))?.url).toBe(url);
    expect((await secretsOf(store, channel.id))?.secret).toMatch(
      signingSecretShape
    );
  });

  test("the list names each channel with its URL's host and its newest notification", async () => {
    const store = await storage();
    const first = await created(store);
    const second = await created(store, {
      ...ops,
      name: "second",
      values: { url: `${origin}/ok` },
    });
    await sendTest(store, key, live, second.id);
    const listed = await listChannels(store, key);
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.channels.map((item) => item.channel.id)).toEqual([
        first.id,
        second.id,
      ]);
      expect(listed.channels.map((item) => item.summary)).toEqual([
        "hooks.example.test",
        `127.0.0.1:${receiver.port}`,
      ]);
      expect(listed.channels[0]?.last).toBeUndefined();
      expect(listed.channels[1]?.last?.status).toBe("sent");
    }
  });

  test("a stored channel this version cannot read makes the list name it", async () => {
    const store = await storage();
    const channel = await created(store);
    await runSql(
      open?.location ?? { backend: "sqlite", file: "" },
      "UPDATE channels SET type = ? WHERE id = ?",
      ["opsgenie", channel.id]
    );
    expect(await listChannels(store, key)).toEqual({
      id: channel.id,
      ok: false,
      reason: "corrupt",
    });
  });

  test("deleting a channel answers whether it existed", async () => {
    const store = await storage();
    const channel = await created(store);
    expect(await deleteChannel(store, channel.id)).toEqual({ ok: true });
    expect(await deleteChannel(store, channel.id)).toEqual({
      ok: false,
      reason: "not_found",
    });
    expect(await store.channels.find(channel.id)).toBeUndefined();
  });

  test("a webhook channel no monitor notifies: no write to it moves the change counter", async () => {
    const store = await storage();
    const before = await store.changeCounter();
    const channel = await created(store);
    await editChannel(store, key, channel.id, { ...ops, values: {} });
    await deleteChannel(store, channel.id);
    expect(await store.changeCounter()).toBe(before);
  });

  test("a channel a monitor notifies: giving it and deleting it each move the change counter", async () => {
    const store = await storage();
    await store.monitors.create({
      channels: [],
      config: {
        schedule: { everyMs: 3_600_000, kind: "every" },
        type: "heartbeat",
      },
      events: [...monitorEventKinds],
      intervalMs: 60_000,
      name: "API",
      retries: 0,
      tags: [],
      timeoutMs: 10_000,
    });
    const before = await store.changeCounter();
    const { id } = channelOf(
      await createChannel(store, key, ops, { forSilentMonitors: true })
    );
    expect(await store.changeCounter()).toBe(before + 1);
    expect(await deleteChannel(store, id)).toEqual({ ok: true });
    expect(await deleteChannel(store, id)).toMatchObject({ ok: false });
    expect(await store.changeCounter()).toBe(before + 2);
  });

  test("a database that does not answer is unavailable, never a throw", async () => {
    const store = await storage();
    const failing = () => Promise.reject(new Error("database gone"));
    const broken: Storage = {
      ...store,
      channels: {
        create: failing,
        credentialsOf: failing,
        find: failing,
        findSealed: failing,
        list: failing,
        remove: failing,
        update: failing,
      },
    };
    const unavailable = { ok: false, reason: "unavailable" } as const;
    expect(await listChannels(broken, key)).toEqual(unavailable);
    expect(await readChannelForm(broken, key, "x")).toEqual(unavailable);
    expect(await createChannel(broken, key, ops)).toEqual(unavailable);
    expect(await editChannel(broken, key, "x", ops)).toEqual(unavailable);
    expect(await deleteChannel(broken, "x")).toEqual(unavailable);
    expect(await sendTest(broken, key, live, "x")).toEqual(unavailable);
  });
});

describe("send test", () => {
  test("while a save moves the channel gives the old server no token typed for the new", async () => {
    const store = await storage();
    const at = (host: string): ChannelInput => ({
      ...ops,
      type: "gotify",
      values: { server: `https://${host}.example.test`, token: host },
    });
    const { id } = await created(store, at("old"));
    const channels = landingAfterRead(store.channels, () =>
      editChannel(store, key, id, at("new"))
    );
    const sent: string[] = [];
    const recording = ((address: string | URL, init?: RequestInit) => {
      const held = new Headers(init?.headers).get("x-gotify-key");
      sent.push(`${held} ${new URL(address).host}`);
      return Promise.resolve(new Response(null));
    }) as typeof fetch;
    await sendTest(
      { ...store, channels },
      key,
      { fetch: recording, now: Date.now },
      id
    );
    expect(sent).toHaveLength(1);
    expect(["old old.example.test", "new new.example.test"]).toContain(
      sent[0] ?? ""
    );
  });

  test("sends one signed channel.test through the channel's delivery path and records it as a sent test", async () => {
    const store = await storage();
    const channel = await created(store, {
      ...ops,
      values: { url: `${origin}/ok` },
    });
    received.length = 0;
    const result = await sendTest(store, key, live, channel.id);
    expect(result.ok).toBe(true);
    if (!result.ok) {
      return;
    }
    expect(result.send).toMatchObject({
      attempts: 1,
      channelId: channel.id,
      kind: "test",
      status: "sent",
    });
    expect(result.send.payload).toMatchObject({
      data: { channel: { id: channel.id, name: "فريق التشغيل" } },
      type: "channel.test",
    });
    expect(received).toHaveLength(1);
    const [got] = received;
    const secret = (await secretsOf(store, channel.id))?.secret ?? "";
    expect(got?.headers.get("webhook-signature")).toBe(
      await signWebhook(
        secret,
        got?.headers.get("webhook-id") ?? "",
        Number(got?.headers.get("webhook-timestamp")),
        got?.body ?? ""
      )
    );
    expect(got?.headers.get("webhook-id")).toBe(result.send.id);
    const read = await readChannelForm(store, key, channel.id);
    expect(read.ok && read.form.recent.map((send) => send.id)).toEqual([
      result.send.id,
    ]);
  });

  test("under a notification hold a test message still goes and is recorded as sent", async () => {
    const store = await storage();
    await store.settings.set(notificationHold, 1_760_000_000_000);
    const channel = await created(store, {
      ...ops,
      values: { url: `${origin}/ok` },
    });
    received.length = 0;
    const result = await sendTest(store, key, live, channel.id);
    expect(result).toMatchObject({ ok: true, send: { status: "sent" } });
    expect(received.map((each) => each.path)).toEqual(["/ok"]);
  });

  test("a receiver that answers an error is a failed test with its reason, tried once and never queued", async () => {
    const store = await storage();
    const channel = await created(store, {
      ...ops,
      values: { url: `${origin}/broken` },
    });
    const result = await sendTest(store, key, live, channel.id);
    expect(result.ok && result.send).toMatchObject({
      attempts: 1,
      kind: "test",
      nextAttemptAt: undefined,
      status: "failed",
    });
    expect(result.ok && result.send.failure?.reason).toBe("unexpected_status");
    expect(await store.notifications.nextDueAt()).toBeUndefined();
  });

  test("an unknown channel is not found", async () => {
    const store = await storage();
    expect(await sendTest(store, key, live, "nope")).toEqual({
      ok: false,
      reason: "not_found",
    });
  });

  test("the channel page lists its newest sends first, at most twenty", async () => {
    const store = await storage();
    const channel = await created(store, {
      ...ops,
      values: { url: `${origin}/ok` },
    });
    for (let n = 0; n < recentShown + 2; n += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: each test send is recorded after the one before
      await sendTest(store, key, live, channel.id);
    }
    expect(recentShown).toBe(20);
    const read = await readChannelForm(store, key, channel.id);
    expect(read.ok && read.form.recent).toHaveLength(20);
    if (read.ok) {
      const times = read.form.recent.map((send) => send.queuedAt);
      expect(times).toEqual([...times].sort((a, b) => b - a));
    }
  });
});

describe("send test on a channel the install key cannot open", () => {
  test("fails without reaching the network and records why", async () => {
    const store = await storage();
    const channel = await store.channels.create(
      {
        appliesToNew: false,
        config: {},
        locale: undefined,
        name: "x",
        type: "webhook",
      },
      await encrypt(
        await scratchInstallKey(),
        JSON.stringify({ url: `${origin}/ok` })
      )
    );
    received.length = 0;
    const result = await sendTest(store, key, live, channel.id);
    expect(result.ok && result.send.status).toBe("failed");
    expect(result.ok && result.send.failure?.reason).toBe("unknown");
    expect(received).toEqual([]);
  });

  test("the channel's page still opens, with no summary of what it reaches", async () => {
    const store = await storage();
    const channel = await store.channels.create(
      {
        appliesToNew: false,
        config: {},
        locale: undefined,
        name: "x",
        type: "webhook",
      },
      await encrypt(
        await scratchInstallKey(),
        JSON.stringify({ url: `${origin}/ok` })
      )
    );
    const read = await readChannelForm(store, key, channel.id);
    expect(read.ok && read.form.summary).toBe("");
  });
});

describe("send test keeps the recent sends bounded", () => {
  test("a channel keeps its newest fifty finished sends after many tests", async () => {
    const store = await storage();
    const channel = await created(store, {
      ...ops,
      values: { url: `${origin}/ok` },
    });
    for (let n = 0; n < 52; n += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: each test send is recorded after the one before
      await sendTest(store, key, live, channel.id);
    }
    expect(await store.notifications.recent(channel.id, 100)).toHaveLength(50);
  });
});

const mail = (values: Readonly<Record<string, string>>): ChannelInput => ({
  appliesToNew: true,
  name: "بريد الفريق",
  type: "email",
  values: {
    from: "Raaqeb <alerts@example.test>",
    host: "127.0.0.1",
    port: "25",
    security: "none",
    to: "ops@example.test",
    ...values,
  },
});

describe("an email channel", () => {
  test("its page says whether sign-in mail goes through it, so deleting it warns: the first one made does, a later one does not", async () => {
    const store = await storage();
    const first = await created(store, mail({}));
    const later = await created(store, mail({}));
    const signIn = async (id: string) => {
      const read = await readChannelForm(store, key, id);
      return read.ok ? read.form.signIn : undefined;
    };
    expect(await signIn(first.id)).toBe(true);
    expect(await signIn(later.id)).toBe(false);
  });

  test("is made even when its choice for sign-in mail cannot be recorded: sign-in mail goes through none until the next start records it", async () => {
    const store = await storage();
    const unrecorded: Storage = {
      ...store,
      settings: {
        ...store.settings,
        set: () => Promise.reject(new Error("database gone")),
      },
    };
    const log = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const made = await createChannel(unrecorded, key, mail({}));
      expect(made.ok && made.channel.name).toBe(mail({}).name);
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
    expect(await authEmailChannelOf(store)).toBeUndefined();
  });

  test("its password is unreadable in the database and readable through the repository; its server stays in clear", async () => {
    const store = await storage();
    const channel = await created(
      store,
      mail({
        password: "Sm7pPassw0rd",
        security: "starttls",
        username: "alerts",
      })
    );
    const [row] = await runSql(
      open?.location ?? { backend: "sqlite", file: "" },
      "SELECT * FROM channels WHERE id = ?",
      [channel.id]
    );
    expect(JSON.stringify(row)).not.toContain("Sm7pPassw0rd");
    expect(channel.config).toEqual({
      from: "Raaqeb <alerts@example.test>",
      host: "127.0.0.1",
      port: "25",
      security: "starttls",
      to: "ops@example.test",
      username: "alerts",
    });
    expect(await secretsOf(store, channel.id)).toEqual({
      password: "Sm7pPassw0rd",
    });
    const read = await readChannelForm(store, key, channel.id);
    expect(read.ok && read.form.kept).toEqual(["password"]);
    expect(read.ok && read.form.summary).toBe("ops@example.test");
  });

  test("send test reaches the SMTP server through the channel's own path, with times in the install zone", async () => {
    const store = await storage();
    await store.settings.set(timeZone, "Asia/Riyadh");
    const server = fakeSmtp();
    try {
      const channel = await created(store, mail({ port: String(server.port) }));
      const result = await sendTest(store, key, live, channel.id);
      expect(result.ok && result.send.status).toBe("sent");
      expect(server.messages.length).toBe(1);
      const text = bodyText(parse(server.messages[0] ?? ""));
      expect(text).toContain("القناة: بريد الفريق");
      expect(text).toContain("(غرينتش+3)");
    } finally {
      server.stop();
    }
  });

  test("a refused recipient is a failed send test with the server's code, never a silent success", async () => {
    const store = await storage();
    const server = fakeSmtp({ replies: { RCPT: "550 5.1.1 no such user" } });
    try {
      const channel = await created(store, mail({ port: String(server.port) }));
      const result = await sendTest(store, key, live, channel.id);
      expect(result.ok && result.send).toMatchObject({
        failure: {
          params: { observed: 550, reason: "unexpected_status" },
          reason: "unexpected_status",
        },
        status: "failed",
      });
    } finally {
      server.stop();
    }
  });
});

describe("a webhook channel's own headers", () => {
  const signIn = "Bearer agent-key-51c0";
  const withHeaders = (at: string): ChannelInput => ({
    ...ops,
    headers: [
      { name: "Authorization", value: signIn },
      { name: "X-Team", value: "ops" },
    ],
    values: { url: at },
  });
  const sent = async (store: Storage, id: string) => {
    received.length = 0;
    await sendTest(store, key, live, id);
    return received[0]?.headers;
  };
  const shown = async (store: Storage, id: string) => {
    const read = await readChannelForm(store, key, id);
    return read.ok ? read.form : undefined;
  };

  test("a save seals them: a send carries them, and a read answers their names alone", async () => {
    const store = await storage();
    const channel = await created(store, withHeaders(`${origin}/ok`));
    const headers = await sent(store, channel.id);
    expect(headers?.get("authorization")).toBe(signIn);
    expect(headers?.get("x-team")).toBe("ops");
    expect(headers?.get("webhook-signature")).toStartWith("v1,");
    const form = await shown(store, channel.id);
    expect(form?.headers).toEqual([
      { name: "Authorization" },
      { name: "X-Team" },
    ]);
    expect(form?.kept).toEqual(["url"]);
    expect(JSON.stringify([channel, form])).not.toContain("agent-key-51c0");
  });

  test("an edit keeps a value left out, drops a header left out, and clears them all with none", async () => {
    const store = await storage();
    const { id } = await created(store, withHeaders(`${origin}/ok`));
    await editChannel(store, key, id, { ...ops, values: {} });
    expect((await sent(store, id))?.get("x-team")).toBe("ops");
    const headers = [{ name: "authorization" }];
    await editChannel(store, key, id, { ...ops, headers, values: {} });
    const after = await sent(store, id);
    expect(after?.get("authorization")).toBe(signIn);
    expect(after?.has("x-team")).toBe(false);
    await editChannel(store, key, id, { ...ops, headers: [], values: {} });
    expect((await sent(store, id))?.has("authorization")).toBe(false);
    expect((await shown(store, id))?.headers).toEqual([]);
  });

  test.each([
    ["with the headers left out", undefined],
    ["with their values left out", [{ name: "Authorization" }]],
  ])(
    "a URL on another server %s: refused, and nothing changes",
    async (_, headers) => {
      const store = await storage();
      const { id } = await created(store, withHeaders(`${origin}/ok`));
      const before = await secretsOf(store, id);
      const other = "https://elsewhere.example.test/ok";
      const moved = { ...ops, headers, values: { url: other } };
      const result = await editChannel(store, key, id, moved);
      const lost = (at: number): Issue => ({
        code: "secret_not_stored",
        path: ["headers", at, "value"],
      });
      expect(result).toEqual(
        refusedAt(...(headers ? [lost(0)] : [lost(0), lost(1)]))
      );
      expect(await secretsOf(store, id)).toEqual(before);
    }
  );

  test("a URL with another path on the same server keeps the values", async () => {
    const store = await storage();
    const { id } = await created(store, withHeaders(`${origin}/old`));
    const values = { url: `${origin}/ok` };
    await editChannel(store, key, id, { ...ops, values });
    expect((await sent(store, id))?.get("authorization")).toBe(signIn);
  });

  test("a new channel whose header has no value is refused at it", async () => {
    const headers = [{ name: "Authorization" }];
    expect(
      await createChannel(await storage(), key, { ...ops, headers })
    ).toEqual(
      refusedAt({ code: "secret_not_stored", path: ["headers", 0, "value"] })
    );
  });

  test("only a webhook takes them, and only in their own list", async () => {
    const store = await storage();
    const slack: ChannelInput = {
      ...withHeaders("https://hooks.slack.test/services/T/B/x"),
      type: "slack",
    };
    expect(await createChannel(store, key, slack)).toEqual(
      refusedAt({ code: "unknown_key", path: [], values: { keys: "headers" } })
    );
    const { headers: _, ...plain } = slack;
    const { id } = await created(store, plain);
    expect((await shown(store, id))?.headers).toBeUndefined();
    const values = { headers: "[]", url };
    expect(await createChannel(store, key, { ...ops, values })).toEqual(
      refusedAt({
        code: "unknown_key",
        path: ["values"],
        values: { keys: "headers" },
      })
    );
  });

  test.each([
    ["its token alone", signIn, "no key agent-key-51c0", "no key [REDACTED]"],
    ["whole", signIn, `no key ${signIn} here`, "no key [REDACTED] here"],
    [
      "in JSON with its slashes escaped",
      "Bearer ab/cd/ef51c0",
      String.raw`{"token":"ab\/cd\/ef51c0"}`,
      '{"token":"[REDACTED]"}',
    ],
    [
      "typed with a space at its end",
      "agent-key-51c0 ",
      "no key agent-key-51c0.",
      "no key [REDACTED].",
    ],
    [
      "as a cookie's value without its name",
      "lang=ar; session=agent-key-51c0",
      "no session agent-key-51c0",
      "no session [REDACTED]",
    ],
    [
      "as a Basic pair decoded, and its password alone",
      `Basic ${btoa("ops:agent-key-51c0")}`,
      "not ops:agent-key-51c0, nor agent-key-51c0",
      "not [REDACTED], nor [REDACTED]",
    ],
  ])(
    "a header's secret the receiver repeats %s: the recorded error masks it",
    async (_, value, echo, error) => {
      const store = await storage();
      const { id } = await created(store, {
        ...withHeaders(`${origin}/ok`),
        headers: [{ name: "X-Key", value }],
      });
      const echoing: DeliverIo = {
        ...live,
        fetch: (() =>
          Promise.resolve(
            new Response(echo, { status: 401 })
          )) as unknown as typeof fetch,
      };
      const result = await sendTest(store, key, echoing, id);
      expect(result.ok && result.send.failure?.error).toBe(error);
    }
  );
});

function channelOf(result: ChannelSaveResult): Channel {
  if (!result.ok) {
    throw new Error(result.reason);
  }
  return result.channel;
}

describe("the monitors a new channel's form offers to use it for", () => {
  const monitor = (name: string, channels: string[]): MonitorInput => ({
    channels,
    config: {
      schedule: { everyMs: 3_600_000, kind: "every" },
      type: "heartbeat",
    },
    events: [...monitorEventKinds],
    intervalMs: 60_000,
    name,
    retries: 0,
    tags: [],
    timeoutMs: 10_000,
  });

  test("an install with no channel: every monitor is offered, then only those that notify none", async () => {
    const store = await storage();
    await store.monitors.create(monitor("API", []));
    expect(await readChannelOffer(store)).toEqual({ first: true, monitors: 1 });
    await createChannel(store, key, ops);
    expect(await readChannelOffer(store)).toEqual({
      first: false,
      monitors: 1,
    });
    await createChannel(store, key, ops, { forSilentMonitors: true });
    expect(await readChannelOffer(store)).toEqual({
      first: false,
      monitors: 0,
    });
  });

  test("a monitor whose one channel has Down off is offered too, but never to a channel with it off", async () => {
    const store = await storage();
    const quiet = channelOf(
      await createChannel(store, key, { ...ops, events: ["recovered"] })
    );
    const { id } = await store.monitors.create(monitor("API", [quiet.id]));
    expect(await readChannelOffer(store)).toEqual({
      first: false,
      monitors: 1,
    });
    await createChannel(
      store,
      key,
      { ...ops, events: ["recovered"] },
      { forSilentMonitors: true }
    );
    expect((await store.monitors.find(id))?.channels).toEqual([quiet.id]);
    const loud = channelOf(
      await createChannel(store, key, ops, { forSilentMonitors: true })
    );
    expect((await store.monitors.find(id))?.channels.toSorted()).toEqual(
      [quiet.id, loud.id].toSorted()
    );
    expect(await readChannelOffer(store)).toMatchObject({ monitors: 0 });
  });

  test("a choice naming an event of another version: the channel reads and sends, that name left out", async () => {
    const store = await storage();
    const values = { url: `${origin}/ok` };
    const { id } = await created(store, { ...ops, values });
    await runSql(
      open?.location ?? { backend: "sqlite", file: "" },
      "UPDATE channels SET events = ? WHERE id = ?",
      ['["down","moon_rising"]', id]
    );
    expect((await store.channels.find(id))?.events).toEqual(["down"]);
    const result = await sendTest(store, key, live, id);
    expect(result.ok && result.send.status).toBe("sent");
    expect([
      ...(await store.notifications.takenBy([id], "monitor.down")),
      ...(await store.notifications.takenBy([id], "monitor.recovered")),
    ]).toEqual([id]);
  });

  test("a monitor given a channel since the form opened: the new channel is not added to it", async () => {
    const store = await storage();
    const taken = await store.monitors.create(monitor("API", []));
    const silent = await store.monitors.create(monitor("Mail", []));
    expect(await readChannelOffer(store)).toMatchObject({ monitors: 2 });
    const other = channelOf(await createChannel(store, key, ops));
    await store.monitors.addChannel([taken.id], other.id);
    const made = channelOf(
      await createChannel(store, key, ops, { forSilentMonitors: true })
    );
    expect((await store.monitors.find(taken.id))?.channels).toEqual([other.id]);
    expect((await store.monitors.find(silent.id))?.channels).toEqual([made.id]);
  });

  test("a monitor a file manages that notifies none: neither offered nor given the new channel", async () => {
    const store = await storage();
    await store.monitors.applyManaged({
      create: [
        {
          credentials: undefined,
          fields: monitor("API", []),
          id: "api",
          managed: { key: "api", source: "shop" },
        },
      ],
      remove: [],
      timeZone: "UTC",
      update: [],
    });
    expect(await readChannelOffer(store)).toMatchObject({ monitors: 0 });
    await createChannel(store, key, ops, { forSilentMonitors: true });
    expect((await store.monitors.find("api"))?.channels).toEqual([]);
  });

  test("a managed monitor whose channel takes no Down: said to tell no one, and left to its file", async () => {
    const store = await storage();
    const quiet = channelOf(
      await createChannel(store, key, { ...ops, events: ["recovered"] })
    );
    await store.monitors.applyManaged({
      create: [
        {
          credentials: undefined,
          fields: monitor("API", [quiet.id]),
          id: "api",
          managed: { key: "api", source: "shop" },
        },
      ],
      remove: [],
      timeZone: "UTC",
      update: [],
    });
    const byHand = await store.monitors.create(monitor("Mail", [quiet.id]));
    expect(new Set(await store.monitors.tellingNoOne())).toEqual(
      new Set(["api", byHand.id])
    );
    expect(await readChannelOffer(store)).toEqual({
      first: false,
      monitors: 1,
    });
    const loud = channelOf(
      await createChannel(store, key, ops, { forSilentMonitors: true })
    );
    expect((await store.monitors.find("api"))?.channels).toEqual([quiet.id]);
    expect((await store.monitors.find(byHand.id))?.channels).toContain(loud.id);
    expect(await store.monitors.tellingNoOne()).toEqual(["api"]);
  });

  test("a channel saved with the offer off: no monitor gets it", async () => {
    const store = await storage();
    const silent = await store.monitors.create(monitor("API", []));
    channelOf(await createChannel(store, key, ops));
    expect((await store.monitors.find(silent.id))?.channels).toEqual([]);
  });

  test("a channel that cannot be given to the monitors: nothing is stored", async () => {
    const store = await storage();
    await store.monitors.create(monitor("API", []));
    await runSql(
      open?.location ?? { backend: "sqlite", file: "" },
      "ALTER TABLE monitor_channels RENAME TO gone",
      []
    );
    expect(
      await createChannel(store, key, ops, { forSilentMonitors: true })
    ).toEqual({ ok: false, reason: "unavailable" });
    expect(await store.channels.list()).toEqual([]);
  });

  test("a database that does not answer: no monitor is offered", async () => {
    const store = await storage();
    await store.monitors.create(monitor("API", []));
    const failing = {
      channels: store.channels,
      monitors: {
        ...store.monitors,
        tellingNoOne: () => Promise.reject(new Error("database gone")),
      },
    };
    expect(await readChannelOffer(failing)).toEqual({
      first: false,
      monitors: 0,
    });
  });
});

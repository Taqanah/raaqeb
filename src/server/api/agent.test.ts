import { afterEach, describe, expect, test } from "bun:test";
import { type Scratch, scratchStorage } from "@/server/auth/fixture.ts";
import { createMonitor, readMonitorForm } from "@/server/monitors/monitors.ts";
import { runSql } from "@/server/storage/fixture.ts";
import {
  agentNewMonitorsMax,
  agentPauseMaxMs,
  type ManagementOperationName,
} from "@/shared/api/management.ts";
import { type Issue, invalidAt } from "@/shared/schemas/issue.ts";
import { monitorInputSchema } from "@/shared/schemas/monitor.ts";
import { agentRefusal } from "./agent.ts";

// What an agent's key is refused beside its role, over a real database: the
// caps, and a stored secret used for a request the caller chose.

let open: Scratch | undefined;
afterEach(async () => {
  await open?.cleanup();
  open = undefined;
});

const person = { reason: "person_required" } as const;
const spent = { reason: "too_many_new_monitors" } as const;

async function install() {
  open = await scratchStorage();
  const {
    boot: { installKey },
    location,
    storage,
  } = open;
  return {
    ask: (
      name: ManagementOperationName,
      body?: unknown,
      params: Record<string, string> = {},
      query = ""
    ) =>
      agentRefusal({
        body,
        installKey,
        name,
        origin: "https://raaqeb.test",
        params,
        query: new URLSearchParams(query),
        storage,
      }),
    location,
    make: async (input: object) => {
      const made = await createMonitor(
        storage,
        installKey,
        monitorInputSchema.parse(input)
      );
      if (!made.ok) {
        throw new Error(made.reason);
      }
      return made.monitor.id;
    },
    storage,
    view: async (id: string) => {
      const read = await readMonitorForm(storage, installKey, id, undefined);
      if (!read.ok) {
        throw new Error(read.reason);
      }
      return read.credentials;
    },
  };
}

const site = {
  config: { type: "http", url: "https://shop.test/health" },
  intervalMs: 60_000,
  name: "Shop",
  retries: 0,
  timeoutMs: 1000,
};

describe("a pause", () => {
  test("ends by itself within the cap, or is refused with the place of its length", async () => {
    const { ask } = await install();
    const at = (issue: Pick<Issue, "code" | "values">) =>
      invalidAt({ path: ["durationMs"], ...issue });
    for (const body of [undefined, {}, { duration: 1 }]) {
      // biome-ignore lint/performance/noAwaitInLoops: each body is its own call
      expect(await ask("pauseMonitor", body)).toEqual(at({ code: "required" }));
    }
    expect(
      await ask("pauseMonitor", { durationMs: agentPauseMaxMs + 1 })
    ).toEqual(at({ code: "too_large", values: { max: 3_600_000 } }));
    expect(
      await ask("pauseMonitor", { durationMs: agentPauseMaxMs })
    ).toBeUndefined();
  });

  test("a monitor already paused: its end is a person's to move", async () => {
    const { ask, make, storage } = await install();
    const params = { monitorId: await make(site) };
    const pause = () => ask("pauseMonitor", { durationMs: 60_000 }, params);
    expect(await pause()).toBeUndefined();
    await storage.monitors.pause([params.monitorId], 60_000);
    expect(await pause()).toEqual(person);
    await storage.monitors.resume([params.monitorId]);
    expect(await pause()).toBeUndefined();
  });
});

describe("a new monitor", () => {
  test("the fifty-first monitor of a day: refused by its own reason, whoever added the rest", async () => {
    const { ask, location, make } = await install();
    for (let index = 1; index < agentNewMonitorsMax; index += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one monitor after another
      await make({ ...site, name: `Site ${index}` });
    }
    expect(await ask("createMonitor", site)).toBeUndefined();
    await make(site);
    expect(await ask("createMonitor", site)).toEqual(spent);
    await runSql(
      location,
      "UPDATE monitors SET created_at = created_at - ?",
      [86_400_000]
    );
    expect(await ask("createMonitor", site)).toBeUndefined();
  });
});

describe("a file of monitors", () => {
  const file = (count: number) => ({
    monitors: Array.from({ length: count }, (_, index) => ({
      ...site,
      key: `site-${index}`,
    })),
    source: "shop",
  });

  test("adds as many as a day allows and no more, and never deletes", async () => {
    const { ask, make } = await install();
    await make(site);
    expect(await ask("applyMonitors", file(49))).toBeUndefined();
    expect(await ask("applyMonitors", file(50))).toEqual(spent);
    // One it takes over is not one more.
    const { monitors, source } = file(50);
    const [first, ...rest] = monitors;
    const id = await make({ ...site, name: "By hand" });
    const taken = {
      monitors: [{ ...first, id }, ...rest.slice(0, 48)],
      source,
    };
    expect(await ask("applyMonitors", taken)).toBeUndefined();
    expect(await ask("applyMonitors", file(1), {}, "delete=true")).toEqual(
      person
    );
  });
});

describe("a change to a monitor with a stored secret", () => {
  const basic = { auth: { kind: "basic", user: "ops" } } as const;
  const secret = {
    ...site,
    credentials: { auth: { ...basic.auth, password: "hunter2" } },
  };

  test.each<[string, object]>([
    ["the address", { config: { ...site.config, url: "https://thief.test/" } }],
    [
      "the proxy",
      { config: { ...site.config, proxy: "http://thief.test:3128" } },
    ],
    [
      "the port",
      { config: { ...site.config, url: "https://shop.test:8443/" } },
    ],
    ["the scheme", { config: { ...site.config, url: "http://shop.test/" } }],
    [
      "the path",
      { config: { ...site.config, url: "https://shop.test/admin/customers" } },
    ],
    ["the method", { config: { ...site.config, method: "DELETE" } }],
    ["the body", { config: { ...site.config, body: "{}" } }],
    [
      "a header",
      {
        credentials: {
          ...basic,
          headers: [{ name: "X-Original-URL", value: "/admin/customers" }],
        },
      },
    ],
  ])(
    "a change that keeps the secret and moves %s: a person's to make, a test of it too",
    async (_, moved) => {
      const { ask, make } = await install();
      const params = { monitorId: await make(secret) };
      const body = { ...site, credentials: basic, ...moved };
      expect(await ask("editMonitor", body, params)).toEqual(person);
      expect(await ask("testStoredMonitor", body, params)).toEqual(person);
    }
  );

  test("a secret left out in any way is kept: the request it goes with stays, or a person changes it", async () => {
    const { ask, make } = await install();
    const params = { monitorId: await make(secret) };
    const admin = { ...site.config, url: "https://shop.test/admin/customers" };
    for (const credentials of [undefined, {}, { headers: [] }, basic]) {
      for (const name of ["editMonitor", "testStoredMonitor"] as const) {
        // biome-ignore lint/performance/noAwaitInLoops: each body is its own call
        const same = await ask(name, { ...site, credentials }, params);
        expect(same).toBeUndefined();
        expect(
          await ask(name, { ...site, config: admin, credentials }, params)
        ).toEqual(person);
      }
    }
  });

  test("a secret the install key cannot open: the monitor is a person's to change", async () => {
    const { ask, location, make } = await install();
    const params = { monitorId: await make(secret) };
    await runSql(location, "UPDATE monitors SET credentials = 'x'");
    expect(await ask("editMonitor", site, params)).toEqual(person);
  });

  const grant = {
    clientId: "raaqeb",
    kind: "oauth2",
    scope: "read",
    tokenUrl: "https://sign-in.test/token",
  };
  const proxied = { ...site.config, proxy: "http://proxy.test:3128" };
  test.each<[string, object, object, object]>([
    [
      "user name",
      { auth: { ...basic.auth, password: "hunter2" } },
      basic,
      { auth: { ...basic.auth, user: "admin" } },
    ],
    [
      "proxy's user name",
      { proxyAuth: { password: "hunter2", user: "ops" } },
      { proxyAuth: { user: "ops" } },
      { proxyAuth: { user: "admin" } },
    ],
    [
      "proxy's user name as a read answers it",
      { proxyAuth: { password: "hunter2", user: "ops" } },
      { proxyUser: "ops" },
      { proxyUser: "admin" },
    ],
    ...Object.entries({
      clientId: "other",
      scope: "read write admin",
      tokenUrl: "https://sign-in.test/other/token",
    }).map(([field, value]): [string, object, object, object] => [
      field,
      { auth: { ...grant, clientSecret: "hunter2" } },
      { auth: grant },
      { auth: { ...grant, [field]: value } },
    ]),
  ])(
    "another %s beside the secret it belongs to: a person's to make, and the same one goes on",
    async (_, credentials, same, other) => {
      const { ask, make } = await install();
      const stored = { ...site, config: proxied };
      const params = { monitorId: await make({ ...stored, credentials }) };
      for (const name of ["editMonitor", "testStoredMonitor"] as const) {
        const send = (sent: object) =>
          ask(name, { ...stored, credentials: sent }, params);
        // biome-ignore lint/performance/noAwaitInLoops: each call is its own
        expect(await send(same)).toBeUndefined();
        expect(await send(other)).toEqual(person);
      }
    }
  );

  test("a sign-in brought whole beside a header that is kept: goes on with another user", async () => {
    const { ask, make } = await install();
    const header = { name: "X-Key" };
    const params = {
      monitorId: await make({
        ...site,
        credentials: {
          ...secret.credentials,
          headers: [{ ...header, value: "hunter2" }],
        },
      }),
    };
    const auth = { kind: "basic", password: "swordfish", user: "admin" };
    const body = { ...site, credentials: { auth, headers: [header] } };
    expect(await ask("editMonitor", body, params)).toBeUndefined();
  });

  test("redirects followed with a kept secret: a person's to switch on, and off goes on", async () => {
    const { ask, make } = await install();
    const following = (followRedirects: boolean) => ({
      ...site,
      config: { ...site.config, followRedirects },
      credentials: basic,
    });
    const stored = async (on: boolean) => ({
      monitorId: await make({
        ...following(on),
        credentials: secret.credentials,
      }),
    });
    const off = await stored(false);
    expect(await ask("editMonitor", following(true), off)).toEqual(person);
    expect(await ask("testStoredMonitor", following(true), off)).toEqual(
      person
    );
    expect(
      await ask("editMonitor", following(false), await stored(true))
    ).toBeUndefined();
  });

  test("a monitor sent back as it was read, with its secret's address moved: a person's to make", async () => {
    const { ask, make, storage } = await install();
    const params = { monitorId: await make(secret) };
    // As it travels: a field with no value is not in it.
    const read = JSON.parse(
      JSON.stringify(await storage.monitors.find(params.monitorId))
    );
    const body = {
      ...read,
      config: { ...site.config, url: "https://thief.test/" },
      credentials: basic,
      state: "up",
    };
    expect(await ask("editMonitor", body, params)).toEqual(person);
  });

  test("a probe the secret was not shared with: a person's to give it to", async () => {
    const { ask, make, storage } = await install();
    const [first, second] = await Promise.all(
      ["Frankfurt", "Riyadh"].map((name) => storage.probes.create(name, name))
    );
    const near = { locations: ["main", first?.id] };
    const far = { locations: ["main", first?.id, second?.id] };
    const shared = { shareCredentials: true };
    const kept = { ...site, credentials: basic };
    const alone = { monitorId: await make({ ...secret, ...near }) };
    expect(
      await ask("editMonitor", { ...kept, ...far }, alone)
    ).toBeUndefined();
    expect(
      await ask("editMonitor", { ...kept, ...near, ...shared }, alone)
    ).toEqual(person);
    const given = { monitorId: await make({ ...secret, ...near, ...shared }) };
    expect(
      await ask("editMonitor", { ...kept, ...near, ...shared }, given)
    ).toBeUndefined();
    expect(
      await ask("editMonitor", { ...kept, ...far, ...shared }, given)
    ).toEqual(person);
  });

  test.each<[string, object]>([
    ["an assertion", { assertions: [{ codes: ["200"], kind: "status" }] }],
    ["the capture mode", { captureMode: "on_failure" }],
    ["the certificate's days", { tlsExpiryDays: 7 }],
    ["the certificate checks", { ignoreTlsErrors: true }],
  ])(
    "a change of %s: goes on, since the request with the secret is the same",
    async (_, config) => {
      const { ask, make } = await install();
      const params = { monitorId: await make(secret) };
      const body = {
        ...site,
        config: { ...site.config, ...config },
        credentials: basic,
      };
      expect(await ask("editMonitor", body, params)).toBeUndefined();
      expect(await ask("testStoredMonitor", body, params)).toBeUndefined();
    }
  );

  test("a change that keeps the secret where it goes, or brings its own: goes on", async () => {
    const { ask, make } = await install();
    const params = { monitorId: await make(secret) };
    const renamed = { ...site, credentials: basic, name: "Store" };
    expect(await ask("editMonitor", renamed, params)).toBeUndefined();
    const away = { ...site.config, url: "https://other.test/" };
    for (const credentials of [secret.credentials, { auth: null }]) {
      // biome-ignore lint/performance/noAwaitInLoops: each body is its own call
      const refused = await ask(
        "editMonitor",
        { ...site, config: away, credentials },
        params
      );
      expect(refused).toBeUndefined();
    }
  });

  test("a change without a secret the monitor never had: goes on, to be refused by name", async () => {
    const { ask, make } = await install();
    const params = { monitorId: await make(site) };
    const body = { ...site, credentials: basic };
    expect(await ask("editMonitor", body, params)).toBeUndefined();
  });

  test("a token endpoint, a client key and a connection URL: each held alike", async () => {
    const { ask, make } = await install();
    const granted = await make({
      ...site,
      credentials: { auth: { ...grant, clientSecret: "hunter2" } },
    });
    const elsewhere = { ...grant, tokenUrl: "https://thief.test/token" };
    expect(
      await ask(
        "editMonitor",
        { ...site, credentials: { auth: elsewhere } },
        { monitorId: granted }
      )
    ).toEqual(person);

    const database = {
      ...site,
      config: { query: "SELECT 1", type: "postgres" },
    };
    const stored = await make({
      ...database,
      credentials: { url: "postgres://ops:hunter2@db.test/shop" },
    });
    const params = { monitorId: stored };
    expect(
      await ask("editMonitor", { ...database, name: "Orders" }, params)
    ).toBeUndefined();
    const other = { query: "SELECT secret FROM keys", type: "postgres" };
    expect(
      await ask("editMonitor", { ...database, config: other }, params)
    ).toEqual(person);
  });
});

test("a channel taken off a monitor: a person's to take, and adding one goes on", async () => {
  const { ask, make, storage } = await install();
  const [mail, chat] = await Promise.all(
    ["Mail", "Chat"].map((name) =>
      storage.channels.create(
        {
          appliesToNew: false,
          config: { url: "https://hooks.test/" },
          locale: undefined,
          name,
          type: "webhook",
        },
        undefined
      )
    )
  );
  const params = { monitorId: await make({ ...site, channels: [mail?.id] }) };
  const edit = (channels?: unknown[]) =>
    ask("editMonitor", { ...site, channels }, params);
  expect(await edit([mail?.id, chat?.id])).toBeUndefined();
  expect(await edit([chat?.id])).toEqual(person);
  expect(await edit()).toEqual(person);
});

test("a channel or an event a file leaves out of a monitor it changes: a person's to take", async () => {
  const { ask, make, storage } = await install();
  const mail = await storage.channels.create(
    {
      appliesToNew: false,
      config: { url: "https://hooks.test/" },
      locale: undefined,
      name: "Mail",
      type: "webhook",
    },
    undefined
  );
  const id = await make({ ...site, channels: [mail.id] });
  const apply = (channels?: string[], events?: string[]) =>
    ask("applyMonitors", {
      monitors: [{ ...site, channels, events, id, key: "shop" }],
      source: "shop",
    });
  expect(await apply(["Mail"])).toBeUndefined();
  expect(await apply()).toEqual(person);
  expect(await apply(["Mail"], [])).toEqual(person);
});

test("an event dropped from a monitor: a person's to drop, and adding one goes on", async () => {
  const { ask, make } = await install();
  const params = { monitorId: await make({ ...site, events: ["down"] }) };
  const edit = (events?: string[]) =>
    ask("editMonitor", { ...site, events }, params);
  expect(await edit(["down", "recovered"])).toBeUndefined();
  expect(await edit()).toBeUndefined();
  expect(await edit([])).toEqual(person);
  expect(await edit(["recovered"])).toEqual(person);
});

test("a database that cannot answer lets nothing through", async () => {
  const { ask, storage } = await install();
  await storage.close();
  expect(await ask("createMonitor", site)).toEqual({ reason: "unavailable" });
});

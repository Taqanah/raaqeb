import { afterEach, describe, expect, test } from "bun:test";
import { type Scratch, scratchStorage } from "@/server/auth/fixture.ts";
import { runSql } from "@/server/storage/fixture.ts";
import type { ManagedChanges } from "@/server/storage/monitors.ts";
import type { Storage } from "@/server/storage/storage.ts";
import type { ChannelFields } from "@/shared/schemas/channel.ts";
import { isReadable, monitorInputSchema } from "@/shared/schemas/monitor.ts";
import {
  monitorsFileMax,
  monitorsFileSchema,
} from "@/shared/schemas/monitors-file.ts";
import { type ApplyOptions, applyMonitors } from "./apply.ts";
import {
  changeMonitors,
  createMonitor,
  deleteMonitors,
  editMonitor,
  readMonitorForm,
  releaseMonitor,
} from "./monitors.ts";

// Applying a file of monitors over a real database, on both backends.

let open: Scratch | undefined;
afterEach(async () => {
  await open?.cleanup();
  open = undefined;
});

const shop = {
  config: { type: "http", url: "https://shop.test/health" },
  intervalMs: 60_000,
  key: "shop",
  name: "Shop",
  retries: 1,
  timeoutMs: 10_000,
};
const api = { ...shop, key: "api", name: "API" };
const eitherSecret = /hunter2|swordfish/;
const apply = { delete: false, dryRun: false };
const dryRun = { delete: false, dryRun: true };

async function install() {
  open = await scratchStorage();
  const {
    boot: { installKey },
    location,
    storage,
  } = open;
  const send = (
    monitors: readonly object[],
    options: ApplyOptions = apply,
    source = "checkout",
    into: Storage = storage
  ) =>
    applyMonitors(
      into,
      installKey,
      monitorsFileSchema.parse({ monitors, source }),
      options
    );
  return {
    installKey,
    location,
    /** Applies a file that is taken, and answers what it changed. */
    plan: async (...args: Parameters<typeof send>) => {
      const result = await send(...args);
      if (!result.ok) {
        throw new Error(`refused: ${JSON.stringify(result)}`);
      }
      return result.plan;
    },
    send,
    storage,
  };
}

/** A monitor of a file as the form and the API take it: without the file's key. */
const byHand = ({ key: _, ...monitor }: typeof shop, over: object = {}) =>
  monitorInputSchema.parse({ ...monitor, ...over });

const hand = async (
  { installKey, storage }: Awaited<ReturnType<typeof install>>,
  over: object = {}
) => {
  const made = await createMonitor(storage, installKey, byHand(shop, over));
  if (!made.ok) {
    throw new Error(made.reason);
  }
  return made.monitor.id;
};

const channel = (name: string): ChannelFields => ({
  appliesToNew: false,
  config: { url: "https://hooks.test/" },
  locale: undefined,
  name,
  type: "webhook",
});

describe("a file", () => {
  test("adds its monitors, and applied again changes nothing", async () => {
    const { plan, storage } = await install();
    const first = await plan([shop, api]);
    expect(first).toEqual({
      applied: true,
      changes: [
        { action: "create", key: "shop", name: "Shop" },
        { action: "create", key: "api", name: "API" },
      ],
      same: 0,
    });
    expect(
      (await storage.monitors.list()).map(({ managed }) => managed)
    ).toEqual([
      { key: "shop", source: "checkout" },
      { key: "api", source: "checkout" },
    ]);
    expect(await plan([shop, api])).toEqual({
      applied: false,
      changes: [],
      same: 2,
    });
  });

  test("finds nothing to change in what it wrote, for a monitor with every field and one of each check type", async () => {
    const { plan, storage } = await install();
    await storage.channels.create(channel("Pager"), undefined);
    await storage.channels.create(channel("Mail"), undefined);
    await storage.probes.create("Frankfurt", "hash");
    const monitors = [
      {
        ...shop,
        channels: ["Pager", "Mail"],
        config: {
          assertions: [
            { codes: ["2xx"], kind: "status" },
            { kind: "json_equals", path: "$.status", value: "ok" },
          ],
          body: "{}",
          captureMode: "on_failure",
          domainExpiry: false,
          method: "POST",
          tlsExpiryDays: 14,
          type: "http",
          url: "https://shop.test/health",
        },
        confirmations: 1,
        credentials: {
          auth: { kind: "basic", password: "hunter2", user: "ops" },
          headers: [{ name: "X-Api-Key", value: "a secret" }],
        },
        degradedMs: 500,
        events: ["recovered", "down"],
        failureThreshold: 3,
        group: "Checkout",
        locations: ["Frankfurt", "main"],
        reminderMs: 3_600_000,
        shareCredentials: false,
        successThreshold: 2,
        tags: ["web", "api", "web"],
      },
      {
        ...shop,
        config: { query: "SELECT 1", type: "postgres" },
        credentials: { url: "postgres://ops:hunter2@db.test/shop" },
        // Spelt out as the store reads one left out.
        failureThreshold: 1,
        key: "database",
        successThreshold: 1,
      },
      ...[
        { host: "db.test", port: 5432, type: "tcp" },
        { name: "shop.test", type: "dns" },
        { container: "web", endpoint: "/var/run/docker.sock", type: "docker" },
        {
          graceMs: 60_000,
          schedule: { everyMs: 300_000, kind: "every" },
          type: "heartbeat",
        },
        {
          downValues: ["firing"],
          statePath: "status",
          type: "webhook",
          upValues: ["resolved"],
        },
        { host: "a.test", port: 50_051, type: "grpc" },
        { host: "a.test", port: 53, send: "x", type: "udp" },
        { type: "websocket", url: "wss://a.test/" },
      ].map((config) => ({ ...shop, config, key: config.type })),
    ];
    await plan(monitors);
    expect((await plan(monitors)).changes).toEqual([]);
  });

  test("names each field it changes with both values, and a credential only as changed", async () => {
    const { plan } = await install();
    const secret = (password: string) => ({
      ...shop,
      credentials: { auth: { kind: "basic", password, user: "ops" } },
    });
    await plan([secret("hunter2")]);
    const changed = await plan(
      [{ ...secret("swordfish"), intervalMs: 30_000 }],
      dryRun
    );
    expect(changed.changes).toEqual([
      {
        action: "update",
        credentials: "changed",
        fields: [{ field: "intervalMs", from: "60000", to: "30000" }],
        id: expect.any(String),
        key: "shop",
        name: "Shop",
      },
    ]);
    expect(JSON.stringify(changed)).not.toMatch(eitherSecret);
    const moved = {
      ...secret("hunter2"),
      config: { ...shop.config, url: "https://new.test/" },
    };
    expect((await plan([moved], dryRun)).changes[0]).toMatchObject({
      credentials: "same",
      fields: [
        {
          field: "config.url",
          from: '"https://shop.test/health"',
          to: '"https://new.test/"',
        },
      ],
    });
  });

  test("replaces credentials the install can no longer open", async () => {
    const { location, plan, storage } = await install();
    await plan([shop]);
    await runSql(location, "UPDATE monitors SET credentials = 'unreadable'");
    expect((await plan([shop])).changes).toMatchObject([
      { action: "update", credentials: "removed", fields: [] },
    ]);
    const [monitor] = await storage.monitors.list();
    expect(
      await storage.monitors.credentialsOf(monitor?.id ?? "")
    ).toBeUndefined();
    expect((await plan([shop])).changes).toEqual([]);
  });

  test("changes nothing on a dry run", async () => {
    const { plan, storage } = await install();
    expect((await plan([shop], dryRun)).applied).toBe(false);
    expect(await storage.monitors.list()).toEqual([]);
  });

  test("keeps the monitor's id, its pause and its URL through a change", async () => {
    const { plan, storage } = await install();
    const beat = {
      ...shop,
      config: {
        graceMs: 60_000,
        schedule: { everyMs: 300_000, kind: "every" },
        type: "heartbeat",
      },
    };
    await plan([beat]);
    const [before] = await storage.monitors.list();
    const id = before?.id ?? "";
    await storage.monitors.pause([id]);
    const token = await storage.monitors.heartbeatTokenOf(id);
    expect(token).toBeDefined();
    await plan([{ ...beat, name: "Backup" }]);
    expect(await storage.monitors.find(id)).toMatchObject({
      name: "Backup",
      paused: true,
    });
    expect(await storage.monitors.heartbeatTokenOf(id)).toBe(token);
  });
});

describe("what a file's monitor depends on", () => {
  test("another monitor of the file, by its key in any order: linked, and applied again unchanged", async () => {
    const { plan, storage } = await install();
    const file = [{ ...shop, dependsOn: ["api"] }, api];
    await plan(file);
    const [one, other] = await storage.monitors.list();
    expect(one?.dependsOn).toEqual([other?.id ?? ""]);
    expect((await plan(file)).same).toBe(2);
    // The keys it had and has, a new monitor's among them.
    const database = { ...shop, key: "database", name: "Database" };
    const { changes } = await plan([
      { ...shop, dependsOn: ["database"] },
      api,
      database,
    ]);
    expect(changes).toMatchObject([
      {
        fields: [{ field: "dependsOn", from: '["api"]', to: '["database"]' }],
        key: "shop",
      },
      { action: "create", key: "database" },
    ]);
    const held = await storage.monitors.list();
    const made = held.find(({ name }) => name === "Database");
    expect(held.find(({ name }) => name === "Shop")?.dependsOn).toEqual([
      made?.id ?? "",
    ]);
  });

  test("a monitor that names itself depends on nothing, and a key the file lacks is refused", async () => {
    const { plan, send } = await install();
    const itself = [{ ...shop, dependsOn: ["shop"] }];
    await plan(itself);
    expect((await plan(itself)).same).toBe(1);
    expect(await send([{ ...shop, dependsOn: ["api"] }])).toEqual({
      issues: [{ code: "unknown_name", path: ["monitors", 0, "dependsOn", 0] }],
      ok: false,
      reason: "invalid",
    });
  });
});

describe("a monitor the file no longer holds", () => {
  test("a monitor taken out of its file: planned as deleted, and deleted only when asked for", async () => {
    const { plan, send, storage } = await install();
    await plan([shop, api]);
    expect((await plan([shop], dryRun)).changes).toEqual([
      { action: "delete", id: expect.any(String), key: "api", name: "API" },
    ]);
    // Refused whole: the rename beside it is not written either.
    expect(await send([{ ...shop, name: "Store" }])).toEqual({
      ok: false,
      reason: "deletes",
    });
    expect((await storage.monitors.list()).map(({ name }) => name)).toEqual([
      "Shop",
      "API",
    ]);
    await plan([shop], { delete: true, dryRun: false });
    expect((await storage.monitors.list()).map(({ name }) => name)).toEqual([
      "Shop",
    ]);
  });

  test("the same key in another source: that source's monitor stays", async () => {
    const { plan, storage } = await install();
    await plan([shop]);
    await plan([{ ...shop, name: "Theirs" }], apply, "billing");
    await plan([], { delete: true, dryRun: false });
    expect((await storage.monitors.list()).map(({ name }) => name)).toEqual([
      "Theirs",
    ]);
  });
});

test("an interval a file changes: the gap limit it had is kept for the past", async () => {
  const { plan, storage } = await install();
  await plan([shop]);
  await plan([{ ...shop, intervalMs: 30_000 }]);
  const [monitor] = await storage.monitors.list();
  expect(monitor?.pastGapLimits).toEqual([
    { limitMs: 120_000, until: monitor?.updatedAt ?? 0 },
  ]);
});

describe("a monitor made by hand", () => {
  test("stays as it is beside a file's of the same name, whose plan names it", async () => {
    const at = await install();
    await hand(at, { name: "Other" });
    const id = await hand(at);
    const before = await at.storage.monitors.find(id);
    expect((await at.plan([shop])).changes).toEqual([
      { action: "create", key: "shop", name: "Shop", namesake: { id } },
    ]);
    expect(await at.storage.monitors.find(id)).toEqual(before);
  });

  test("a monitor named by its id: taken over with what it kept, and its key may change later", async () => {
    const at = await install();
    const id = await hand(at);
    expect((await at.plan([{ ...shop, id }])).changes).toEqual([
      {
        action: "update",
        fields: [
          { field: "managed", to: '{"key":"shop","source":"checkout"}' },
        ],
        id,
        key: "shop",
        name: "Shop",
      },
    ]);
    await at.plan([{ ...shop, id, key: "store" }]);
    expect(await at.storage.monitors.find(id)).toMatchObject({
      managed: { key: "store", source: "checkout" },
    });
    expect(await at.storage.monitors.list()).toHaveLength(1);
  });
});

describe("a file that cannot be read whole", () => {
  test("a file with several faults: every part is named, and nothing is written", async () => {
    const at = await install();
    const theirs = await hand(at);
    await at.plan([{ ...api, id: theirs }], apply, "billing");
    const { channels } = at.storage;
    await channels.create(channel("Twice"), undefined);
    await channels.create(channel("Twice"), undefined);
    const result = await at.send([
      shop,
      shop,
      { ...api, channels: ["Twice"], locations: ["main", "Nowhere"] },
      { ...api, id: "made-up", key: "b" },
      { ...api, id: theirs, key: "c" },
      {
        ...api,
        credentials: { auth: { kind: "basic", user: "ops" } },
        key: "d",
      },
      {
        ...api,
        config: {
          ...api.config,
          assertions: [
            { kind: "json_matches", path: "version", pattern: "(?=2)" },
          ],
        },
        key: "e",
      },
    ]);
    expect(
      !result.ok && result.reason === "invalid"
        ? result.issues.map(({ code, path }) => [code, path.join(".")])
        : result
    ).toEqual([
      ["duplicate", "monitors.1.key"],
      ["unknown_name", "monitors.2.channels.0"],
      ["unknown_name", "monitors.2.locations.1"],
      ["unknown_name", "monitors.3.id"],
      ["already_managed", "monitors.4.id"],
      ["secret_not_stored", "monitors.5.credentials.auth.password"],
      ["pattern_unsupported", "monitors.6.config.assertions.0.pattern"],
    ]);
    expect(await at.storage.monitors.list()).toHaveLength(1);
  });

  test.each([
    ["header", { headers: [{ name: "X-Key" }] }, "headers.0.value"],
    ["sign-in", { auth: { kind: "basic", user: "admin" } }, "auth.password"],
  ])(
    "a stored %s whose secret the file leaves out: refused at its place, never kept",
    async (_, credentials, at) => {
      const made = await install();
      const id = await hand(made, {
        credentials: {
          auth: { kind: "basic", password: "hunter2", user: "ops" },
          headers: [{ name: "X-Key", value: "swordfish" }],
        },
      });
      expect(await made.send([{ ...shop, credentials, id }])).toMatchObject({
        issues: [
          {
            code: "secret_not_stored",
            path: `monitors.0.credentials.${at}`
              .split(".")
              .map((each) => (each === "0" ? 0 : each)),
          },
        ],
        ok: false,
      });
    }
  );

  test("holds the rules over several fields that a monitor made alone does", () => {
    const { error } = monitorsFileSchema.safeParse({
      monitors: [
        {
          ...shop,
          credentials: { proxyAuth: { password: "pw", user: "ops" } },
        },
      ],
      source: "checkout",
    });
    expect(error?.issues.map(({ message, path }) => [message, path])).toEqual([
      ["sign_in_needs_proxy", ["monitors", 0, "credentials", "proxyAuth"]],
    ]);
  });

  test("holds five hundred monitors at the most", () => {
    const of = (length: number) =>
      monitorsFileSchema.safeParse({
        monitors: Array.from({ length }, (_, index) => ({
          ...shop,
          key: String(index),
        })),
        source: "checkout",
      }).success;
    expect(of(monitorsFileMax)).toBe(true);
    expect(of(monitorsFileMax + 1)).toBe(false);
    expect(monitorsFileMax).toBe(500);
  });

  test("names each misspelt field, however deep", () => {
    const sent = {
      monitors: [
        { ...shop, config: { ...shop.config, capture: "off" }, intervall: 1 },
      ],
      source: "checkout",
      version: 1,
    };
    expect(
      monitorsFileSchema
        .safeParse(sent)
        .error?.issues.map((issue) => [
          issue.path.join("."),
          issue.code === "unrecognized_keys" && issue.keys,
        ])
        .toSorted()
    ).toEqual([
      ["", ["version"]],
      ["monitors.0", ["intervall"]],
      ["monitors.0.config", ["capture"]],
    ]);
  });
});

const alarm = {
  ...shop,
  config: {
    downValues: ["firing"],
    statePath: "status",
    type: "webhook",
    upValues: ["resolved"],
  },
  key: "alarm",
  name: "Alarm",
};
// Another check type takes no calls, which is the one save that closes open alerts.
const asHttp = { ...alarm, config: shop.config };

async function alarmed() {
  const at = await install();
  await at.plan([alarm]);
  const [monitor] = await at.storage.monitors.list();
  const id = monitor?.id ?? "";
  await at.storage.alerts.open(id, "db", 1000, "disk full", 10);
  const alert = () => at.storage.alerts.first(id);
  expect(await alert()).toEqual({ message: "disk full" });
  return { ...at, alert, id };
}

describe("an apply the database refuses half way", () => {
  test("an external alert monitor's open alert stays open, and its paths as they were", async () => {
    const { alert, id, send, storage } = await alarmed();
    const add = { ...api, name: "Refused" };
    const refusing = {
      ...storage,
      monitors: {
        ...storage.monitors,
        applyManaged: (changes: ManagedChanges) =>
          storage.monitors.applyManaged({
            ...changes,
            // An id the database holds already: the last statement of the write fails.
            create: changes.create.map((each) => ({ ...each, id })),
          }),
      },
    };
    expect(await send([asHttp, add], undefined, undefined, refusing)).toEqual({
      ok: false,
      reason: "unavailable",
    });
    expect(await alert()).toEqual({ message: "disk full" });
    expect((await storage.monitors.find(id))?.config).toMatchObject({
      statePath: "status",
    });
  });

  test("one written whole: the alert of a monitor that takes no calls any more is closed", async () => {
    const { alert, plan } = await alarmed();
    await plan([asHttp]);
    expect(await alert()).toBeUndefined();
  });
});

describe("a file and an external alert monitor's open alerts", () => {
  const path = { ...alarm, config: { ...alarm.config, statePath: "state" } };
  /** The monitor's stored settings no longer read; the check type it was saved with still does. */
  const damage = ({ id, location }: Awaited<ReturnType<typeof alarmed>>) =>
    runSql(location, "UPDATE monitors SET config = ? WHERE id = ?", [
      '{"type":"ping"}',
      id,
    ]);

  test("a file that changes only a path: the open alert is kept", async () => {
    const { alert, id, plan, storage } = await alarmed();
    await plan([path]);
    expect((await storage.monitors.find(id))?.config).toMatchObject({
      statePath: "state",
    });
    expect(await alert()).toEqual({ message: "disk full" });
  });

  test("a file that repairs one that cannot be read, as the same check type: the open alert is kept", async () => {
    const at = await alarmed();
    await damage(at);
    expect((await at.plan([alarm])).changes).toMatchObject([
      { action: "update", key: "alarm" },
    ]);
    const mended = await at.storage.monitors.find(at.id);
    expect(mended && isReadable(mended)).toBe(true);
    expect(await at.alert()).toEqual({ message: "disk full" });
  });

  test("a file that repairs one that cannot be read, as another check type: the open alert is closed", async () => {
    const at = await alarmed();
    await damage(at);
    await at.plan([asHttp]);
    expect((await at.storage.monitors.find(at.id))?.config.type).toBe("http");
    expect(await at.alert()).toBeUndefined();
  });
});

describe("what a plan says of what is lost", () => {
  test("a key renamed: the monitor it would delete is named, and its id keeps it", async () => {
    const { plan, storage } = await install();
    await plan([shop]);
    const [before] = await storage.monitors.list();
    const renamed = { ...shop, key: "shpo" };
    const { changes } = await plan([renamed], dryRun);
    expect(changes).toEqual([
      {
        action: "create",
        key: "shpo",
        name: "Shop",
        namesake: { id: before?.id ?? "", source: "checkout" },
      },
      { action: "delete", id: before?.id, key: "shop", name: "Shop" },
    ]);
    await plan([{ ...renamed, id: before?.id }]);
    expect((await storage.monitors.list()).map(({ id }) => id)).toEqual([
      before?.id ?? "",
    ]);
  });

  test("a monitor of the same name in another source: named with that source", async () => {
    const { plan, storage } = await install();
    await plan([shop]);
    const [theirs] = await storage.monitors.list();
    const { changes } = await plan([shop], dryRun, "chekout");
    expect(changes).toMatchObject([
      { action: "create", namesake: { id: theirs?.id, source: "checkout" } },
    ]);
  });

  test("a stored secret the file leaves out: removed, not changed", async () => {
    const at = await install();
    const id = await hand(at, {
      credentials: { auth: { kind: "bearer", token: "hunter2" } },
    });
    const { changes } = await at.plan([{ ...shop, id }], dryRun);
    expect(changes).toMatchObject([{ credentials: "removed" }]);
  });

  test("a dependency that leaves the file: named by its key", async () => {
    const { plan } = await install();
    await plan([{ ...shop, dependsOn: ["api"] }, api]);
    const { changes } = await plan([shop], dryRun);
    expect(changes[0]?.fields).toEqual([
      { field: "dependsOn", from: '["api"]', to: undefined },
    ]);
  });
});

describe("two files at once", () => {
  test("ten first applies of one file: one writes it and the rest are told it changed", async () => {
    const { send, storage } = await install();
    const results = await Promise.all(
      Array.from({ length: 10 }, () => send([shop, api]))
    );
    expect(await storage.monitors.list()).toHaveLength(2);
    for (const result of results) {
      expect(result.ok ? "written or as asked" : result.reason).not.toBe(
        "unavailable"
      );
    }
  });

  test("an address and its secret changed as a file is read: the plan compares one moment alone", async () => {
    const { plan, send, storage } = await install();
    const bearer = (url: string, token: string) => ({
      ...shop,
      config: { ...shop.config, url },
      credentials: { auth: { kind: "bearer", token } },
    });
    const first = bearer("https://shop.test/", "hunter2");
    await plan([first]);
    let moved: Promise<unknown> | undefined;
    const thenMoved =
      <Read>(read: () => Promise<Read>) =>
      async () => {
        const answer = await read();
        moved ??= send([bearer("https://new.test/", "swordfish")]);
        await moved;
        return answer;
      };
    const { list, listSealed } = storage.monitors;
    const moving = {
      ...storage,
      monitors: {
        ...storage.monitors,
        list: thenMoved(list),
        listSealed: thenMoved(listSealed),
      },
    };
    expect(await plan([first], dryRun, undefined, moving)).toMatchObject({
      changes: [],
      same: 1,
    });
  });

  test("a monitor deleted since the plan: the file is told it changed, and writes nothing", async () => {
    const { location, send, storage } = await install();
    await send([shop, api]);
    const [gone, kept] = await storage.monitors.list();
    const racing = {
      ...storage,
      monitors: {
        ...storage.monitors,
        applyManaged: async (changes: ManagedChanges) => {
          await runSql(location, "DELETE FROM monitors WHERE id = ?", [
            gone?.id ?? "",
          ]);
          return await storage.monitors.applyManaged(changes);
        },
      },
    };
    const only = [{ ...api, name: "Renamed" }];
    expect(
      await send(only, { delete: true, dryRun: false }, undefined, racing)
    ).toEqual({ ok: false, reason: "changed" });
    expect((await storage.monitors.list()).map(({ name }) => name)).toEqual([
      kept?.name ?? "",
    ]);
  });

  test("an edit by hand as a file takes the monitor over: the edit is refused, or the file is", async () => {
    const at = await install();
    for (let round = 0; round < 8; round += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one race after another
      const id = await hand(at, { name: `Site ${round}` });
      const entry = { ...shop, id, key: `k${round}`, name: "Of the file" };
      const [file, edit] = await Promise.all([
        at.send([entry], { delete: false, dryRun: false }, `s${round}`),
        editMonitor(
          at.storage,
          at.installKey,
          id,
          byHand(shop, { name: "By hand" })
        ),
      ]);
      const now = await at.storage.monitors.find(id);
      expect(now?.name).toBe(now?.managed ? "Of the file" : "By hand");
      expect([file.ok, edit.ok]).not.toEqual([false, false]);
    }
  });

  test("never write one key twice, nor over a change made since the plan", async () => {
    const { send, storage } = await install();
    const results = await Promise.all([
      send([shop]),
      send([shop]),
      send([shop]),
    ]);
    expect(results.filter(({ ok }) => ok)).not.toBeEmpty();
    expect(await storage.monitors.list()).toHaveLength(1);
    const [monitor] = await storage.monitors.list();
    const { id = "", managed, updatedAt = 0 } = monitor ?? {};
    if (!(monitor && isReadable(monitor) && managed)) {
      throw new Error("no monitor of the file");
    }
    const write = {
      create: [],
      remove: [],
      update: [
        {
          credentials: undefined,
          fields: { ...monitor, name: "Late" },
          id,
          managed,
          seenAt: updatedAt - 1,
        },
      ],
      timeZone: "UTC",
    };
    expect(await storage.monitors.applyManaged(write)).toBe(false);
    expect(await storage.monitors.find(id)).toEqual(monitor);
  });
});

describe("a stored monitor that cannot be read", () => {
  test("a file that holds it: repairs it, whatever else cannot be read", async () => {
    const made = await install();
    const { location, plan, storage } = made;
    const elsewhere = await hand(made, { name: "Elsewhere" });
    await plan([shop, api]);
    const damaged = (await storage.monitors.list()).find(
      ({ managed }) => managed?.key === "shop"
    );
    const id = damaged?.id ?? "";
    await runSql(
      location,
      "UPDATE monitors SET config = ? WHERE id IN (?, ?)",
      ['{"type":"http"}', id, elsewhere]
    );

    const repair = {
      action: "update",
      id,
      key: "shop",
      name: "Shop",
    } as const;
    const first = await plan([shop, { ...api, name: "Renamed" }]);
    expect(first).toMatchObject({
      applied: true,
      changes: [repair, { action: "update", key: "api" }],
    });
    const [{ fields = [] } = {}] = first.changes.filter(
      (each) => each.action === "update"
    );
    expect(fields.map(({ field }) => field)).toContain("config.url");
    expect(fields.every(({ from }) => from === undefined)).toBe(true);
    const mended = await storage.monitors.find(id);
    expect(mended && isReadable(mended)).toBe(true);
    expect((await plan([shop, { ...api, name: "Renamed" }])).changes).toEqual(
      []
    );
  });

  test.each(["lately", -5, 1.5, 9e300])(
    "a last change's time of %p: still repaired by its file, and not refused as changed",
    async (time) => {
      const { location, plan, storage } = await install();
      await plan([shop]);
      if (location.backend === "postgres" && time !== -5) {
        // An integer column takes nothing else of these there.
        return;
      }
      await runSql(location, "UPDATE monitors SET updated_at = ?", [time]);
      const { changes } = await plan([{ ...shop, name: "Mended" }]);
      expect(changes).toHaveLength(1);
      const [mended] = await storage.monitors.list();
      expect(mended).toMatchObject({
        config: { type: "http" },
        name: "Mended",
      });
    }
  );

  test("a release and a delete: work as for any other", async () => {
    const { location, plan, storage } = await install();
    await plan([shop, api]);
    await runSql(location, "UPDATE monitors SET config = ?", [
      '{"type":"http"}',
    ]);
    const [first] = await storage.monitors.list();
    expect(await releaseMonitor(storage, first?.id ?? "")).toEqual({
      ok: true,
    });
    const done = await plan([], { delete: true, dryRun: false });
    expect(done.changes).toEqual([
      expect.objectContaining({ action: "delete", key: "api" }),
    ]);
    expect(await storage.monitors.list()).toHaveLength(1);
  });
});

describe("a managed monitor", () => {
  test("a change, a move or a delete by hand: refused until its release, and a pause works", async () => {
    const { installKey, plan, storage } = await install();
    await plan([shop]);
    const [monitor] = await storage.monitors.list();
    const id = monitor?.id ?? "";
    const input = byHand(shop, { name: "By hand" });
    const managed = { id, ok: false, reason: "managed" } as const;
    const edit = () => editMonitor(storage, installKey, id, input);
    expect(await edit()).toEqual(managed);
    expect(
      await changeMonitors(storage, [id], { group: "Web", kind: "set_group" })
    ).toEqual(managed);
    expect(await deleteMonitors(storage, [id])).toEqual(managed);
    expect(await storage.monitors.pause([id])).toBe(1);

    expect(await releaseMonitor(storage, id)).toEqual({ ok: true });
    expect(await edit()).toMatchObject({ ok: true });
    const read = await readMonitorForm(storage, installKey, id, undefined);
    expect(read.ok && read.monitor?.managed).toBeUndefined();
  });
});

test("a database that does not answer is unavailable", async () => {
  const { send, storage } = await install();
  await storage.close();
  expect(await send([shop])).toEqual({ ok: false, reason: "unavailable" });
});

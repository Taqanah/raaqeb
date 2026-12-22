import { afterEach, describe, expect, test } from "bun:test";
import { scratchInstallKey } from "@/server/boot/fixture.ts";
import type { CheckRequests } from "@/server/scheduler/scheduler.ts";
import { runSql, scratchDatabase } from "@/server/storage/fixture.ts";
import { openStorage, type Storage } from "@/server/storage/storage.ts";
import {
  type MonitorInput,
  monitorEventKinds,
  type WebhookConfig,
} from "@/shared/schemas/monitor.ts";
import { alertsMax } from "@/shared/schemas/webhook.ts";
import { createMonitor, editMonitor } from "./monitors.ts";
import { receiveAlertCall } from "./webhook.ts";

const key = await scratchInstallKey();

let open: { cleanup: () => Promise<void>; storage: Storage } | undefined;

afterEach(async () => {
  if (open) {
    await open.storage.close();
    await open.cleanup();
    open = undefined;
  }
});

/** Axiom's custom webhook notifier, as its default body says it. */
const config: WebhookConfig = {
  downValues: ["Open"],
  keyPath: "event.monitorID",
  messagePaths: ["event.title"],
  statePath: "action",
  type: "webhook",
  upValues: ["Closed"],
};

const axiom: MonitorInput = {
  channels: [],
  config,
  events: [...monitorEventKinds],
  intervalMs: 60_000,
  name: "Sign-in mail",
  retries: 2,
  tags: [],
  timeoutMs: 10_000,
};

/** A saved webhook monitor, the checks asked of the scheduler, and a caller of its URL. */
async function setup(input: MonitorInput = axiom) {
  const scratch = await scratchDatabase();
  const opened = await openStorage(scratch.location);
  if (!opened.ok) {
    throw new Error(opened.message);
  }
  const { storage } = opened;
  open = { cleanup: scratch.cleanup, storage };
  const saved = await createMonitor(storage, key, input);
  if (!saved.ok) {
    throw new Error(`the monitor was refused: ${saved.reason}`);
  }
  const { id } = saved.monitor;
  const token = (await storage.monitors.heartbeatTokenOf(id)) ?? "";
  const asked: string[] = [];
  const scheduler: CheckRequests = {
    checkNow: (monitorId) => {
      asked.push(monitorId);
      return { answer: "queued", from: 0 };
    },
  };
  const call = (
    body: unknown,
    headers: Record<string, string> = {},
    to = token,
    installKey = key
  ) =>
    receiveAlertCall(
      { boot: { installKey }, scheduler, storage },
      to,
      new Request(`http://raaqeb.test/api/webhook/${to}`, {
        body: typeof body === "string" ? body : JSON.stringify(body),
        headers,
        method: "POST",
      }),
      "203.0.113.7"
    );
  return { asked, call, id, location: scratch.location, storage, token };
}

const opens = (monitorID: string, title = "Mail is failing") => ({
  action: "Open",
  event: { monitorID, title },
});
const closes = (monitorID: string) => ({
  action: "Closed",
  event: { monitorID },
});

describe("a call to a webhook monitor's URL", () => {
  test.each(["a\0b", "a\ud800b"])(
    "an alert whose key no database stores as it is (%j) opens, stays apart from another, and closes",
    async (tool) => {
      const { call, id, storage } = await setup();
      expect((await call(opens(tool))).status).toBe(200);
      expect(await storage.alerts.first(id)).toBeDefined();
      expect((await call(closes("ab"))).status).toBe(200);
      expect(await storage.alerts.first(id)).toBeDefined();
      expect((await call(closes(tool))).status).toBe(200);
      expect(await storage.alerts.first(id)).toBeUndefined();
    }
  );

  test("a call that says open stores the alert with the tool's words and asks for the monitor's check", async () => {
    const { asked, call, id, storage } = await setup();
    const response = await call(opens("a"));
    expect(response.status).toBe(200);
    expect(await storage.alerts.first(id)).toEqual({
      message: "Mail is failing",
    });
    expect(await storage.heartbeats.recent(id, 10)).toEqual([
      {
        arrivedAt: expect.any(Number),
        failure: { exitCode: undefined, message: "Mail is failing" },
        sourceIp: "203.0.113.7",
      },
    ]);
    expect(asked).toEqual([id]);
  });

  test("a call to a monitor that cannot be read: refused for now, so the tool sends it again", async () => {
    const { call, id, location, storage } = await setup();
    await runSql(location, "UPDATE monitors SET config = ? WHERE id = ?", [
      '{"type":"ping"}',
      id,
    ]);
    expect((await call(opens("a"))).status).toBe(503);
    expect(await storage.alerts.first(id)).toBeUndefined();
  });

  test("the monitor keeps an alert open until the last key closes", async () => {
    const { call, id, storage } = await setup();
    await call(opens("a", "first"));
    await call(opens("b", "second"));
    expect((await call(closes("a"))).status).toBe(200);
    expect(await storage.alerts.first(id)).toEqual({ message: "second" });
    await call(closes("b"));
    expect(await storage.alerts.first(id)).toBeUndefined();
  });

  test("open again while open, and closed with nothing open, both answer 200 and leave the monitor as it was", async () => {
    const { call, id, storage } = await setup();
    expect((await call(closes("a"))).status).toBe(200);
    expect(await storage.alerts.first(id)).toBeUndefined();
    await call(opens("a"));
    expect((await call(opens("a"))).status).toBe(200);
    await call(closes("a"));
    expect(await storage.alerts.first(id)).toBeUndefined();
  });

  test("a monitor with no key path has one alert, which any closed call ends", async () => {
    const { call, id, storage } = await setup({
      ...axiom,
      config: { ...config, keyPath: undefined },
    });
    await call(opens("a"));
    await call(closes("b"));
    expect(await storage.alerts.first(id)).toBeUndefined();
  });

  test("a call without the header the monitor asks for answers 401, and one with it opens the alert", async () => {
    const { asked, call, id, storage } = await setup({
      ...axiom,
      credentials: {
        headers: [{ name: "X-Raaqeb-Secret", value: "s3cret-value" }],
      },
    });
    expect((await call(opens("a"))).status).toBe(401);
    expect(
      (await call(opens("a"), { "x-raaqeb-secret": "s3cret-valu" })).status
    ).toBe(401);
    expect(await storage.alerts.first(id)).toBeUndefined();
    expect(asked).toEqual([]);
    expect(
      (await call(opens("a"), { "x-raaqeb-secret": "s3cret-value" })).status
    ).toBe(200);
    expect(await storage.alerts.first(id)).toBeDefined();
  });

  test("headers the install key cannot open admit nobody, the right value included", async () => {
    const { call, id, storage, token } = await setup({
      ...axiom,
      credentials: {
        headers: [{ name: "X-Raaqeb-Secret", value: "s3cret-value" }],
      },
    });
    const sent = { "x-raaqeb-secret": "s3cret-value" };
    const response = await call(
      opens("a"),
      sent,
      token,
      await scratchInstallKey()
    );
    expect(response.status).toBe(401);
    expect(await storage.alerts.first(id)).toBeUndefined();
    expect((await call(opens("a"), sent)).status).toBe(200);
  });

  test.each([
    ["a body that is not JSON", "action=Open", 400],
    ["a state in neither list", { action: "Firing" }, 422],
    ["no key where the monitor reads one", { action: "Open" }, 422],
  ])(
    "%s answers 4xx with the reason and changes nothing",
    async (_, body, status) => {
      const { asked, call, id, storage } = await setup();
      const response = await call(body);
      expect(response.status).toBe(status);
      expect((await response.text()).length).toBeGreaterThan(0);
      expect(await storage.alerts.first(id)).toBeUndefined();
      expect(await storage.heartbeats.recent(id, 10)).toEqual([]);
      expect(asked).toEqual([]);
    }
  );

  test("a token no webhook monitor has answers 404", async () => {
    const { call, token } = await setup();
    const other = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    expect((await call(opens("a"), {}, other)).status).toBe(404);
    expect((await call(opens("a"), {}, "not a token")).status).toBe(404);
  });

  test("a monitor holds a hundred open alerts: one more answers 409, and one already open answers 200", async () => {
    const { call, id, storage } = await setup();
    for (let index = 0; index < alertsMax; index += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: each call is one write, in order
      await storage.alerts.open(id, `k${index}`, index, undefined, alertsMax);
    }
    expect((await call(opens("one-more"))).status).toBe(409);
    expect((await call(opens("k7"))).status).toBe(200);
    await call(closes("k0"));
    expect((await call(opens("one-more"))).status).toBe(200);
  });

  test("a paused monitor takes the call and asks for no check", async () => {
    const { asked, call, id, storage } = await setup();
    await storage.monitors.pause([id]);
    expect((await call(opens("a"))).status).toBe(200);
    expect(await storage.alerts.first(id)).toBeDefined();
    expect(asked).toEqual([]);
  });

  test("a save that leaves every open alert closable keeps them all", async () => {
    const { call, id, storage } = await setup();
    await call(opens("a"));
    await editMonitor(storage, key, id, {
      ...axiom,
      config: {
        ...config,
        downValues: ["Open", "Firing"],
        messagePaths: ["event.description"],
        upValues: ["closed", "Resolved"],
      },
      name: "Renamed",
    });
    expect(await storage.alerts.first(id)).toBeDefined();
    await call(closes("a"));
    expect(await storage.alerts.first(id)).toBeUndefined();
  });

  test.each([
    ["another key path", { keyPath: "event.title" }],
    ["another state path", { statePath: "state" }],
    ["its closed value taken away", { upValues: ["Resolved"] }],
  ])(
    "a save with %s closes the open alerts, which no call could close any more",
    async (_, change) => {
      const { call, id, storage } = await setup();
      await call(opens("a"));
      await editMonitor(storage, key, id, {
        ...axiom,
        config: { ...config, ...change },
      });
      expect(await storage.alerts.first(id)).toBeUndefined();
    }
  );

  test("a save that clears the key path keeps the open alerts, and any closed call then ends them all", async () => {
    const { call, id, storage } = await setup();
    await call(opens("a"));
    await call(opens("b"));
    await editMonitor(storage, key, id, {
      ...axiom,
      config: { ...config, keyPath: undefined },
    });
    expect(await storage.alerts.first(id)).toBeDefined();
    await call(closes("c"));
    expect(await storage.alerts.first(id)).toBeUndefined();
  });

  test("a save that starts reading a key closes the one alert the monitor held without one", async () => {
    const { call, id, storage } = await setup({
      ...axiom,
      config: { ...config, keyPath: undefined },
    });
    await call(opens("a"));
    await editMonitor(storage, key, id, axiom);
    expect(await storage.alerts.first(id)).toBeUndefined();
  });

  test("a save as another check type closes them too", async () => {
    const { call, id, storage } = await setup();
    await call(opens("a"));
    await editMonitor(storage, key, id, {
      ...axiom,
      config: { host: "db.example.test", port: 5432, type: "tcp" },
    });
    expect(await storage.alerts.first(id)).toBeUndefined();
  });

  test("a heartbeat monitor's token is no webhook monitor's: the call answers 404 and stores nothing", async () => {
    const { call, storage } = await setup();
    const beat = await storage.monitors.create({
      ...axiom,
      config: {
        schedule: { everyMs: 300_000, kind: "every" },
        type: "heartbeat",
      },
    });
    const token = (await storage.monitors.heartbeatTokenOf(beat.id)) ?? "";
    expect(token).toHaveLength(22);
    expect((await call(opens("a"), {}, token)).status).toBe(404);
    expect(await storage.alerts.first(beat.id)).toBeUndefined();
    expect(await storage.heartbeats.recent(beat.id, 10)).toEqual([]);
  });
});

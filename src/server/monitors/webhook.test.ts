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
import { createMonitor, editMonitor, pauseMonitors } from "./monitors.ts";
import { closeAlerts, receiveAlertCall } from "./webhook.ts";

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

/** A scheduler's "check now" that notes which monitor was asked for. */
const checkOf =
  (asked: string[]): CheckRequests["checkNow"] =>
  (monitorId) => {
    asked.push(monitorId);
    return { answer: "queued", from: 0 };
  };

/** A saved external alert monitor, the checks asked of the scheduler, and a caller of its URL. */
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
  const scheduler: CheckRequests = { checkNow: checkOf(asked) };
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

describe("a call to an external alert monitor's URL", () => {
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
    ["a body that is not JSON", "action=Open", 400, ""],
    ["a state in neither list", { action: "Firing" }, 422, ': "Firing"'],
    ["no key where the monitor reads one", { action: "Open" }, 422, ""],
  ])(
    "%s answers 4xx, opens nothing, and is kept by its answer without the body",
    async (_, body, status, said) => {
      const { asked, call, id, storage } = await setup();
      const response = await call(body);
      expect(response.status).toBe(status);
      expect(await storage.alerts.first(id)).toBeUndefined();
      expect(asked).toEqual([]);
      const [kept] = await storage.heartbeats.recent(id, 10);
      expect(kept?.refused?.status).toBe(status);
      expect(kept?.failure).toBeUndefined();
      // The tool is told the value it sent; the list keeps nothing of the body.
      expect(await response.text()).toBe(`${kept?.refused?.message}${said}`);
      expect(kept?.refused?.message).not.toContain("Firing");
      expect(await storage.heartbeats.accepted(id)).toBe(false);
    }
  );

  test("a call refused for its headers or its token is not kept: a stranger fills no list", async () => {
    const { call, id, storage, token } = await setup({
      ...axiom,
      credentials: {
        headers: [{ name: "X-Raaqeb-Secret", value: "s3cret-value" }],
      },
    });
    expect((await call({ action: "Firing" })).status).toBe(401);
    const other = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
    expect((await call({ action: "Firing" }, {}, other)).status).toBe(404);
    expect(await storage.heartbeats.recent(id, 10)).toEqual([]);
  });

  test("a good call is kept as accepted, open or closed", async () => {
    const { call, id, storage } = await setup();
    expect(await storage.heartbeats.accepted(id)).toBe(false);
    await call(closes("a"));
    expect(await storage.heartbeats.accepted(id)).toBe(true);
  });

  test("a token no external alert monitor has answers 404", async () => {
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

  test.each([
    ["new message paths and values", { messagePaths: ["event.description"] }],
    ["another key path", { keyPath: "event.title" }],
    ["another state path", { statePath: "state" }],
    ["its closed value taken away", { upValues: ["Resolved"] }],
    ["no key path", { keyPath: undefined }],
  ])("a save with %s keeps the open alerts", async (_, change) => {
    const { call, id, storage } = await setup();
    await call(opens("a"));
    await editMonitor(storage, key, id, {
      ...axiom,
      config: { ...config, ...change },
      name: "Renamed",
    });
    expect(await storage.alerts.count(id)).toBe(1);
  });

  test("a save as another check type closes the open alerts", async () => {
    const { call, id, storage } = await setup();
    await call(opens("a"));
    await editMonitor(storage, key, id, {
      ...axiom,
      config: { host: "db.example.test", port: 5432, type: "tcp" },
    });
    expect(await storage.alerts.first(id)).toBeUndefined();
  });

  /** An external alert monitor with one open alert whose stored settings no longer read; its check type is still stored. */
  async function damaged() {
    const at = await setup();
    await at.call(opens("a"));
    await runSql(at.location, "UPDATE monitors SET config = ? WHERE id = ?", [
      '{"type":"ping"}',
      at.id,
    ]);
    return at;
  }

  test("a monitor that cannot be read: the damage closes no alert, and none is closed by hand", async () => {
    const { asked, id, storage } = await damaged();
    asked.length = 0;
    expect(
      await closeAlerts(storage, { checkNow: checkOf(asked) }, id)
    ).toEqual({ ok: false, reason: "unreadable" });
    expect(await storage.alerts.count(id)).toBe(1);
    expect(asked).toEqual([]);
  });

  test("a repair that keeps the check type keeps the open alerts", async () => {
    const { id, storage } = await damaged();
    expect((await editMonitor(storage, key, id, axiom)).ok).toBe(true);
    expect(await storage.alerts.count(id)).toBe(1);
  });

  test("a repair as another check type closes the open alerts", async () => {
    const { id, storage } = await damaged();
    const repaired = await editMonitor(storage, key, id, {
      ...axiom,
      config: { host: "db.example.test", port: 5432, type: "tcp" },
    });
    expect(repaired.ok).toBe(true);
    expect(await storage.alerts.count(id)).toBe(0);
  });

  test("a call for a monitor that cannot be read: refused before its secret is read", async () => {
    const { id, location, storage, token } = await setup({
      ...axiom,
      credentials: {
        headers: [{ name: "X-Raaqeb-Secret", value: "s3cret-value" }],
      },
    });
    await runSql(location, "UPDATE monitors SET config = ? WHERE id = ?", [
      '{"type":"ping"}',
      id,
    ]);
    let read = 0;
    const watched = {
      ...storage,
      monitors: {
        ...storage.monitors,
        credentialsOf: (monitorId: string) => {
          read += 1;
          return storage.monitors.credentialsOf(monitorId);
        },
      },
    };
    const response = await receiveAlertCall(
      { boot: { installKey: key }, scheduler: undefined, storage: watched },
      token,
      new Request(`http://raaqeb.test/api/webhook/${token}`, {
        body: JSON.stringify(opens("a")),
        method: "POST",
      }),
      "203.0.113.7"
    );
    expect(response.status).toBe(503);
    expect(read).toBe(0);
    expect(await storage.heartbeats.recent(id, 10)).toEqual([]);
  });

  test("closing a monitor's open alerts closes every one and asks for its check", async () => {
    const { asked, call, id, storage } = await setup();
    await call(opens("a"));
    await call(opens("b"));
    asked.length = 0;
    const scheduler = { checkNow: checkOf(asked) };
    const before = Date.now();
    const closed = await closeAlerts(storage, scheduler, id);
    // The page waits for a check that starts from the close on, never one that read the alerts before it.
    expect(closed.ok && closed.from).toBeGreaterThanOrEqual(before);
    expect(await storage.alerts.count(id)).toBe(0);
    expect(asked).toEqual([id]);
  });

  test("closing when no alert is open is refused, and asks for no check", async () => {
    const { asked, id, storage } = await setup();
    const scheduler = { checkNow: checkOf(asked) };
    expect(await closeAlerts(storage, scheduler, id)).toEqual({
      ok: false,
      reason: "no_alert",
    });
    expect(asked).toEqual([]);
  });

  test("closing a paused monitor's open alerts asks for no check", async () => {
    const { asked, call, id, storage } = await setup();
    await call(opens("a"));
    await pauseMonitors(storage, [id]);
    asked.length = 0;
    expect(
      await closeAlerts(storage, { checkNow: checkOf(asked) }, id)
    ).toEqual({ from: undefined, ok: true });
    expect(await storage.alerts.count(id)).toBe(0);
    expect(asked).toEqual([]);
  });

  test("closing the open alerts of a monitor that is gone answers not found", async () => {
    const { storage } = await setup();
    expect(await closeAlerts(storage, undefined, "no-such-monitor")).toEqual({
      ok: false,
      reason: "not_found",
    });
  });

  test("a database that cannot close the alerts answers unavailable", async () => {
    const { id, storage } = await setup();
    const close = () => Promise.reject(new Error("database gone"));
    const broken = { ...storage, alerts: { ...storage.alerts, close } };
    expect(await closeAlerts(broken, undefined, id)).toEqual({
      ok: false,
      reason: "unavailable",
    });
  });

  test("a heartbeat monitor's token is no external alert monitor's: the call answers 404 and stores nothing", async () => {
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

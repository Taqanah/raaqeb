import { afterEach, describe, expect, test } from "bun:test";
import { scratchInstallKey } from "@/server/boot/fixture.ts";
import { sampleDownOf } from "@/server/notify/fixture.ts";
import { createNotificationQueue } from "@/server/notify/queue.ts";
import { newSigningSecret } from "@/server/notify/webhook.ts";
import {
  checksEveryMinute,
  d0,
  day,
  hour,
  type PagesScratch,
  scratchPages,
  site,
} from "@/server/pages/fixture.ts";
import { runSql, watchedBy } from "@/server/storage/fixture.ts";
import { steadyLimit } from "@/shared/domain/uptime.ts";
import { reasons } from "@/shared/schemas/reason.ts";
import { contentType } from "./exposition.ts";
import { readSamples, scrape } from "./scrape.ts";
import { makeMetricsToken } from "./token.ts";

const databaseSize = /^raaqeb_database_size_bytes [1-9]\d{4,}$/m;
const gauges = {
  failed: /^raaqeb_failed_notifications\{.*\} (\d+)$/m,
  oldest: /^raaqeb_oldest_pending_notification_seconds (\d+)$/m,
};
const residentMemory = /^raaqeb_resident_memory_bytes [1-9]\d{6,}$/m;

let scratch: PagesScratch | undefined;

afterEach(async () => {
  await scratch?.cleanup();
  scratch = undefined;
});

const today = d0 + day;
const noon = today + 12 * hour;

async function install() {
  scratch = await scratchPages(today);
  const { storage } = scratch;
  const made = await makeMetricsToken(storage);
  if (!made.ok) {
    throw new Error("no token made");
  }
  return {
    bearer: `Bearer ${made.token}`,
    location: scratch.location,
    storage,
  };
}

describe("a scrape request", () => {
  test("is not found while the endpoint is off, whatever it carries", async () => {
    scratch = await scratchPages(today);
    const { storage } = scratch;
    expect((await scrape(storage, null, noon)).status).toBe(404);
    expect((await scrape(storage, "Bearer x", noon)).status).toBe(404);
  });

  test("is refused with 401 and a bearer challenge for a missing or wrong token, and reads no monitor", async () => {
    const { storage } = await install();
    const reads: string[] = [];
    const watched = {
      ...storage,
      certificates: {
        ...storage.certificates,
        list: () => {
          reads.push("certificates");
          return storage.certificates.list();
        },
      },
      checks: {
        ...storage.checks,
        latest: () => {
          reads.push("checks");
          return storage.checks.latest();
        },
      },
      monitors: {
        ...storage.monitors,
        list: () => {
          reads.push("monitors");
          return storage.monitors.list();
        },
      },
    };
    for (const authorization of [null, "Bearer wrong", "Basic abc"]) {
      // biome-ignore lint/performance/noAwaitInLoops: each refusal is checked on its own
      const response = await scrape(watched, authorization, noon);
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe("Bearer");
      expect(await response.text()).toBe("");
    }
    expect(reads).toEqual([]);
  });

  test("answers 200 in the Prometheus text format, never cached, for the token", async () => {
    const { bearer, storage } = await install();
    const response = await scrape(storage, bearer, noon);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(contentType);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toContain("raaqeb_build_info{version=");
  });

  test("a scrape of a running install: its own gauges follow the monitors'", async () => {
    const { bearer, storage } = await install();
    const channel = await storage.channels.create({
      appliesToNew: false,
      config: {},
      locale: undefined,
      name: "ops",
      type: "webhook",
    });
    await storage.notifications.enqueue(
      [channel.id],
      "operator",
      {
        data: { lastRecordedAt: null },
        timestamp: new Date(noon).toISOString(),
        type: "checks.failing",
      },
      noon - 60_000
    );
    const text = await (
      await scrape(storage, bearer, noon, {
        overdueMs: () => 2000,
        recording: () => ({ failing: false, lastRecordedAt: noon - 5000 }),
        silenced: () => [],
      })
    ).text();
    expect(text).toContain(
      `raaqeb_last_recorded_check_timestamp_seconds ${(noon - 5000) / 1000}\n`
    );
    expect(text).toContain("raaqeb_most_overdue_check_seconds 2\n");
    expect(text).toContain("raaqeb_oldest_pending_notification_seconds 60\n");
    expect(text).toContain(
      `raaqeb_failed_notifications{channel="ops",channel_id="${channel.id}"} 0\n`
    );
    expect(text).toMatch(databaseSize);
    expect(text).toMatch(residentMemory);
    expect(text).toContain("raaqeb_build_info{version=");
  });

  test("a channel that takes no down: both documented alerts are due after four attempts, and stay so", async () => {
    const { bearer, location, storage } = await install();
    const { id: channel } = await storage.channels.create({
      appliesToNew: false,
      config: {
        secret: newSigningSecret(),
        url: "https://hooks.example.test/",
      },
      locale: undefined,
      name: "ops",
      type: "webhook",
    });
    await watchedBy(location, channel, ["m1"]);
    let now = noon;
    const queue = createNotificationQueue(
      storage,
      {
        fetch: (async () =>
          new Response("", { status: 503 })) as unknown as typeof fetch,
        now: () => now,
      },
      { installKey: await scratchInstallKey(), isStopped: () => false }
    );
    await queue.enqueue([channel], sampleDownOf({ id: "m1" }), now);
    queue.run(now);
    await queue.idle();
    let covered: readonly string[] = [];
    /** The two gauges this many minutes after the down was queued. */
    const after = async (minutes: number) => {
      while (now < noon + minutes * 60_000) {
        now += 10_000;
        queue.run(now);
        // biome-ignore lint/performance/noAwaitInLoops: one tick after another
        await queue.idle();
      }
      const text = await (
        await scrape(storage, bearer, now, {
          overdueMs: () => 0,
          recording: () => ({ failing: false, lastRecordedAt: now }),
          silenced: () => covered,
        })
      ).text();
      return [
        Number(gauges.failed.exec(text)?.[1]),
        Number(gauges.oldest.exec(text)?.[1]),
      ];
    };
    expect(await after(12)).toEqual([0, 720]);
    expect((await after(13))[0]).toBe(1);
    expect(await after(16)).toEqual([1, 960]);
    expect(await after(180)).toEqual([1, 10_800]);

    // What a window holds is neither failing nor late, whatever was refused before it.
    covered = ["m1"];
    expect(await after(181)).toEqual([0, 0]);
    covered = [];
    expect(await after(182)).toEqual([1, 10_920]);
  });

  test("answers 503 when the database does not answer", async () => {
    const { bearer, storage } = await install();
    const broken = {
      ...storage,
      monitors: {
        ...storage.monitors,
        list: () => Promise.reject(new Error("down")),
      },
    };
    expect((await scrape(broken, bearer, noon)).status).toBe(503);
  });
});

describe("the samples a scrape reads", () => {
  test("a monitor's latest check gives its state, response time and check time, and its group and check type label it", async () => {
    const { storage } = await install();
    const monitor = await storage.monitors.create({ ...site, group: "Core" });
    await checksEveryMinute(storage, monitor, noon - 3 * 60_000, noon, "up");
    const [sample] = await readSamples(storage, noon);
    expect(sample).toMatchObject({
      checkedAt: noon - 60_000,
      checkType: "http",
      group: "Core",
      monitor: "Site",
      paused: false,
      responseMs: 120,
      state: "up",
    });
  });

  test("a heartbeat monitor's run time is no response time", async () => {
    const { storage } = await install();
    const monitor = await storage.monitors.create({
      ...site,
      config: { schedule: { everyMs: hour, kind: "every" }, type: "heartbeat" },
    });
    await checksEveryMinute(storage, monitor, noon - 3 * 60_000, noon, "up");
    const [sample] = await readSamples(storage, noon);
    expect(sample).toMatchObject({ checkType: "heartbeat", state: "up" });
    expect(sample?.responseMs).toBeUndefined();
  });

  test("a paused monitor and a monitor with no check are read as such", async () => {
    const { storage } = await install();
    const fresh = await storage.monitors.create({ ...site, name: "Fresh" });
    const stopped = await storage.monitors.create({ ...site, name: "Stopped" });
    await storage.monitors.pause([stopped.id]);
    const samples = await readSamples(storage, noon);
    expect(samples.find((s) => s.monitor === fresh.name)).toMatchObject({
      group: "",
      paused: false,
      state: undefined,
    });
    expect(samples.find((s) => s.monitor === stopped.name)?.paused).toBe(true);
  });

  test("a monitor that cannot be read, up at its last check: no state and no response time, as a paused one", async () => {
    const { bearer, storage } = await install();
    const broken = await storage.monitors.create(site);
    await checksEveryMinute(storage, broken, noon - 3 * 60_000, noon, "up");
    await runSql(
      scratch?.location ?? { backend: "sqlite", file: "" },
      "UPDATE monitors SET config = ? WHERE id = ?",
      ['{"type":"ping"}', broken.id]
    );
    const text = await (await scrape(storage, bearer, noon)).text();
    expect(text).toContain("raaqeb_monitor_paused{");
    expect(text).not.toContain("raaqeb_monitor_up{");
    expect(text).not.toContain("raaqeb_monitor_response_seconds{");
  });

  test("the uptime ratio is one minus the outage time over the observed time in the last seven UTC days", async () => {
    const { storage } = await install();
    const monitor = await storage.monitors.create(site);
    await checksEveryMinute(storage, monitor, today, today + 11 * hour, "up");
    await checksEveryMinute(storage, monitor, today + 11 * hour, noon, "down");
    await storage.outages.open(monitor.id, today + 11 * hour, reasons.timeout);
    const [sample] = await readSamples(storage, noon);
    expect(sample?.uptime).toBeCloseTo(11 / 12, 6);
    expect(sample?.state).toBe("down");
  });

  test("a monitor with no observed time has no uptime ratio", async () => {
    const { storage } = await install();
    await storage.monitors.create(site);
    const [sample] = await readSamples(storage, noon);
    expect(sample?.uptime).toBeUndefined();
  });

  test("one monitor's unreadable record leaves that monitor's uptime out, never the scrape of the others", async () => {
    const { bearer, storage } = await install();
    const bad = await storage.monitors.create(site);
    const good = await storage.monitors.create({ ...site, name: "Good" });
    await checksEveryMinute(storage, bad, d0, d0 + 2 * hour, "up");
    await storage.checks.seal(bad.id, d0, steadyLimit(40 * 60_000), []);
    await checksEveryMinute(storage, bad, today, noon, "up");
    await checksEveryMinute(storage, good, today, noon, "up");
    await runSql(
      scratch?.location ?? { backend: "sqlite", file: "" },
      scratch?.location.backend === "postgres"
        ? "UPDATE sealed_days SET chunk = '\\x00ff'::bytea"
        : "UPDATE sealed_days SET chunk = x'00ff'"
    );
    const samples = await readSamples(storage, noon);
    expect(samples.find((s) => s.monitorId === bad.id)?.uptime).toBeUndefined();
    expect(samples.find((s) => s.monitorId === good.id)?.uptime).toBe(1);
    expect((await scrape(storage, bearer, noon)).status).toBe(200);
  });

  test("a scrape reads no row per check: the day's checks stay summed in the database", async () => {
    const { bearer, storage } = await install();
    const monitor = await storage.monitors.create(site);
    await checksEveryMinute(storage, monitor, today, noon, "down");
    const { id } = monitor;
    const refuse = () => {
      throw new Error("a scrape read a row per check");
    };
    const response = await scrape(
      {
        ...storage,
        checks: {
          ...storage.checks,
          range: refuse,
          ranges: refuse,
          recent: refuse,
          series: refuse,
        },
      },
      bearer,
      noon
    );
    expect(response.status).toBe(200);
    const text = await response.text();
    expect(text).toContain(
      `raaqeb_monitor_up{monitor="Site",monitor_id="${id}",group="",check_type="http"} 0`
    );
    expect(text).toContain(
      `raaqeb_monitor_uptime_ratio{monitor="Site",monitor_id="${id}",group="",check_type="http",window="7d"} `
    );
  });

  test("the certificate record gives the expiry", async () => {
    const { storage } = await install();
    const monitor = await storage.monitors.create(site);
    await storage.certificates.replace({
      fingerprint: "AA:BB",
      issuer: "CN=CA",
      lastSeenAt: noon,
      monitorId: monitor.id,
      names: ["example.test"],
      subject: "CN=example.test",
      validFrom: noon - 30 * day,
      validTo: noon + 30 * day,
    });
    const [sample] = await readSamples(storage, noon);
    expect(sample?.certificateExpiresAt).toBe(noon + 30 * day);
  });

  test("one scrape's text carries every monitor", async () => {
    const { bearer, storage } = await install();
    const up = await storage.monitors.create({ ...site, name: "A" });
    const down = await storage.monitors.create({ ...site, name: "B" });
    await checksEveryMinute(storage, up, noon - 120_000, noon, "up");
    await checksEveryMinute(storage, down, noon - 120_000, noon, "down");
    const text = await (await scrape(storage, bearer, noon)).text();
    expect(text).toContain(
      `raaqeb_monitor_up{monitor="A",monitor_id="${up.id}",group="",check_type="http"} 1`
    );
    expect(text).toContain(
      `raaqeb_monitor_up{monitor="B",monitor_id="${down.id}",group="",check_type="http"} 0`
    );
  });

  test("two monitors of one name, as a duplicate or an import makes, are two series by their ids", async () => {
    const { bearer, storage } = await install();
    const first = await storage.monitors.create({ ...site, name: "API" });
    const second = await storage.monitors.create({ ...site, name: "API" });
    await checksEveryMinute(storage, first, noon - 120_000, noon, "up");
    await checksEveryMinute(storage, second, noon - 120_000, noon, "down");
    const text = await (await scrape(storage, bearer, noon)).text();
    expect(text).toContain(
      `raaqeb_monitor_up{monitor="API",monitor_id="${first.id}",group="",check_type="http"} 1`
    );
    expect(text).toContain(
      `raaqeb_monitor_up{monitor="API",monitor_id="${second.id}",group="",check_type="http"} 0`
    );
  });
});

import { afterEach, describe, expect, test } from "bun:test";
import { type Scratch, scratchStorage } from "@/server/auth/fixture.ts";
import { runSql } from "@/server/storage/fixture.ts";
import type { Storage } from "@/server/storage/storage.ts";
import { steadyLimit } from "@/shared/domain/uptime.ts";
import type { CheckResult } from "@/shared/schemas/check.ts";
import { monitorInputSchema } from "@/shared/schemas/monitor.ts";
import { reasons } from "@/shared/schemas/reason.ts";
import { readOutage } from "./outages.ts";

// An outage's read over a real database, at times the API's own test cannot choose.

let open: Scratch | undefined;
afterEach(async () => {
  await open?.cleanup();
  open = undefined;
});

const minute = 60_000;
/** Noon of a UTC day long over, so its checks can be sealed. */
const start = Date.UTC(2026, 0, 5, 12);

async function install() {
  open = await scratchStorage();
  const { location, storage } = open;
  return { location, storage };
}

async function monitor(storage: Storage, name = "Site"): Promise<string> {
  const { id } = await storage.monitors.create(
    monitorInputSchema.parse({
      config: { type: "http", url: "https://example.test/" },
      intervalMs: minute,
      name,
      retries: 0,
      timeoutMs: 1000,
    })
  );
  return id;
}

const wentDown = (storage: Storage, monitorId: string, startedAt = start) =>
  storage.transfer.writeOutages([
    { endedAt: undefined, monitorId, reason: reasons.timeout, startedAt },
  ]);

/** Stores a check of each result, a minute apart, the last one a minute before the outage. */
async function checksBefore(
  storage: Storage,
  monitorId: string,
  results: readonly CheckResult[]
): Promise<void> {
  for (const [index, result] of results.entries()) {
    // biome-ignore lint/performance/noAwaitInLoops: rows in order, as the scheduler writes them
    await storage.checks.record({
      capture: undefined,
      check: {
        attempts: 1,
        bytes: 0,
        monitorId,
        reason: result === "down" ? reasons.timeout : reasons.ok,
        responseMs: 10,
        result,
        startedAt: start - (results.length - index) * minute,
        statusCode: 200,
      },
      detail: undefined,
    });
  }
}

async function read(storage: Storage, monitorId: string) {
  const result = await readOutage(storage, monitorId, {});
  if (!result.ok) {
    throw new Error(`refused: ${result.reason}`);
  }
  return result.outage;
}

test("an outage and those near it say nothing of when the down notification went", async () => {
  const { storage } = await install();
  const site = await monitor(storage);
  const shop = await monitor(storage, "Shop");
  for (const id of [site, shop]) {
    // biome-ignore lint/performance/noAwaitInLoops: one monitor after another
    await wentDown(storage, id);
    await storage.outages.announce(id, start, {
      at: start + 1,
      channelIds: [],
      payload: undefined,
    });
  }
  const outage = await read(storage, site);
  expect(outage.others.total).toBe(1);
  expect(JSON.stringify(outage)).not.toContain("announcedAt");
});

describe("the outages near one", () => {
  test("began five minutes before it or after it at the most, on other monitors", async () => {
    const { storage } = await install();
    const site = await monitor(storage);
    await wentDown(storage, site);
    const five = 5 * minute;
    for (const [name, at] of [
      ["too early", start - five - 1],
      ["early", start - five],
      ["late", start + five],
      ["too late", start + five + 1],
    ] as const) {
      // biome-ignore lint/performance/noAwaitInLoops: one monitor after another
      await wentDown(storage, await monitor(storage, name), at);
    }
    const { others } = await read(storage, site);
    expect(others.items.map((each) => each.monitorName)).toEqual([
      "late",
      "early",
    ]);
    expect(others.total).toBe(2);
  });

  test("more than five near it: five listed, all counted, the monitor's own left out", async () => {
    const { storage } = await install();
    const site = await monitor(storage);
    await wentDown(storage, site);
    await wentDown(storage, site, start - 1);
    for (let index = 0; index < 6; index += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one monitor after another
      await wentDown(storage, await monitor(storage, `Site ${index}`));
    }
    const { others } = await read(storage, site);
    expect(others.items).toHaveLength(5);
    expect(others.total).toBe(6);
  });
});

describe("the last good check", () => {
  test("a last good check on a sealed day: still found", async () => {
    const { storage } = await install();
    const site = await monitor(storage);
    await checksBefore(storage, site, ["up", "degraded", "down", "down"]);
    await wentDown(storage, site);
    await storage.checks.seal(
      site,
      Date.UTC(2026, 0, 5),
      steadyLimit(2 * minute),
      []
    );
    const { check, lastGoodCheck } = await read(storage, site);
    expect(lastGoodCheck?.startedAt).toBe(start - 3 * minute);
    // The outage outlives the check that opened it.
    expect(check).toBeUndefined();
  });

  test("a last good check: looked for among twenty checks", async () => {
    const { storage } = await install();
    const downs = (count: number) => new Array<CheckResult>(count).fill("down");
    const near = await monitor(storage);
    await checksBefore(storage, near, ["up", ...downs(19)]);
    await wentDown(storage, near);
    const far = await monitor(storage);
    await checksBefore(storage, far, ["up", ...downs(21)]);
    await wentDown(storage, far);
    expect((await read(storage, near)).lastGoodCheck).toBeDefined();
    expect((await read(storage, far)).lastGoodCheck).toBeUndefined();
  });
});

test("a failure this version cannot read is corrupt, and a database that does not answer unavailable", async () => {
  const { location, storage } = await install();
  const site = await monitor(storage);
  await wentDown(storage, site);
  await runSql(
    location,
    "INSERT INTO failure_details (monitor_id, started_at, params) VALUES (?, ?, 'x')",
    [site, start]
  );
  expect(await readOutage(storage, site, {})).toEqual({
    id: site,
    ok: false,
    reason: "corrupt",
  });
  await storage.close();
  expect(await readOutage(storage, site, {})).toEqual({
    ok: false,
    reason: "unavailable",
  });
});

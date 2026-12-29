import { describe, expect, test } from "bun:test";
import { type Monitor, Stop } from "./client.ts";
import { askedOf, waitUntilHealthy } from "./wait.ts";

// Waiting on a pretend install: its clock starts at `start` when the wait
// does and moves only as the wait sleeps, and each test says what its checks
// found and when they began.

const start = 1_800_000_000_000;
const minute = 60_000;

interface Found {
  /** When it began, after the wait did. */
  readonly at: number;
  readonly state: "degraded" | "down" | "up" | null;
  /** How long until it is stored; at once when left out. */
  readonly takes?: number;
}

interface Scene {
  /** What asking for a check now answers: `on` runs one that finds the last thing found, `spent` that the key has no call left for ten seconds. */
  readonly ask?: "never" | "on" | "spent";
  readonly checks: readonly Found[];
  readonly name?: string;
  readonly pausedFrom?: number;
}

/** An install of these monitors and the wait's view of it. */
function install(scenes: readonly Scene[], silent: readonly number[] = []) {
  let elapsed = 0;
  const asks: { at: number; id: string }[] = [];
  const asked = scenes.map((): Found[] => []);
  const read = () => ({
    at: start + elapsed,
    monitors: scenes.map((scene, index): Monitor => {
      const known = [...scene.checks, ...(asked[index] ?? [])]
        .filter(({ at, takes = 0 }) => at + takes <= elapsed)
        .toSorted((a, b) => a.at - b.at)
        .at(-1);
      return {
        checkedAt: known && start + known.at,
        id: String(index),
        name: scene.name ?? `m${index}`,
        paused: elapsed >= (scene.pausedFrom ?? Number.POSITIVE_INFINITY),
        state: known?.state ?? null,
      };
    }),
  });
  return {
    asks,
    clock: {
      now: () => elapsed,
      sleep: (ms: number) => {
        elapsed += ms;
        return Promise.resolve();
      },
    },
    elapsed: () => elapsed,
    watched: {
      again: () =>
        silent.some((at) => elapsed >= at && elapsed < at + 10_000)
          ? Promise.reject(new Stop(4, "no answer"))
          : Promise.resolve(read()),
      checkNow: (id: string) => {
        const scene = scenes[Number(id)];
        asks.push({ at: elapsed, id });
        if (scene?.ask === "spent") {
          return Promise.resolve({ againMs: 10_000, quietMs: 10_000 });
        }
        if (scene?.ask !== "on") {
          return Promise.resolve({ againMs: Number.POSITIVE_INFINITY });
        }
        const state =
          scene.checks.findLast(({ at }) => at <= elapsed)?.state ?? "up";
        asked[Number(id)]?.push({ at: elapsed, state, takes: 500 });
        // The command's own reading of the answer, so how often it asks again is what is tested.
        return Promise.resolve(
          askedOf(200, { answer: "queued", from: start + elapsed })
        );
      },
      first: read(),
    },
  };
}

const waitOn = async (
  scenes: readonly Scene[],
  { forMs = 0, timeoutMs = 5 * minute } = {},
  silent: readonly number[] = []
) => {
  const pretend = install(scenes, silent);
  const waited = await waitUntilHealthy(
    pretend.watched,
    { forMs, timeoutMs },
    pretend.clock
  );
  return {
    ...pretend,
    result: waited.result,
    short: waited.short.map(({ monitor, why }) => [monitor.name, why]),
    took: pretend.elapsed(),
  };
};

describe("a wait for one healthy check", () => {
  test("passes over the state from before it, and over a check that began before it and ended after", async () => {
    const waited = await waitOn([
      {
        checks: [
          { at: -30_000, state: "up" },
          { at: -1000, state: "up", takes: 5000 },
          { at: minute, state: "up" },
        ],
      },
    ]);
    expect(waited.result).toBe("healthy");
    expect(waited.took).toBe(minute);
  });

  test("asks for a check at once, and ends with it", async () => {
    const waited = await waitOn([
      { ask: "on", checks: [{ at: -30_000, state: "up" }] },
    ]);
    expect(waited.result).toBe("healthy");
    expect(waited.took).toBeLessThan(5000);
    expect(waited.asks).toHaveLength(1);
  });

  test("goes on through a down one, asked for again every 15 seconds and no sooner", async () => {
    const waited = await waitOn([
      {
        ask: "on",
        checks: [
          { at: -30_000, state: "down" },
          { at: 40_000, state: "up" },
        ],
      },
    ]);
    expect(waited.result).toBe("healthy");
    expect(waited.took).toBe(40_000);
    expect(waited.asks.map(({ at }) => at)).toEqual([0, 16_000, 32_000]);
  });

  test("takes a degraded one for healthy", async () => {
    const { result } = await waitOn([
      { checks: [{ at: 1000, state: "degraded" }] },
    ]);
    expect(result).toBe("healthy");
  });

  test("needs one of every monitor of the group", async () => {
    const up = { checks: [{ at: 1000, state: "up" as const }] };
    const late = { checks: [{ at: 50_000, state: "up" as const }] };
    const waited = await waitOn([up, late, up]);
    expect(waited.result).toBe("healthy");
    expect(waited.took).toBe(50_000);
  });
});

describe("a wait for a time", () => {
  test("ends with a healthy check that began that long after the first", async () => {
    const waited = await waitOn(
      [
        {
          checks: [
            { at: 10_000, state: "up" },
            { at: 69_000, state: "up" },
            { at: 130_000, state: "up" },
          ],
        },
      ],
      { forMs: minute }
    );
    expect(waited.result).toBe("healthy");
    expect(waited.took).toBe(130_000);
  });

  test("asks for that check when it is due, not at the monitor's next interval", async () => {
    const waited = await waitOn([{ ask: "on", checks: [] }], { forMs: 5000 });
    expect(waited.result).toBe("healthy");
    expect(waited.asks.map(({ at }) => at)).toEqual([0, 6000]);
    expect(waited.took).toBe(8000);
  });

  test("starts over after a down check", async () => {
    const waited = await waitOn(
      [
        {
          checks: [
            { at: 10_000, state: "up" },
            { at: 40_000, state: "down" },
            { at: 72_000, state: "up" },
            { at: 100_000, state: "up" },
            { at: 132_000, state: "up" },
          ],
        },
      ],
      { forMs: minute }
    );
    expect(waited.took).toBe(132_000);
  });
});

describe("a wait that ends without being healthy", () => {
  test("a check down since the wait began: down at the timeout and not before", async () => {
    const waited = await waitOn(
      [
        { checks: [{ at: 1000, state: "down" }], name: "API" },
        { checks: [{ at: 1000, state: "up" }] },
      ],
      { timeoutMs: minute }
    );
    expect(waited.result).toBe("down");
    expect(waited.short).toEqual([["API", "down"]]);
    expect(waited.took).toBe(minute);
  });

  test.each<[string, Scene, string]>([
    [
      "no check began since",
      { checks: [{ at: -1000, state: "up" }] },
      "unchecked",
    ],
    [
      "the last check from before was down",
      { checks: [{ at: -1000, state: "down" }] },
      "unchecked",
    ],
    [
      "its probes went silent",
      { checks: [{ at: 1000, state: null }] },
      "unchecked",
    ],
    [
      "it was healthy for too short a time",
      { checks: [{ at: 1000, state: "up" }] },
      "not_long_enough",
    ],
  ])("could not tell when %s", async (_, scene, why) => {
    const waited = await waitOn([scene], {
      forMs: 30_000,
      timeoutMs: minute,
    });
    expect(waited.result).toBe("unknown");
    expect(waited.short).toEqual([["m0", why]]);
  });

  test("every monitor paused: could not tell, at once", async () => {
    const waited = await waitOn([{ checks: [], pausedFrom: 10_000 }]);
    expect(waited.result).toBe("unknown");
    expect(waited.short).toEqual([["m0", "paused"]]);
    expect(waited.took).toBe(10_000);
  });
});

test("a paused monitor beside others: they are judged without it", async () => {
  const up = { checks: [{ at: 1000, state: "up" as const }] };
  const broken = { checks: [{ at: 1000, state: "down" as const }] };
  const paused = { checks: [], pausedFrom: 0 };
  expect((await waitOn([paused, up])).result).toBe("healthy");
  const down = await waitOn([paused, broken], { timeoutMs: minute });
  expect(down.result).toBe("down");
  expect(down.short).toEqual([["m1", "down"]]);
});

test("a key that has spent its calls: no monitor is asked for a check until it may be", async () => {
  const waited = await waitOn(
    [
      { ask: "spent", checks: [{ at: 25_000, state: "up" }] },
      { ask: "spent", checks: [{ at: 25_000, state: "up" }] },
    ],
    { timeoutMs: minute }
  );
  expect(waited.result).toBe("healthy");
  expect(waited.asks.map(({ at }) => at)).toEqual([0, 10_000, 20_000]);
});

test("an install that stops answering for a while is asked again, and one that refuses ends the wait", async () => {
  const back = await waitOn(
    [{ checks: [{ at: 20_000, state: "up" }] }],
    {},
    [4000]
  );
  expect(back.result).toBe("healthy");
  const { clock, watched } = install([{ checks: [] }]);
  const refused = waitUntilHealthy(
    { ...watched, again: () => Promise.reject(new Stop(3, "revoked")) },
    { forMs: 0, timeoutMs: minute },
    clock
  );
  expect(refused).rejects.toThrow("revoked");
});

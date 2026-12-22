import { describe, expect, spyOn, test } from "bun:test";
import { askAgainMs, createOwnNetwork, holdAtMostMs } from "./own-network.ts";

const references = ["192.0.2.1", "198.51.100.1"];

/** The network over a connection the test answers by hand, two references counted. */
function network() {
  let clock = 1_000_000;
  const asks: ReturnType<typeof Promise.withResolvers<never>>[] = [];
  const freed: string[] = [];
  let lookups = 0;
  const own = createOwnNetwork(
    {
      connect: () => {
        const ask = Promise.withResolvers<never>();
        asks.push(ask);
        return ask.promise;
      },
    },
    {
      channelsOf: () => [],
      isStopped: () => false,
      lookup: () => {
        lookups += 1;
        return Promise.resolve(["93.184.216.34"]);
      },
      monotonic: () => clock,
      now: () => clock,
      onBack: () => undefined,
      onChange: () => undefined,
      onCounted: () => Promise.resolve(),
      onFree: (ids) => freed.push(...ids),
      onRecovered: () => undefined,
    }
  );
  own.use(references, references);
  return {
    advance: (ms: number) => {
      clock += ms;
    },
    /** The questions asked so far get an answer. */
    answer: () => {
      for (const { resolve } of asks) {
        resolve("" as never);
      }
    },
    asked: () => asks.length,
    freed,
    lookups: () => lookups,
    now: () => clock,
    own,
    /** The questions from the `from`th on get no answer. */
    silent: (from = 0) => {
      for (const { reject } of asks.slice(from)) {
        reject(new Error("timed out"));
      }
    },
  };
}

describe("the references' silence", () => {
  test("another host proves the network works while they are asked: it does not read as gone after", async () => {
    const quiet = [
      spyOn(process.stderr, "write").mockImplementation(() => true),
      spyOn(process.stdout, "write").mockImplementation(() => true),
    ];
    try {
      const net = network();
      const first = net.own.holds("m1", undefined, net.now(), net.now());
      net.silent();
      expect(await first).toBe(true);
      net.advance(askAgainMs);
      // Asked again on the tick, then for the host that answers, whose question ends first.
      net.own.run();
      net.own.answered("a.example.test");
      await Bun.sleep(1);
      net.silent(2 * references.length);
      await Bun.sleep(1);
      net.silent();
      await net.own.idle();
      expect(net.own.goneSince()).toBeUndefined();
      expect(net.freed).toEqual(["m1"]);
      expect(await net.own.gone()).toBe(false);
    } finally {
      for (const each of quiet) {
        each.mockRestore();
      }
    }
  });

  test("two hundred checks fail while the network is gone: one question to each reference in ten seconds", async () => {
    const quiet = spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const net = network();
      const first = net.own.holds("m0", undefined, net.now(), net.now());
      net.silent();
      await first;
      for (let second = 1; second < askAgainMs / 1000; second += 1) {
        net.advance(1000);
        // biome-ignore lint/performance/noAwaitInLoops: one second after the other
        await Promise.all(
          Array.from({ length: 200 }, (_, index) =>
            net.own.holds(`m${index}`, undefined, net.now(), net.now())
          )
        );
        net.own.run();
      }
      expect(net.asked()).toBe(references.length);
    } finally {
      quiet.mockRestore();
    }
  });

  /** The network goes, and ten minutes pass. */
  async function expired() {
    const net = network();
    const first = net.own.holds("m1", undefined, net.now(), net.now());
    net.silent();
    await first;
    net.advance(holdAtMostMs);
    net.own.run();
    net.silent();
    await net.own.idle();
    net.freed.length = 0;
    return net;
  }

  test("the network goes again after a check had passed: nothing is known once more", async () => {
    const net = await expired();
    net.own.passed(net.now());
    expect(net.own.goneSince()).toBeUndefined();
    net.advance(askAgainMs);
    net.own.run();
    net.answer();
    await net.own.idle();
    const before = net.now();
    net.advance(askAgainMs);
    const again = net.own.holds("m2", undefined, net.now(), net.now());
    net.silent();
    await again;
    expect(net.own.goneSince()).toBeDefined();
    // Begun while the network was back, it says nothing of now.
    net.own.passed(before);
    expect(net.own.goneSince()).toBeDefined();
    net.own.passed(net.now());
    expect(net.own.goneSince()).toBeUndefined();
  });

  test("a monitor judged while they were silent is checked at once when another host answers", async () => {
    const net = await expired();
    const judged = net.own.holds("m2", undefined, net.now(), net.now());
    net.silent();
    expect(await judged).toBe(false);
    net.own.answered("a.example.test");
    await Bun.sleep(1);
    net.silent();
    await net.own.idle();
    expect(net.freed).toEqual(["m1", "m2"]);
  });

  test("a check held over ten minutes that ends once the network is back is judged, and asked again at once", async () => {
    const net = await expired();
    const beganOn = net.now();
    net.advance(askAgainMs);
    net.own.run();
    net.answer();
    await net.own.idle();
    net.freed.length = 0;
    const late = net.own.holds("m1", undefined, beganOn, beganOn);
    net.answer();
    expect(await late).toBe(false);
    expect(net.freed).toEqual(["m1"]);
    // One never held before still has its ten minutes: it began while the network was gone.
    const first = net.own.holds("m2", undefined, beganOn, beganOn);
    net.answer();
    expect(await first).toBe(true);
    expect(net.freed).toEqual(["m1", "m2"]);
  });

  test("with no reference named a failing check looks nothing up", async () => {
    const net = network();
    net.own.use([], []);
    expect(
      await net.own.holds("m1", "a.example.test", net.now(), net.now())
    ).toBe(false);
    expect(net.lookups()).toBe(0);
  });
});

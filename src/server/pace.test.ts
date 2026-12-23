import { describe, expect, test } from "bun:test";
import { busyAnswer, createPace, type PaceLimits } from "./pace.ts";

/** A clock that moves only when the pace waits, so a test reads exact times; a turn's deadline passes at once when `late`, never otherwise. */
function fakeClock(late = false) {
  let time = 0;
  return {
    after: () =>
      late ? Promise.resolve() : new Promise<void>(() => undefined),
    now: () => time,
    wait: async (ms: number) => {
      await Promise.resolve();
      time += ms;
    },
  };
}

/** A render that records when it started and ends when told. */
function held(clock: { now: () => number }, starts: number[], answer = "done") {
  let end: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => {
    end = resolve;
  });
  return {
    end,
    render: async () => {
      starts.push(clock.now());
      await ended;
      return answer;
    },
  };
}

function limits(
  gapMs: number,
  waiting: number,
  overrun = 2,
  burst = 1
): PaceLimits {
  return { burst, gapMs, overrun, turnMs: 5000, waiting };
}

/** Lets every pending turn of the event loop run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: each turn lets the next settle
    await Promise.resolve();
  }
}

describe("the render pace", () => {
  test("renders run one at a time, each starting at least the gap after the one before", async () => {
    const clock = fakeClock();
    const pace = createPace(limits(250, 5), clock);
    const starts: number[] = [];
    const answers = await Promise.all(
      [1, 2, 3].map(() =>
        pace.run(async () => {
          starts.push(clock.now());
          await clock.wait(40);
          return "done";
        })
      )
    );
    expect(answers).toEqual(["done", "done", "done"]);
    expect(starts).toEqual([0, 250, 500]);
  });

  test("a burst runs without a gap as far as it has saved up, one a gap after that, and saves up again while idle", async () => {
    const clock = fakeClock();
    const pace = createPace(limits(500, 10, 2, 3), clock);
    const starts: number[] = [];
    const run = () =>
      pace.run(() => {
        starts.push(clock.now());
        return Promise.resolve("done");
      });
    await Promise.all([1, 2, 3, 4, 5].map(run));
    expect(starts).toEqual([0, 0, 0, 500, 1000]);
    await clock.wait(1500);
    await Promise.all([1, 2, 3, 4].map(run));
    expect(starts.slice(5)).toEqual([2500, 2500, 2500, 3000]);
  });

  test("a render waits for the one before it to end, within that one's turn", async () => {
    const clock = fakeClock();
    const pace = createPace(limits(100, 5), clock);
    const starts: number[] = [];
    const first = held(clock, starts);
    const one = pace.run(first.render);
    const two = pace.run(() => {
      starts.push(clock.now());
      return Promise.resolve("second");
    });
    await settle();
    await clock.wait(1000);
    expect(starts).toEqual([0]);
    first.end();
    expect(await one).toBe("done");
    expect(await two).toBe("second");
    expect(starts).toHaveLength(2);
  });

  test("waiting renders start in the order they asked", async () => {
    const clock = fakeClock();
    const pace = createPace(limits(0, 10), clock);
    const order: number[] = [];
    const first = held(clock, []);
    const running = pace.run(first.render);
    const waiting = [1, 2, 3, 4].map((i) =>
      pace.run(() => {
        order.push(i);
        return Promise.resolve(i);
      })
    );
    first.end();
    await Promise.all([running, ...waiting]);
    expect(order).toEqual([1, 2, 3, 4]);
  });

  test("the memo's answers and the renders it does not keep: they take turns, each line in the order asked", async () => {
    const clock = fakeClock();
    const pace = createPace(limits(0, 10), clock);
    const order: string[] = [];
    const first = held(clock, []);
    const running = pace.run(first.render);
    const named = (name: string) => () => {
      order.push(name);
      return Promise.resolve(name);
    };
    const waiting = [
      pace.run(named("other 1")),
      pace.run(named("other 2")),
      pace.run(named("view"), "first"),
      pace.run(named("stale view"), "refresh"),
    ];
    first.end();
    await Promise.all([running, ...waiting]);
    expect(order).toEqual(["view", "other 1", "stale view", "other 2"]);
  });

  test("an overview's refresh: it runs before the refreshes waiting, after the overviews before it", async () => {
    const clock = fakeClock();
    const pace = createPace(limits(0, 10), clock);
    const order: string[] = [];
    const first = held(clock, []);
    const running = pace.run(first.render);
    const named = (name: string) => () => {
      order.push(name);
      return Promise.resolve(name);
    };
    const waiting = [
      pace.run(named("history"), "refresh"),
      pace.run(named("new view"), "first"),
      pace.run(named("overview"), "overview"),
      pace.run(named("feed"), "refresh"),
      pace.run(named("overview in English"), "overview"),
    ];
    first.end();
    await Promise.all([running, ...waiting]);
    expect(order).toEqual([
      "overview",
      "overview in English",
      "history",
      "new view",
      "feed",
    ]);
  });

  test("a full room of renders the memo does not keep: neither a refresh nor a first render is refused", async () => {
    const clock = fakeClock();
    const pace = createPace(limits(0, 1), clock);
    const first = held(clock, []);
    const running = pace.run(first.render);
    const other = pace.run(() => Promise.resolve("other"));
    expect(await pace.run(() => Promise.resolve("refused"))).toBeUndefined();
    const view = pace.run(() => Promise.resolve("view"), "first");
    expect(
      await pace.run(() => Promise.resolve("refused"), "first")
    ).toBeUndefined();
    const refreshes = [1, 2, 3].map((each) =>
      pace.run(() => Promise.resolve(`refresh ${each}`), "refresh")
    );
    first.end();
    expect(await Promise.all([running, other, view, ...refreshes])).toEqual([
      "done",
      "other",
      "view",
      "refresh 1",
      "refresh 2",
      "refresh 3",
    ]);
  });

  test("a render past the waiting room is refused and never runs, and the ones before it still do", async () => {
    const clock = fakeClock();
    const pace = createPace(limits(0, 1), clock);
    const first = held(clock, []);
    const running = pace.run(first.render);
    const waiting = pace.run(() => Promise.resolve("a"));
    let ran = false;
    const refused = await pace.run(() => {
      ran = true;
      return Promise.resolve("refused");
    });
    expect(refused).toBeUndefined();
    expect(ran).toBe(false);
    first.end();
    expect(await running).toBe("done");
    expect(await waiting).toBe("a");
  });

  test("a render still running when its turn's deadline passes gives up its slot: the next starts and never waits on it", async () => {
    const clock = fakeClock(true);
    const pace = createPace(limits(100, 1), clock);
    const starts: number[] = [];
    const wedged = held(clock, starts);
    const stuck = pace.run(wedged.render);
    const next = pace.run(() => {
      starts.push(clock.now());
      return Promise.resolve("next");
    });
    expect(await next).toBe("next");
    expect(starts).toEqual([0, 100]);
    wedged.end();
    expect(await stuck).toBe("done");
  });

  test("renders running past their deadline, as many as allowed: every render is refused until one ends", async () => {
    const clock = fakeClock(true);
    const pace = createPace(limits(0, 5, 2), clock);
    const one = held(clock, [], "one");
    const two = held(clock, [], "two");
    const first = pace.run(one.render);
    const second = pace.run(two.render);
    await settle();
    expect(await pace.run(() => Promise.resolve("a"))).toBeUndefined();
    one.end();
    expect(await first).toBe("one");
    expect(await pace.run(() => Promise.resolve("b"))).toBe("b");
    two.end();
    expect(await second).toBe("two");
  });

  test("renders that end within their turn never count as running past it, and one that does still counts", async () => {
    const deadlines: (() => void)[] = [];
    const clock = {
      ...fakeClock(),
      after: () => new Promise<void>((pass) => deadlines.push(pass)),
    };
    const pace = createPace(limits(0, 5, 1), clock);
    expect(await pace.run(() => Promise.resolve("one"))).toBe("one");
    expect(await pace.run(() => Promise.resolve("two"))).toBe("two");
    const wedged = held(clock, []);
    const stuck = pace.run(wedged.render);
    await settle();
    for (const pass of deadlines) {
      pass();
    }
    await settle();
    expect(await pace.run(() => Promise.resolve("b"))).toBeUndefined();
    wedged.end();
    expect(await stuck).toBe("done");
    expect(await pace.run(() => Promise.resolve("b"))).toBe("b");
  });

  test("a render that ran past its turn and then ends leaves the turn with the render that took it", async () => {
    const deadlines: (() => void)[] = [];
    const clock = {
      ...fakeClock(),
      after: () => new Promise<void>((pass) => deadlines.push(pass)),
    };
    const pace = createPace(limits(0, 5), clock);
    const starts: number[] = [];
    const wedged = held(clock, starts);
    const second = held(clock, starts);
    const runs = [
      pace.run(wedged.render),
      pace.run(second.render),
      pace.run(() => {
        starts.push(clock.now());
        return Promise.resolve("third");
      }),
    ];
    await settle();
    deadlines[0]?.();
    await settle();
    expect(starts).toHaveLength(2);
    wedged.end();
    await settle();
    expect(starts).toHaveLength(2);
    second.end();
    expect(await Promise.all(runs)).toEqual(["done", "done", "third"]);
  });

  test("a render that throws rejects its own caller and frees the turn for the next", async () => {
    const pace = createPace(limits(0, 2), fakeClock());
    const failed = pace.run(() => Promise.reject(new Error("render failed")));
    const next = pace.run(() => Promise.resolve("next"));
    await expect(failed).rejects.toThrow("render failed");
    expect(await next).toBe("next");
  });
});

describe("the answer to a render with no room", () => {
  test("is a 503 that asks to try again in a second, in plain text", async () => {
    const answer = busyAnswer();
    expect(answer.status).toBe(503);
    expect(answer.headers.get("retry-after")).toBe("1");
    expect(answer.headers.get("content-type")).toBe(
      "text/plain; charset=utf-8"
    );
    expect(answer.headers.get("cache-control")).toBe("no-store");
    expect(await answer.text()).toBe("Service Unavailable");
  });
});

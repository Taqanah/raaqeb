/**
 * The render pace: a full render keeps memory the allocator gives back only once renders slow down,
 * so a stranger's renders run one at a time, a gap apart. The memo's answers and the other pages
 * wait in two lines that take turns, so neither crowd holds the other back.
 */

/** A render of an answer the memo keeps: `first`, one it holds nothing for yet, refused past the line's waiting room; `refresh`, one that went stale, never refused for room; `overview`, a stale overview, which goes before the line's other renders: it is where an outage shows. */
export type Kept = "first" | "overview" | "refresh";

/** How far apart renders start, how long one may hold its turn, how many may run on past it, and how many may wait. */
export interface PaceLimits {
  /** How many renders may start with no gap after an idle spell: one turn saved up for each gap that passed, at most this many. */
  readonly burst: number;
  readonly gapMs: number;
  /** Renders still running past their turn's deadline; past this many, every render is refused until one ends. */
  readonly overrun: number;
  readonly turnMs: number;
  readonly waiting: number;
}

export interface Pace {
  /** Runs `render` when its turn comes; nothing, and `render` never runs, when there is no room for it. */
  readonly run: <T>(
    render: () => Promise<T>,
    kept?: Kept
  ) => Promise<T | undefined>;
}

/** The clock a pace waits on, which a test replaces. */
export interface PaceClock {
  /** Settles when a turn's deadline passes. */
  readonly after: (ms: number) => Promise<void>;
  readonly now: () => number;
  readonly wait: (ms: number) => Promise<void>;
}

const realClock: PaceClock = {
  after: (ms) => Bun.sleep(ms),
  now: performance.now.bind(performance),
  wait: (ms) => Bun.sleep(ms),
};

/** The pace over a clock. */
export function createPace(
  limits: PaceLimits,
  clock: PaceClock = realClock
): Pace {
  const memo: (() => void)[] = [];
  const others: (() => void)[] = [];
  // How many overviews wait at the head of the memo's line.
  let overviews = 0;
  // Whose turn it is when both lines wait: the line that did not go last.
  let memoNext = true;
  let busy = false;
  let overrunning = 0;
  // Turns saved up: one more for every gap that passes, at most the burst; a start spends one.
  let saved = limits.burst;
  let savedAt = clock.now();

  const ignore = () => undefined;

  /** Adds the turns the gaps since the last count saved up. */
  const save = () => {
    const now = clock.now();
    saved =
      limits.gapMs > 0
        ? Math.min(limits.burst, saved + (now - savedAt) / limits.gapMs)
        : limits.burst;
    savedAt = now;
  };

  /** Starts the next waiting render, at least the gap after the one before, once no render holds the turn. */
  const next = (): void => {
    if (busy) {
      return;
    }
    const [turn, other] = memoNext ? [memo, others] : [others, memo];
    const taken = turn.length > 0 ? turn : other;
    const start = taken.shift();
    if (!start) {
      return;
    }
    memoNext = taken !== memo;
    if (taken === memo && overviews > 0) {
      overviews -= 1;
    }
    busy = true;
    const launch = () => {
      save();
      saved -= 1;
      start();
    };
    save();
    const due = saved >= 1 ? 0 : (1 - saved) * limits.gapMs;
    if (due > 0) {
      clock.wait(due).then(launch, launch);
    } else {
      launch();
    }
  };

  /** Frees the turn once: when the render ends, or at its deadline if it runs on, which counts it as running past its deadline until it ends. */
  const turn = (answer: Promise<unknown>) => {
    let free = true;
    let ended = false;
    let late = false;
    const release = () => {
      if (free) {
        free = false;
        busy = false;
        next();
      }
    };
    const end = () => {
      ended = true;
      if (late) {
        overrunning -= 1;
      }
      release();
    };
    answer.then(end, end);
    clock.after(limits.turnMs).then(() => {
      if (!ended) {
        late = true;
        overrunning += 1;
        release();
      }
    }, ignore);
  };

  return {
    run: <T>(render: () => Promise<T>, kept?: Kept): Promise<T | undefined> => {
      const line = kept ? memo : others;
      if (
        overrunning >= limits.overrun ||
        (kept !== "refresh" &&
          kept !== "overview" &&
          line.length >= limits.waiting + (busy ? 0 : 1))
      ) {
        return Promise.resolve(undefined);
      }
      return new Promise<T | undefined>((resolve, reject) => {
        const start = () => {
          const answer = render();
          answer.then(resolve, reject);
          turn(answer);
        };
        if (kept === "overview") {
          memo.splice(overviews, 0, start);
          overviews += 1;
        } else {
          line.push(start);
        }
        next();
      });
    },
  };
}

/** The answer to a render there was no room for: try again in a second. */
export function busyAnswer(): Response {
  return new Response("Service Unavailable", {
    headers: {
      "cache-control": "no-store",
      "content-type": "text/plain; charset=utf-8",
      "retry-after": "1",
    },
    status: 503,
  });
}

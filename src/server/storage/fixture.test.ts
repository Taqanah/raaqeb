import { afterEach, describe, expect, test } from "bun:test";
import {
  fixtureBackend,
  fixtureUrl,
  runSql,
  scratchDatabase,
  seededRandom,
} from "./fixture.ts";

describe("which backend the tests target", () => {
  test("the boot setting DATABASE_URL never turns a test run onto a real database", () => {
    expect(
      fixtureBackend({ DATABASE_URL: "postgres://raaqeb:pw@db.example/prod" })
    ).toBe("sqlite");
  });

  test("each worker of a parallel run: a database of its own, among those the run drops", () => {
    const of = (worker?: string) =>
      fixtureUrl({
        BUN_TEST_WORKER_ID: worker,
        RAAQEB_TEST_DATABASE_URL: "postgres://raaqeb:raaqeb@localhost:5432/run",
      });
    expect([of(), of("1"), of("2")]).toEqual([
      "postgres://raaqeb:raaqeb@localhost:5432/run",
      "postgres://raaqeb:raaqeb@localhost:5432/run_copy_w1",
      "postgres://raaqeb:raaqeb@localhost:5432/run_copy_w2",
    ]);
  });

  test("the Postgres run names its database in its own variable", () => {
    expect(
      fixtureBackend({
        RAAQEB_TEST_DATABASE_URL:
          "postgres://raaqeb:raaqeb@localhost:5432/raaqeb",
      })
    ).toBe("postgres");
  });
});

describe("a raw statement on the scratch database", () => {
  let cleanup: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await cleanup?.();
    cleanup = undefined;
  });

  test("answers a millisecond timestamp and a count as numbers, with `?` for each parameter, on either backend", async () => {
    const { cleanup: remove, location } = await scratchDatabase();
    cleanup = remove;
    const at = 1_700_000_060_000;
    const rows = await runSql(
      location,
      "SELECT CAST(? AS BIGINT) AS at, count(*) AS n, ? AS word",
      [at, "x"]
    );
    expect(rows).toEqual([{ at, n: 1, word: "x" }]);
  });
});

describe("the seeded generator", () => {
  const drawn = (seed: number, count: number) => {
    const next = seededRandom(seed);
    return Array.from({ length: count }, () => next());
  };

  test("a million draws: rare ones follow each other as often as chance has it", () => {
    const draws = drawn(1, 1_000_000);
    const rare = (at: number, below: number) => (draws[at] ?? 1) < below;
    /** How many draws under the threshold have one under it so many draws later. */
    const pairs = (below: number, apart: number) =>
      draws.filter((_, at) => rare(at, below) && rare(at + apart, below))
        .length;
    for (const apart of [1, 2, 3, 4, 5]) {
      // Chance gives 100 and 2,500, and strays from them by 40 and 200 less than once in 10,000 times.
      expect(Math.abs(pairs(0.01, apart) - 100)).toBeLessThan(40);
      expect(Math.abs(pairs(0.05, apart) - 2500)).toBeLessThan(200);
    }
    const triples = draws.filter(
      (_, at) => rare(at, 0.05) && rare(at + 1, 0.05) && rare(at + 2, 0.05)
    ).length;
    expect(Math.abs(triples - 125)).toBeLessThan(45);
    // A generator that loops draws the same few thousand over and over.
    expect(new Set(draws.slice(0, 100_000)).size).toBeGreaterThan(99_980);
  });

  test("neighbouring seeds: their first draws tell nothing of each other", () => {
    const first = Array.from({ length: 10_000 }, (_, seed) => drawn(seed, 2));
    const both = first.filter(
      ([one = 1], seed) => one < 0.1 && (first[seed + 1]?.[0] ?? 1) < 0.1
    ).length;
    expect(Math.abs(both - 100)).toBeLessThan(40);
  });

  test("a seed's draws are the same on every machine and every Bun", () => {
    expect(drawn(17, 3)).toEqual([
      0.992_426_705_546_677_1, 0.807_635_584_380_477_7,
      0.156_076_753_744_855_52,
    ]);
  });
});

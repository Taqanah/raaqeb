import { afterEach, describe, expect, test } from "bun:test";
import { SQL as BunSql } from "bun";
import { getTableName, is, sql } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { SQLiteTable } from "drizzle-orm/sqlite-core";
import {
  type Connection,
  closeConnection,
  executor,
  type PostgresPool,
  poolRunner,
  postgresExecutor,
  tables,
} from "./connection.ts";
import { NoAnswerError } from "./deadline.ts";
import { connectTo, fixtureUrl, scratchDatabase } from "./fixture.ts";
import { migrateDatabase } from "./migrate.ts";
// biome-ignore lint/performance/noNamespaceImport: the test must see every table the schema file exports
import * as postgresSchema from "./schema/postgres.ts";
// biome-ignore lint/performance/noNamespaceImport: the test must see every table the schema file exports
import * as sqliteSchema from "./schema/sqlite.ts";

let open: { connection: Connection; cleanup: () => Promise<void> } | undefined;

async function migrated(): Promise<Connection> {
  const scratch = await scratchDatabase();
  const connection = await connectTo(scratch.location);
  open = { cleanup: scratch.cleanup, connection };
  await migrateDatabase(connection);
  return connection;
}

afterEach(async () => {
  if (open) {
    await closeConnection(open.connection);
    await open.cleanup();
    open = undefined;
  }
});

const groupCount = async (run: ReturnType<typeof executor>) => {
  const rows = await run.rows<{ n: number | string }>(
    sql`SELECT count(*) AS n FROM ${run.tables.groups}`
  );
  return Number(rows[0]?.n);
};

describe("a transaction on the connection", () => {
  test("two transactions asked for at once land one after the other, each whole", async () => {
    const run = executor(await migrated());
    const insert =
      (id: string, name: string) => (tx: ReturnType<typeof executor>) =>
        tx.run(
          sql`INSERT INTO ${tx.tables.groups} (${sql.identifier("id")}, ${sql.identifier("name")}, ${sql.identifier("created_at")}) VALUES (${id}, ${name}, 1)`
        );
    await Promise.all([
      run.transaction(async (tx) => {
        await insert("g1", "a")(tx);
        await insert("g2", "b")(tx);
      }),
      run.transaction(async (tx) => {
        await insert("g3", "c")(tx);
        await insert("g4", "d")(tx);
      }),
    ]);
    expect(await groupCount(run)).toBe(4);
  });

  test("a transaction that fails does not hold up the next one", async () => {
    const run = executor(await migrated());
    const failing = run.transaction(() => Promise.reject(new Error("first")));
    const next = run.transaction(async (tx) => {
      await tx.run(
        sql`INSERT INTO ${tx.tables.groups} (${sql.identifier("id")}, ${sql.identifier("name")}, ${sql.identifier("created_at")}) VALUES ('g1', 'a', 1)`
      );
    });
    await expect(failing).rejects.toThrow("first");
    await next;
    expect(await groupCount(run)).toBe(1);
  });

  test("lands nothing when the work throws, and the throw reaches the caller", async () => {
    const run = executor(await migrated());
    await expect(
      run.transaction(async (tx) => {
        await tx.run(
          sql`INSERT INTO ${tx.tables.groups} (${sql.identifier("id")}, ${sql.identifier("name")}, ${sql.identifier("created_at")}) VALUES ('g1', 'a', 1)`
        );
        throw new Error("half way");
      })
    ).rejects.toThrow("half way");
    expect(await groupCount(run)).toBe(0);
  });

  test("lands nothing when a statement fails", async () => {
    const run = executor(await migrated());
    await expect(
      run.transaction(async (tx) => {
        await tx.run(
          sql`INSERT INTO ${tx.tables.groups} (${sql.identifier("id")}, ${sql.identifier("name")}, ${sql.identifier("created_at")}) VALUES ('g1', 'a', 1)`
        );
        await tx.run(
          sql`INSERT INTO ${tx.tables.groups} (${sql.identifier("id")}, ${sql.identifier("name")}, ${sql.identifier("created_at")}) VALUES ('g2', 'a', 1)`
        );
      })
    ).rejects.toThrow();
    expect(await groupCount(run)).toBe(0);
    // The connection is usable after the rollback.
    await run.run(
      sql`INSERT INTO ${run.tables.groups} (${sql.identifier("id")}, ${sql.identifier("name")}, ${sql.identifier("created_at")}) VALUES ('g3', 'c', 1)`
    );
    expect(await groupCount(run)).toBe(1);
  });
});

describe("a statement on the connection", () => {
  test("answers how many rows it changed, inside a transaction or not", async () => {
    const run = executor(await migrated());
    const insert = (id: string) =>
      sql`INSERT INTO ${run.tables.groups} (${sql.identifier("id")}, ${sql.identifier("name")}, ${sql.identifier("created_at")}) VALUES (${id}, ${id}, 1)`;
    expect(await run.run(insert("g1"))).toBe(1);
    expect(
      await run.transaction(async (tx) => {
        await tx.run(insert("g2"));
        return tx.run(insert("g3"));
      })
    ).toBe(1);
    expect(
      await run.run(
        sql`DELETE FROM ${run.tables.groups} WHERE ${sql.identifier("created_at")} = 1`
      )
    ).toBe(3);
    expect(
      await run.run(
        sql`DELETE FROM ${run.tables.groups} WHERE ${sql.identifier("created_at")} = 1`
      )
    ).toBe(0);
  });

  test("reads a millisecond timestamp back as a number, inside a transaction or not", async () => {
    const run = executor(await migrated());
    const at = 1_700_000_060_000;
    const read = (on: ReturnType<typeof executor>) =>
      on.rows<{ at: unknown }>(sql`SELECT CAST(${at} AS BIGINT) AS at`);
    expect(await read(run)).toEqual([{ at }]);
    expect(await run.transaction((tx) => read(tx))).toEqual([{ at }]);
  });
});

describe("a statement the Postgres database does not answer", () => {
  // Answers long after the limit, as a database that never answers would.
  const silent = () =>
    new Promise<Iterable<never>>((resolve) => setTimeout(resolve, 400, []));
  const poolOf = (answers: () => Promise<Iterable<never>>): PostgresPool => ({
    execute: answers,
    transaction: (work) => work({ execute: answers }),
  });

  test("a read fails at the limit instead of waiting for good", async () => {
    const run = postgresExecutor(poolOf(silent), poolOf(silent), 30);
    await expect(run.rows(sql`SELECT 1`)).rejects.toThrow("did not answer");
  });

  test("a write fails at the limit too", async () => {
    const run = postgresExecutor(poolOf(silent), poolOf(silent), 30);
    await expect(run.run(sql`DELETE FROM x`)).rejects.toThrow("did not answer");
  });

  test("after one miss the next statements fail at once, without asking the database again", async () => {
    let asked = 0;
    const counting = () => {
      asked += 1;
      return silent();
    };
    const run = postgresExecutor(poolOf(counting), poolOf(counting), 30);
    await expect(run.rows(sql`SELECT 1`)).rejects.toThrow("did not answer");
    await expect(run.rows(sql`SELECT 1`)).rejects.toThrow("did not answer");
    await expect(run.run(sql`DELETE FROM x`)).rejects.toThrow("did not answer");
    expect(asked).toBe(1);
  });

  test("once the limit has passed again the database is asked, and a database that is back is read as before", async () => {
    const database: { back: boolean } = { back: false };
    let asked = 0;
    const flaky = () => {
      asked += 1;
      return database.back ? Promise.resolve([]) : silent();
    };
    let at = 1_700_000_000_000;
    const run = postgresExecutor(poolOf(flaky), poolOf(flaky), 30, () => at);
    await expect(run.rows(sql`SELECT 1`)).rejects.toThrow("did not answer");
    database.back = true;
    at += 29;
    await expect(run.rows(sql`SELECT 1`)).rejects.toThrow("did not answer");
    expect(asked).toBe(1);
    at += 1;
    expect(await run.rows(sql`SELECT 1`)).toEqual([]);
    expect(asked).toBe(2);
  });

  test("a statement answered after another's miss: the next one is asked at once", async () => {
    const second = Promise.withResolvers<Iterable<never>>();
    const never = new Promise<Iterable<never>>(() => undefined);
    const answers = [never, second.promise, Promise.resolve([])];
    const next = () => answers.shift() ?? never;
    // The clock stands still, so the wait after the miss never passes by itself.
    const run = postgresExecutor(poolOf(next), poolOf(next), 400, () => 0);
    const missed = run.rows(sql`SELECT 1`).catch(() => "missed");
    await Bun.sleep(200);
    const answered = run.rows(sql`SELECT 1`);
    expect(await missed).toBe("missed");
    second.resolve([]);
    expect(await answered).toEqual([]);
    expect(await run.rows(sql`SELECT 1`)).toEqual([]);
  });

  test("a slow statement inside a transaction is left to finish", async () => {
    const slow = () =>
      new Promise<Iterable<never>>((resolve) => setTimeout(resolve, 80, []));
    const run = postgresExecutor(poolOf(slow), poolOf(slow), 20);
    expect(await run.transaction((tx) => tx.rows(sql`SELECT 1`))).toEqual([]);
  });

  test("an answer inside the limit is read as before", async () => {
    const quick = () => Promise.resolve([]);
    const run = postgresExecutor(poolOf(quick), poolOf(quick), 30);
    expect(await run.rows(sql`SELECT 1`)).toEqual([]);
  });

  test("a statement past the limit is cancelled, and one answered in time is not", async () => {
    let cancelled = 0;
    const cancellable = (rows: Promise<Iterable<never>>) =>
      Object.assign(rows, {
        cancel: () => {
          cancelled += 1;
        },
      });
    const database: { answers: boolean } = { answers: true };
    const answers = () =>
      cancellable(database.answers ? Promise.resolve([]) : silent());
    const run = postgresExecutor(poolOf(answers), poolOf(answers), 30);
    await run.rows(sql`SELECT 1`);
    await run.run(sql`DELETE FROM x`);
    expect(cancelled).toBe(0);
    database.answers = false;
    await expect(run.rows(sql`SELECT 1`)).rejects.toThrow("did not answer");
    expect(cancelled).toBe(1);
  });
});

const postgresUrl = fixtureUrl();

describe.if(postgresUrl !== undefined)(
  "statements stuck on a Postgres lock past the limit",
  () => {
    test("leave the server and the pool, so other reads answer, and the table reads again once the lock is gone", async () => {
      const connection = await migrated();
      if (connection.backend !== "postgres") {
        throw new Error("the Postgres run opens Postgres");
      }
      let at = 1_700_000_000_000;
      const run = postgresExecutor(
        connection.db,
        poolRunner(connection),
        300,
        () => at
      );
      await run.run(sql`CREATE TABLE held (id integer)`);
      // One client holds the lock on a reserved connection; the other watches the server.
      const holder = new BunSql({ max: 2, url: postgresUrl ?? "" });
      const lock = await holder.reserve();
      const waiting = async () => {
        const [row] = await holder<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE wait_event_type = 'Lock' AND query LIKE '%FROM "held"%'`;
        return row?.n;
      };
      try {
        await lock`BEGIN`;
        await lock`LOCK TABLE held IN ACCESS EXCLUSIVE MODE`;
        // Every connection of the pool of 4, and more, waits on the lock.
        const stuck = Array.from({ length: 6 }, () =>
          run.rows(sql`SELECT count(*) AS n FROM ${sql.identifier("held")}`)
        );
        const failures = await Promise.allSettled(stuck);
        expect(
          failures.map((failure) =>
            failure.status === "rejected" &&
            failure.reason instanceof NoAnswerError
              ? "no answer"
              : failure.status
          )
        ).toEqual(Array.from({ length: 6 }, () => "no answer" as const));
        // A cancel reaches the server on a connection of its own, within milliseconds; a second covers a loaded machine.
        const deadline = Date.now() + 1000;
        let left = await waiting();
        while (left !== 0 && Date.now() < deadline) {
          // biome-ignore lint/performance/noAwaitInLoops: each read waits for the one before
          await Bun.sleep(50);
          left = await waiting();
        }
        expect(left).toBe(0);
        // Past the silent window, a read that needs no lock gets a connection and answers.
        at += 300;
        expect(await run.rows(sql`SELECT 1 AS one`)).toEqual([{ one: 1 }]);
        await lock`ROLLBACK`;
        expect(
          await run.rows(
            sql`SELECT count(*)::int AS n FROM ${sql.identifier("held")}`
          )
        ).toEqual([{ n: 0 }]);
      } finally {
        lock.release();
        await holder.close();
      }
    });
  }
);

/** A way to the test's Postgres that can lose the connections open through it, as a firewall that restarts does (no reset, and a new connection passes), or hold every statement back until told, as a pooler with no free connection does. */
function lossyWay(url: string) {
  const server = new URL(url);
  const through = new URL(url);
  interface Ends {
    lost: boolean;
    readonly server: Promise<Bun.Socket>;
  }
  const passing = new Set<Ends>();
  let held: Promise<unknown> = Promise.resolve();
  const way = Bun.listen<Ends>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      close: async ({ data }) => {
        (await data.server).end();
      },
      data: async ({ data }, bytes) => {
        const sent = Uint8Array.from(bytes);
        const to = await data.server;
        await held;
        if (!data.lost) {
          to.write(sent);
        }
      },
      open: (client) => {
        client.data = {
          lost: false,
          server: Bun.connect({
            hostname: server.hostname,
            port: Number(server.port),
            socket: {
              data: (_, bytes) => {
                if (!client.data.lost) {
                  client.write(bytes);
                }
              },
            },
          }),
        };
        passing.add(client.data);
      },
    },
  });
  through.hostname = "127.0.0.1";
  through.port = String(way.port);
  return {
    hold: (until: Promise<unknown>) => {
      held = until;
    },
    lose: () => {
      for (const ends of passing) {
        ends.lost = true;
      }
    },
    stop: () => way.stop(true),
    url: through.toString(),
  };
}

describe.if(postgresUrl !== undefined)("the Postgres pool", () => {
  /** An executor with a short limit over a pool whose four connections are open. */
  const opened = async (url: string) => {
    const connection = await connectTo({ backend: "postgres", url });
    if (connection.backend !== "postgres") {
      throw new Error("the Postgres run opens Postgres");
    }
    const run = postgresExecutor(connection.db, poolRunner(connection), 300);
    const slept = () => run.rows(sql`SELECT pg_sleep(0.1)`);
    await Promise.all([slept(), slept(), slept(), slept()]);
    return { connection, run };
  };

  test("connections lost with no reset: a transaction on one ends, and reads answer again", async () => {
    const way = lossyWay(postgresUrl ?? "");
    const { connection, run } = await opened(way.url);
    try {
      let lost: () => void = () => undefined;
      const loss = new Promise<void>((resolve) => {
        lost = resolve;
      });
      const held = run
        .transaction(async (tx) => {
          await tx.rows(sql`SELECT 1`);
          await loss;
          return await tx.rows(sql`SELECT 1`);
        })
        .then(
          () => "answered",
          () => "ended"
        );
      way.lose();
      lost();
      const deadline = Date.now() + 4000;
      let answer: unknown;
      while (answer === undefined && Date.now() < deadline) {
        // biome-ignore lint/performance/noAwaitInLoops: each read waits for the one before
        answer = await run
          .rows(sql`SELECT 1 AS one`)
          .catch(() => Bun.sleep(20));
      }
      expect(answer).toEqual([{ one: 1 }]);
      expect(await held).toBe("ended");
    } finally {
      await connection.client.close({ timeout: 0 });
      way.stop();
    }
  });

  test("a pooler that holds every statement past the limits: a write waiting there is stored", async () => {
    const way = lossyWay(postgresUrl ?? "");
    const { connection, run } = await opened(way.url);
    try {
      way.hold(Bun.sleep(3500));
      const missed = run.rows(sql`SELECT 1`).catch(() => "missed");
      const write = run.transaction((tx) =>
        tx.rows(sql`SELECT 1 AS one FROM pg_sleep(0.1)`)
      );
      expect(await missed).toBe("missed");
      expect(await write).toEqual([{ one: 1 }]);
    } finally {
      await connection.client.close({ timeout: 0 });
      way.stop();
    }
  });

  test("a read the server cancels at the limit: a transaction beside it goes on to its end", async () => {
    const { connection, run } = await opened(postgresUrl ?? "");
    try {
      const held = run.transaction((tx) =>
        tx.rows(sql`SELECT 1 AS one FROM pg_sleep(1.5)`)
      );
      await expect(run.rows(sql`SELECT pg_sleep(5)`)).rejects.toThrow(
        "did not answer"
      );
      expect(await held).toEqual([{ one: 1 }]);
    } finally {
      await closeConnection(connection);
    }
  });
});

/** Each export of a module by its name, sorted by name. */
const exportsOf = (module: object) =>
  Object.entries(module).toSorted(([a], [b]) => a.localeCompare(b));

describe("the table map", () => {
  test("each backend names every table its schema file exports, and only those", () => {
    for (const [mapped, schema] of [
      [tables.sqlite, sqliteSchema],
      [tables.postgres, postgresSchema],
    ] as const) {
      const declared = new Map(exportsOf(schema));
      expect(exportsOf(mapped).map(([name]) => name)).toEqual([
        ...declared.keys(),
      ]);
      for (const [name, table] of exportsOf(mapped)) {
        expect(table).toBe(declared.get(name));
      }
    }
  });

  test("a schema file exports tables and nothing else", () => {
    for (const [, value] of exportsOf(sqliteSchema)) {
      expect(is(value, SQLiteTable)).toBe(true);
    }
    for (const [, value] of exportsOf(postgresSchema)) {
      expect(is(value, PgTable)).toBe(true);
    }
  });

  test("a table goes by the same name in code and in the database on both backends", () => {
    const names = (map: object) =>
      exportsOf(map).map(([name, table]) => [
        name,
        is(table, SQLiteTable) || is(table, PgTable)
          ? getTableName(table)
          : undefined,
      ]);
    expect(names(tables.sqlite)).toEqual(names(tables.postgres));
  });
});

/**
 * Test support: one location per test file, a temp SQLite file by default and
 * the compose Postgres when `RAAQEB_TEST_DATABASE_URL` is set
 * (scripts/test-postgres.ts), so the same test files run on both backends.
 * The boot setting `DATABASE_URL` is never read here: a test run
 * drops every table in the database it targets, so two runs against one
 * database wipe each other's tables: give each its own. Not product code.
 */
import { SQL } from "bun";
import { type Connection, closeConnection } from "./connection.ts";
import { migrateDatabase } from "./migrate.ts";
import { openPostgres } from "./postgres.ts";
import { openSqlite, sqliteFileName } from "./sqlite.ts";
import type { DatabaseLocation } from "./storage.ts";

/**
 * The Postgres the run targets, or nothing in the SQLite run. A worker of `bun test --parallel`
 * resets a database of its own beside the run's, which `scripts/test-postgres.ts` makes for it.
 */
export function fixtureUrl(
  env: Readonly<Record<string, string | undefined>> = process.env
): string | undefined {
  const url = env.RAAQEB_TEST_DATABASE_URL;
  const worker = env.BUN_TEST_WORKER_ID;
  return url && worker ? besideUrl(url, `w${worker}`) : url;
}

/** Which backend this run targets. */
export function fixtureBackend(
  env: Readonly<Record<string, string | undefined>> = process.env
): "sqlite" | "postgres" {
  return fixtureUrl(env) ? "postgres" : "sqlite";
}

/**
 * A fresh temp SQLite file, or the Postgres database with nothing in it; `cleanup` when done.
 * `migrated`, for a file of many tests: on Postgres a database of the test's own with every
 * migration in it, which a test before it that ran out of time and goes on cannot reach.
 */
export async function scratchDatabase({
  migrated = false,
}: {
  readonly migrated?: boolean;
} = {}): Promise<{
  location: DatabaseLocation;
  cleanup: () => Promise<void>;
}> {
  const url = fixtureUrl();
  if (url && migrated) {
    return await copyOfMigrated(url);
  }
  if (url) {
    await resetPostgres(url);
    return {
      cleanup: () => Promise.resolve(),
      location: { backend: "postgres", url },
    };
  }
  const dir = (await Bun.$`mktemp -d`.text()).trim();
  return {
    cleanup: async () => {
      await Bun.$`rm -rf ${dir}`.quiet();
    },
    location: { backend: "sqlite", file: `${dir}/${sqliteFileName}` },
  };
}

/** A seeded generator, so random input is the same on every run and a failing seed replays. Each draw is hashed from its number, so none tells anything of the next. */
export function seededRandom(seed: number): () => number {
  let drawn = 0;
  return () => {
    drawn += 1;
    return Bun.hash.xxHash32(String(drawn), seed) / 2 ** 32;
  };
}

/** What the databases a run makes beside its test database begin with. The memory benchmark's own begin otherwise. */
export const copiesOf = (name: string) => `${name}_copy_`;

/** A database beside the one a URL names, among those the end of the run drops. */
export function besideUrl(url: string, suffix: string): string {
  const beside = new URL(url);
  beside.pathname = `/${copiesOf(beside.pathname.slice(1))}${suffix}`;
  return beside.toString();
}

/** Runs statements on the server a URL names, from its `postgres` database. */
async function onServerOf(
  url: string,
  statements: readonly string[]
): Promise<void> {
  const server = new URL(url);
  server.pathname = "/postgres";
  const admin = new SQL({ max: 1, url: server.toString() });
  try {
    for (const statement of statements) {
      // biome-ignore lint/performance/noAwaitInLoops: one after another by design
      await admin.unsafe(statement);
    }
  } finally {
    await admin.close();
  }
}

const nameOf = (url: string) => new URL(url).pathname.slice(1);

const dropping = (url: string) =>
  `DROP DATABASE IF EXISTS "${nameOf(url)}" WITH (FORCE)`;

export const dropDatabase = (url: string) => onServerOf(url, [dropping(url)]);

/** Makes the database a URL names anew: a copy of `template`, which the server's default leaves empty. */
export const makeDatabase = (url: string, template = "template1") =>
  onServerOf(url, [
    dropping(url),
    `CREATE DATABASE "${nameOf(url)}" TEMPLATE "${template}"`,
  ]);

/** The one database that holds every migration and no more, made once by this process. */
let migratedOnce: Promise<string> | undefined;
let copies = 0;

/** A copy of the migrated database, made in one statement where running the migrations is some two hundred. */
async function copyOfMigrated(url: string): Promise<{
  location: DatabaseLocation;
  cleanup: () => Promise<void>;
}> {
  migratedOnce ??= (async () => {
    const migrated = besideUrl(url, "migrated");
    await makeDatabase(migrated, "template0");
    const connection = await connectTo({ backend: "postgres", url: migrated });
    const result = await migrateDatabase(connection);
    await closeConnection(connection);
    if (!result.ok) {
      throw new Error(result.message);
    }
    return nameOf(migrated);
  })();
  copies += 1;
  const own = besideUrl(url, `${copies}`);
  await makeDatabase(own, await migratedOnce);
  return {
    cleanup: () => dropDatabase(own),
    location: { backend: "postgres", url: own },
  };
}

/** Drops everything in the public schema of the test database. */
async function resetPostgres(url: string): Promise<void> {
  // One connection: the driver opens ten, and every suite on the machine shares the server's hundred.
  const client = new SQL({ max: 1, url });
  try {
    await client.unsafe("DROP SCHEMA public CASCADE");
    await client.unsafe("CREATE SCHEMA public");
  } finally {
    await client.close();
  }
}

/**
 * Runs one SQL statement as text on a location, with `?` placeholders on both
 * backends, and answers its rows with 64-bit values as numbers. For tests
 * that reach into a table another module owns (a session row's expiry).
 */
export async function runSql(
  location: DatabaseLocation,
  text: string,
  params: readonly (string | number)[] = []
): Promise<Record<string, unknown>[]> {
  if (location.backend === "sqlite") {
    const connection = openSqlite(location.file);
    try {
      return connection.client
        .query<Record<string, unknown>, (string | number)[]>(text)
        .all(...params);
    } finally {
      connection.client.close();
    }
  }
  const client = new SQL({ bigint: true, max: 1, url: location.url });
  try {
    let index = 0;
    const numbered = text.replace(/\?/g, () => {
      index += 1;
      return `$${index}`;
    });
    const rows: Record<string, unknown>[] = await client.unsafe(numbered, [
      ...params,
    ]);
    return rows.map((row) =>
      Object.fromEntries(
        Object.entries(row).map(([key, value]) => [
          key,
          typeof value === "bigint" ? Number(value) : value,
        ])
      )
    );
  } finally {
    await client.close();
  }
}

/** Makes the database refuse every insert into the table and every update of it, or take them again. */
export async function refuseWrites(
  location: DatabaseLocation,
  table: string,
  refused: boolean
): Promise<void> {
  for (const write of ["INSERT", "UPDATE"]) {
    const name = `refuse_${table}_${write}`.toLowerCase();
    const drop =
      location.backend === "sqlite"
        ? `DROP TRIGGER IF EXISTS ${name}`
        : `DROP TRIGGER IF EXISTS ${name} ON ${table}`;
    // biome-ignore lint/performance/noAwaitInLoops: one statement after another
    await runSql(location, drop);
    if (!refused) {
      continue;
    }
    if (location.backend === "sqlite") {
      await runSql(
        location,
        `CREATE TRIGGER ${name} BEFORE ${write} ON ${table} BEGIN SELECT RAISE(ABORT, 'refused'); END`
      );
    } else {
      await runSql(
        location,
        "CREATE OR REPLACE FUNCTION refuse() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''refused''; END'"
      );
      await runSql(
        location,
        `CREATE TRIGGER ${name} BEFORE ${write} ON ${table} FOR EACH ROW EXECUTE FUNCTION refuse()`
      );
    }
  }
}

/** A raw connection to a scratch location, for tests that prepare tables by hand. */
export async function connectTo(
  location: DatabaseLocation
): Promise<Connection> {
  if (location.backend === "sqlite") {
    return openSqlite(location.file);
  }
  const opened = await openPostgres(location.url, { windowMs: 5000 });
  if (!opened.ok) {
    throw new Error(`cannot reach the test Postgres: ${opened.failure}`);
  }
  return opened.connection;
}

/** A repository in which another save lands right after the first read made through it, the gap a save that reads twice leaves open. */
export function landingAfterRead<Repository extends object>(
  repository: Repository,
  save: () => Promise<unknown>
): Repository {
  let landed = false;
  return new Proxy(repository, {
    get: (target, name) => {
      const method: unknown = Reflect.get(target, name);
      if (typeof method !== "function") {
        return method;
      }
      return async (...args: unknown[]) => {
        const answer: unknown = await method(...args);
        if (!landed) {
          landed = true;
          await save();
        }
        return answer;
      };
    },
  });
}

/** Stores a bare monitor for each of these ids that is not there, notifying the channel: what tells its state needs both. */
export async function watchedBy(
  location: DatabaseLocation,
  channelId: string,
  monitorIds: readonly string[]
): Promise<void> {
  for (const id of monitorIds) {
    // biome-ignore lint/performance/noAwaitInLoops: one monitor after another
    await runSql(
      location,
      "INSERT INTO monitors (id, name, check_type, config, interval_ms, timeout_ms, retries, paused, created_at, updated_at) VALUES (?, ?, 'heartbeat', '{}', 60000, 5000, 0, 0, 0, 0) ON CONFLICT DO NOTHING",
      [id, id]
    );
    await runSql(
      location,
      "INSERT INTO monitor_channels (monitor_id, channel_id) VALUES (?, ?)",
      [id, channelId]
    );
  }
}

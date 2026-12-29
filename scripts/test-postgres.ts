/**
 * `bun run test:postgres [files]`: the files, over workers with a database each, made for the run and
 * dropped after it. `RAAQEB_TEST_DATABASE_URL`, never the boot setting `DATABASE_URL`, names another
 * database: the fixture drops every table in it. A missing service fails the run.
 */

import { SQL } from "bun";
import { besideUrl, copiesOf, makeDatabase } from "@/server/storage/fixture.ts";

const composeServer = "postgres://raaqeb:raaqeb@localhost:5432";
const composeCommand = "docker compose up -d";
const checkoutRoot = `${import.meta.dir}/..`;
// Four workers hold some 25 connections at once, so several runs fit under one server's hundred.
const maxWorkers = 4;

/** The URL the run targets: RAAQEB_TEST_DATABASE_URL when set, else the checkout's own database on the compose service. */
export function postgresUrl(
  env: Readonly<Record<string, string | undefined>>,
  root = checkoutRoot
): string {
  return (
    env.RAAQEB_TEST_DATABASE_URL ??
    `${composeServer}/raaqeb_test_${Bun.hash.crc32(root).toString(16)}`
  );
}

/**
 * Takes the database a URL names for one run, through the server's `postgres`
 * database: locks it against a second run, creates it when absent, and
 * answers the drop that ends the run and frees the lock; nothing when another
 * run holds it. A killed run's lock ends with its connection.
 */
export async function takeDatabase(
  url: string
): Promise<(() => Promise<void>) | undefined> {
  const server = new URL(url);
  const name = server.pathname.slice(1);
  server.pathname = "/postgres";
  // One connection, so the session lock lives exactly as long as the run.
  const admin = new SQL({ max: 1, url: server.toString() });
  const [taken] =
    await admin`SELECT pg_try_advisory_lock(hashtext(${name})) AS locked`;
  if (!taken?.locked) {
    await admin.close();
    return;
  }
  // 42P04 is a database a killed run left; 23505 is a create that raced another.
  await admin.unsafe(`CREATE DATABASE "${name}"`).catch((error) => {
    if (error?.errno !== "42P04" && error?.errno !== "23505") {
      throw error;
    }
  });
  return async () => {
    try {
      await dropCopies(admin, name);
      await admin.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    } finally {
      await admin.close();
    }
  };
}

/** Ends a run on a database someone named: the copies its tests made go, and the database stays theirs. */
export async function leaveDatabase(url: string): Promise<void> {
  const server = new URL(url);
  const name = server.pathname.slice(1);
  server.pathname = "/postgres";
  const admin = new SQL({ max: 1, url: server.toString() });
  try {
    await dropCopies(admin, name);
  } finally {
    await admin.close();
  }
}

/** Drops what the run made beside the database: the workers' own, the migrated one, and those a test that ran out of time left. */
async function dropCopies(admin: SQL, name: string): Promise<void> {
  const copies: { datname: string }[] =
    await admin`SELECT datname FROM pg_database WHERE starts_with(datname, ${copiesOf(name)})`;
  for (const { datname } of copies) {
    // biome-ignore lint/performance/noAwaitInLoops: one connection
    await admin.unsafe(`DROP DATABASE IF EXISTS "${datname}" WITH (FORCE)`);
  }
}

/** The test command: the files named, or every test folder, spread over the workers. */
export function testCommand(
  files: readonly string[],
  workers: number
): string[] {
  return [
    "bun",
    "test",
    `--parallel=${workers}`,
    "--timings=scripts/test-timings.json",
    ...(files.length > 0 ? files : ["src", "scripts", "bench"]),
  ];
}

/** The port a URL names, or its scheme's own. */
export function portOf(url: string): number {
  const { port, protocol } = new URL(url);
  return port === "" ? (schemePorts[protocol] ?? 5432) : Number(port);
}

const schemePorts: Readonly<Record<string, number>> = {
  "http:": 80,
  "https:": 443,
  "mariadb:": 3306,
  "mysql:": 3306,
  "postgres:": 5432,
  "postgresql:": 5432,
  "redis:": 6379,
  "rediss:": 6379,
  "mongodb:": 27_017,
  "smtp:": 25,
};

/** Whether something accepts a TCP connection at the URL's host and port within the timeout. */
export function listening(url: string, timeoutMs = 2000): Promise<boolean> {
  const { hostname } = new URL(url);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    const settle = (answer: boolean) => {
      clearTimeout(timer);
      resolve(answer);
    };
    Bun.connect({
      hostname,
      port: portOf(url),
      socket: {
        connectError: () => settle(false),
        data: () => undefined,
        open: (socket) => {
          settle(true);
          socket.end();
        },
      },
    }).catch(() => settle(false));
  });
}

/** Where the Mailpit run sends and reads: `RAAQEB_TEST_MAILPIT_SMTP` and `RAAQEB_TEST_MAILPIT_API` when set, else the compose service. */
export function mailpitAddresses(
  env: Readonly<Record<string, string | undefined>>
): { readonly api: string; readonly smtp: string } {
  return {
    api: env.RAAQEB_TEST_MAILPIT_API ?? "http://127.0.0.1:8025",
    smtp: env.RAAQEB_TEST_MAILPIT_SMTP ?? "smtp://127.0.0.1:1025",
  };
}

/** The failure printed when Mailpit does not listen. */
export function mailpitMissingMessage(): string {
  return `raaqeb: Mailpit does not listen where the Postgres test run sends email (RAAQEB_TEST_MAILPIT_SMTP and RAAQEB_TEST_MAILPIT_API, or the compose service when unset). Start it with: ${composeCommand}`;
}

/** Where the database monitors' checks reach a MySQL, a Redis and two MongoDB servers: `RAAQEB_TEST_MYSQL_URL`, `RAAQEB_TEST_REDIS_URL`, `RAAQEB_TEST_MONGODB_URL` and `RAAQEB_TEST_MONGODB_TLS_URL` when set, else the compose services. The Postgres they reach is the run's own. */
export function databaseServers(
  env: Readonly<Record<string, string | undefined>>
): {
  readonly mongodb: string;
  readonly mongodbTls: string;
  readonly mysql: string;
  readonly redis: string;
} {
  return {
    mongodb:
      env.RAAQEB_TEST_MONGODB_URL ??
      "mongodb://raaqeb:raaqeb@127.0.0.1:27017/admin",
    // The second MongoDB takes TLS alone and no sign-in.
    mongodbTls: env.RAAQEB_TEST_MONGODB_TLS_URL ?? "mongodb://127.0.0.1:27018",
    // MySQL 8 signs a password in over TLS or not at all.
    mysql:
      env.RAAQEB_TEST_MYSQL_URL ??
      "mysql://raaqeb:raaqeb@127.0.0.1:3306/raaqeb?sslmode=require",
    redis: env.RAAQEB_TEST_REDIS_URL ?? "redis://:raaqeb@127.0.0.1:6379",
  };
}

/** The failure printed when a database monitor's server does not listen; names the variable, never the URL. */
export function databaseServerMissingMessage(variable: string): string {
  return `raaqeb: nothing listens where the database monitors' checks reach (${variable}, or the compose service when unset). Start it with: ${composeCommand}`;
}

/** What the run cannot start without, as the lines to print: nothing when every service listens. */
export function missingServices(
  url: string,
  up: {
    readonly api: boolean;
    readonly mongodb: boolean;
    readonly mongodbTls: boolean;
    readonly mysql: boolean;
    readonly postgres: boolean;
    readonly redis: boolean;
    readonly smtp: boolean;
  }
): string[] {
  return [
    ...(up.postgres ? [] : [missingMessage(url)]),
    ...(up.smtp && up.api ? [] : [mailpitMissingMessage()]),
    ...(up.mysql
      ? []
      : [databaseServerMissingMessage("RAAQEB_TEST_MYSQL_URL")]),
    ...(up.redis
      ? []
      : [databaseServerMissingMessage("RAAQEB_TEST_REDIS_URL")]),
    ...(up.mongodb
      ? []
      : [databaseServerMissingMessage("RAAQEB_TEST_MONGODB_URL")]),
    ...(up.mongodbTls
      ? []
      : [databaseServerMissingMessage("RAAQEB_TEST_MONGODB_TLS_URL")]),
  ];
}

/**
 * The failure printed when nothing listens. Names the variable and the compose
 * command; never the URL, which may carry a password.
 */
export function missingMessage(url: string): string {
  return `raaqeb: nothing listens where the Postgres test run points (RAAQEB_TEST_DATABASE_URL, ${url.length} characters, or the compose service when unset). Start it with: ${composeCommand}`;
}

if (import.meta.main) {
  const url = postgresUrl(process.env);
  const mailpit = mailpitAddresses(process.env);
  const databases = databaseServers(process.env);
  const [postgres, smtp, api, mysql, redis, mongodb, mongodbTls] =
    await Promise.all([
      listening(url),
      listening(mailpit.smtp),
      listening(mailpit.api),
      listening(databases.mysql),
      listening(databases.redis),
      listening(databases.mongodb),
      listening(databases.mongodbTls),
    ]);
  const missing = missingServices(url, {
    api,
    mongodb,
    mongodbTls,
    mysql,
    postgres,
    redis,
    smtp,
  });
  if (missing.length > 0) {
    process.stderr.write(`${missing.join("\n")}\n`);
    process.exit(1);
  }
  const name = new URL(url).pathname.slice(1);
  const own = process.env.RAAQEB_TEST_DATABASE_URL === undefined;
  const drop = own ? await takeDatabase(url) : () => leaveDatabase(url);
  if (!drop) {
    process.stderr.write(
      `raaqeb: another test:postgres run in this checkout holds ${name}; wait for it to end, or give this run its own database with RAAQEB_TEST_DATABASE_URL\n`
    );
    process.exit(1);
  }
  process.stderr.write(
    own
      ? `raaqeb: Postgres tests on ${name}, this checkout's own database, dropped when the run ends\n`
      : `raaqeb: Postgres tests on database ${name}\n`
  );
  const workers = Math.min(maxWorkers, navigator.hardwareConcurrency);
  await Promise.all(
    Array.from({ length: workers }, (_, index) =>
      makeDatabase(besideUrl(url, `w${index + 1}`))
    )
  );
  const run = Bun.spawn(testCommand(process.argv.slice(2), workers), {
    cwd: `${import.meta.dir}/..`,
    env: {
      ...process.env,
      RAAQEB_TEST_DATABASE_URL: url,
      RAAQEB_TEST_MAILPIT_API: mailpit.api,
      RAAQEB_TEST_MAILPIT_SMTP: mailpit.smtp,
      RAAQEB_TEST_MYSQL_URL: databases.mysql,
      RAAQEB_TEST_REDIS_URL: databases.redis,
      RAAQEB_TEST_MONGODB_URL: databases.mongodb,
      RAAQEB_TEST_MONGODB_TLS_URL: databases.mongodbTls,
    },
    stdio: ["inherit", "inherit", "inherit"],
  });
  // A run told to stop still takes its copies with it.
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => run.kill(signal));
  }
  const code = await run.exited;
  await drop();
  process.exit(code);
}

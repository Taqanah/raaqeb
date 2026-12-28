/**
 * The Postgres backend: reached by URL, connected through
 * Bun's driver inside a bounded window, with the options a transaction pooler
 * needs applied.
 */
import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql/postgres";
import type { PostgresConnection } from "./connection.ts";
import { withinLimit } from "./deadline.ts";

/** Why a connection did not happen. A code, never the driver's text. */
export type ConnectFailure =
  | "refused"
  /** The host name has no address; the driver reports it as a refusal too, so the opener tells them apart. */
  | "unresolved"
  | "timeout"
  | "authentication"
  | "tls"
  | "database"
  /** The text is not a postgres:// or postgresql:// URL; decided before any connection is tried. */
  | "malformed"
  | "unknown";

export type PostgresOpenResult =
  | { ok: true; connection: PostgresConnection }
  | { ok: false; failure: ConnectFailure };

export interface PostgresOpenOptions {
  /** The retry window in milliseconds; the default is about 30 seconds. */
  windowMs?: number;
}

/** The window's default: 30 seconds. */
export const defaultConnectWindowMs = 30_000;

/** One attempt's bound, in the driver's seconds; three fit inside the window. */
const connectionTimeoutSeconds = 10;
const retryPauseMs = 1000;
/** Supavisor's transaction port, and PgBouncer's own (PlanetScale's). */
const poolerPorts = new Set(["6543", "6432"]);

/** Failures worth another attempt inside the window: the server may still be starting. */
const transient: ReadonlySet<ConnectFailure> = new Set([
  "refused",
  "unresolved",
  "timeout",
]);

const failureByCode: Readonly<Record<string, ConnectFailure>> = {
  "28000": "authentication",
  "28P01": "authentication",
  "3D000": "database",
  ECONNREFUSED: "refused",
  ERR_POSTGRES_AUTHENTICATION_FAILED_PBKDF2: "authentication",
  ERR_POSTGRES_CONNECTION_CLOSED: "refused",
  ERR_POSTGRES_CONNECTION_FAILED: "refused",
  ERR_POSTGRES_CONNECTION_REFUSED: "refused",
  ERR_POSTGRES_CONNECTION_TIMEOUT: "timeout",
  ERR_POSTGRES_INVALID_SERVER_KEY: "authentication",
  ERR_POSTGRES_INVALID_SERVER_SIGNATURE: "authentication",
  ERR_POSTGRES_SASL_SIGNATURE_INVALID_BASE64: "authentication",
  ERR_POSTGRES_SASL_SIGNATURE_MISMATCH: "authentication",
  ERR_POSTGRES_TLS_NOT_AVAILABLE: "tls",
  ERR_POSTGRES_TLS_UPGRADE_FAILED: "tls",
  ERR_POSTGRES_UNKNOWN_AUTHENTICATION_METHOD: "authentication",
  ERR_POSTGRES_UNSUPPORTED_AUTHENTICATION_METHOD: "authentication",
};

/** OpenSSL's verification codes and Bun's own for a certificate the client does not trust, such as `ERR_TLS_CERT_ALTNAME_INVALID`. */
const certificateCode = /CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)/;

/**
 * The driver options for a URL: named prepared statements off when the URL
 * points at a transaction pooler, idle and lifetime timers off so a connection
 * stays open once made, one pool per process, and 64-bit columns as BigInt.
 */
export function postgresOptions(url: string): {
  bigint: boolean;
  connectionTimeout: number;
  idleTimeout: number;
  max: number;
  maxLifetime: number;
  prepare: boolean;
} {
  return {
    // Drizzle sets this on the client after it exists, which Bun reads only at construction since 1.4.4; without it an int8 column answers text.
    bigint: true,
    connectionTimeout: connectionTimeoutSeconds,
    // Both timers stay off: before Bun 1.4.4 one rejected healthy in-flight queries, and since 1.4.4 it would only cost a reconnect.
    idleTimeout: 0,
    // The scheduler, a request and the nightly job; the floor is 240 MB.
    max: 4,
    maxLifetime: 0,
    prepare: !isTransactionPooler(url),
  };
}

/**
 * Whether the URL is a transaction pooler: port 6543 (Supavisor) or 6432
 * (PgBouncer, PlanetScale's), a host with `-pooler` (Neon), or
 * `pgbouncer=true` in the query (Supabase's own URLs).
 */
export function isTransactionPooler(url: string): boolean {
  const parsed = parseUrl(url);
  if (!parsed) {
    return false;
  }
  return (
    poolerPorts.has(parsed.port) ||
    parsed.hostname.includes("-pooler") ||
    parsed.searchParams.get("pgbouncer") === "true"
  );
}

/**
 * The URL the driver is given: the operator's, without `pgbouncer`, which is
 * Raaqeb's own marker of a pooler. The driver sends every query parameter it
 * does not know to the server as a setting, and the server refuses the
 * connection over an unknown one.
 */
export function driverUrl(url: string): string {
  const parsed = parseUrl(url);
  if (!parsed?.searchParams.has("pgbouncer")) {
    return url;
  }
  parsed.searchParams.delete("pgbouncer");
  return parsed.toString();
}

/**
 * Connects and proves it with one round trip, retrying a refused or dropped
 * connection until the window closes. Each attempt is bounded by the driver's
 * `connectionTimeout`, so a hang never outlives the window by much.
 */
export async function openPostgres(
  url: string,
  options: PostgresOpenOptions = {}
): Promise<PostgresOpenResult> {
  if (!parseUrl(url)) {
    return { failure: "malformed", ok: false };
  }
  const deadline = Date.now() + (options.windowMs ?? defaultConnectWindowMs);
  let failure: ConnectFailure = "unknown";
  do {
    // biome-ignore lint/performance/noAwaitInLoops: attempts are one after another by design
    const attempt = await connectOnce(url);
    if (attempt.ok) {
      return attempt;
    }
    ({ failure } = attempt);
    if (!transient.has(failure)) {
      break;
    }
    // The last pause ends at the deadline, so the window is not overshot.
    await Bun.sleep(Math.min(retryPauseMs, deadline - Date.now()));
  } while (Date.now() < deadline);
  return { failure, ok: false };
}

/** The failure code for a driver error; the text is never relayed. */
export function classifyConnectError(error: unknown): ConnectFailure {
  if (typeof error !== "object" || error === null) {
    return "unknown";
  }
  const { code, errno } = error as { code?: unknown; errno?: unknown };
  for (const key of [code, errno]) {
    if (typeof key === "string" && key in failureByCode) {
      return failureByCode[key] ?? "unknown";
    }
  }
  return typeof code === "string" && certificateCode.test(code)
    ? "tls"
    : "unknown";
}

async function connectOnce(url: string): Promise<PostgresOpenResult> {
  // The URL is passed whole, so its sslmode and sslrootcert reach the driver.
  const { client, unended } = replaceable(
    () => new SQL({ url: driverUrl(url), ...postgresOptions(url) })
  );
  try {
    await client.unsafe("SELECT 1");
  } catch (error) {
    await client.close().catch(() => undefined);
    const failure = classifyConnectError(error);
    return {
      failure:
        failure === "refused" && !(await hostResolves(url))
          ? "unresolved"
          : failure,
      ok: false,
    };
  }
  return {
    connection: {
      backend: "postgres",
      client,
      db: drizzle({ client }),
      unended,
    },
    ok: true,
  };
}

/** One client for everything that holds it (the executor, Drizzle, Better Auth's adapter), over a pool that can be replaced: Bun has no way to drop one connection of a pool. What runs on the old pool then, a transaction included, fails. */
function replaceable(
  open: () => SQL
): Pick<PostgresConnection, "client" | "unended"> {
  let pool = open();
  const waiting = new Set<PromiseLike<unknown>>();
  let asking = false;
  // A statement ends for good on no lost connection, and Bun keeps one until the system gives it up. A frozen database or a full pooler ends none for a while, but answers no new connection either: the pool is lost only when a new one is answered and an older statement still waits.
  const ask = async (limitMs: number): Promise<void> => {
    await Bun.sleep(retryPauseMs);
    while (waiting.size > 0) {
      const next = open();
      // biome-ignore lint/performance/noAwaitInLoops: one new connection at a time, until the statements end
      const answered = await withinLimit(next.unsafe("SELECT 1"), limitMs).then(
        () => true,
        () => false
      );
      const before = [...waiting];
      await Bun.sleep(answered ? limitMs : retryPauseMs);
      const lost =
        answered && before.some((statement) => waiting.has(statement));
      const unused = lost ? pool : next;
      if (lost) {
        pool = next;
        waiting.clear();
      }
      unused.close({ timeout: 0 }).catch(() => undefined);
    }
    asking = false;
  };
  return {
    client: new Proxy(pool, {
      apply: (_, self, args) => Reflect.apply(pool, self, args),
      get: (_, key) => {
        const value: unknown = Reflect.get(pool, key);
        return typeof value === "function" ? value.bind(pool) : value;
      },
    }),
    unended: (statement, limitMs) => {
      waiting.add(statement);
      const ended = () => {
        waiting.delete(statement);
      };
      statement.then(ended, ended);
      if (!asking) {
        asking = true;
        ask(limitMs).catch(() => undefined);
      }
    },
  };
}

/** Whether the URL's host has an address; the driver words a name with none as a refusal, which sends the operator to the wrong place. An IP literal always has one. */
async function hostResolves(url: string): Promise<boolean> {
  const host = parseUrl(url)?.hostname.replace(/^\[|\]$/g, "");
  if (!host) {
    return true;
  }
  return await Bun.dns.lookup(host).then(
    () => true,
    () => false
  );
}

function parseUrl(url: string): URL | undefined {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "postgres:" || parsed.protocol === "postgresql:"
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

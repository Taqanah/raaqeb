/**
 * The one count of attempts Raaqeb keeps itself, in memory: a restart clears it. A client is its
 * network (`clientNetwork`): one IPv4 address, since a /24 would let one host lock out its
 * neighbours behind another NAT, or an IPv6 /64, as Better Auth counts. Any other text is itself.
 */
import { clientNetwork } from "@/server/boot/proxies.ts";

export interface AttemptLimiter {
  /** Gives back the try taken at `at`: the right password's, which costs the client nothing. */
  readonly refund: (client: string | undefined, at: number) => void;
  /** How long the client waits, in milliseconds, until its oldest try leaves the period; nothing while it has room. */
  readonly retryAfter: (client: string | undefined, now: number) => number;
  /** Takes one attempt for the client at `now`; false once it has had its share. */
  readonly take: (client: string | undefined, now: number) => boolean;
}

/** The most clients a table holds: past it the client that tried longest ago is forgotten, so a flood of new clients locks no one out and grows nothing. */
const attemptClientsMax = 10_000;

/** `limit` attempts per client in `periodMs`. */
export function createAttemptLimiter(
  limit: number,
  periodMs: number,
  capacity: number = attemptClientsMax
): AttemptLimiter {
  /** Each client's tries inside the period, oldest first; the Map's first key is the client that tried longest ago. */
  const taken = new Map<string, number[]>();
  // A request with no known client shares one share.
  const keyOf = (client: string | undefined) =>
    client === undefined ? "" : clientNetwork(client);
  const recentOf = (key: string, now: number) =>
    (taken.get(key) ?? []).filter((at) => now - at < periodMs);
  return {
    refund: (client, at) => {
      const key = keyOf(client);
      const times = taken.get(key) ?? [];
      const index = times.lastIndexOf(at);
      if (index >= 0) {
        taken.set(key, times.toSpliced(index, 1));
      }
    },
    retryAfter: (client, now) => {
      const recent = recentOf(keyOf(client), now);
      const [oldest] = recent;
      return recent.length < limit || oldest === undefined
        ? 0
        : oldest + periodMs - now;
    },
    take: (client, now) => {
      const key = keyOf(client);
      const recent = recentOf(key, now);
      // Moved to the end, the client is now the one that tried last.
      taken.delete(key);
      if (recent.length >= limit) {
        taken.set(key, recent);
        return false;
      }
      taken.set(key, [...recent, now]);
      for (const oldest of taken.keys()) {
        if (taken.size <= capacity) {
          break;
        }
        taken.delete(oldest);
      }
      return true;
    },
  };
}

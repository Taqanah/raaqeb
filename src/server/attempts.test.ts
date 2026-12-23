import { describe, expect, test } from "bun:test";
import { createAttemptLimiter } from "./attempts.ts";

describe("attempts counted per client", () => {
  test("each client network has its share in a period, and the next period another", () => {
    const limiter = createAttemptLimiter(2, 1000, 100);
    expect(limiter.take("192.0.2.1", 0)).toBe(true);
    expect(limiter.take("192.0.2.1", 1)).toBe(true);
    expect(limiter.take("192.0.2.1", 2)).toBe(false);
    expect(limiter.take("192.0.2.2", 2)).toBe(true);
    expect(limiter.take("192.0.2.1", 1001)).toBe(true);
  });

  test("a client's share: an IPv6 /64, an IPv4 address in either spelling, the unknown as one, an account id", () => {
    const limiter = createAttemptLimiter(1, 1000, 100);
    expect(limiter.take("2001:db8::1", 0)).toBe(true);
    expect(limiter.take("2001:db8::ffff:1", 0)).toBe(false);
    expect(limiter.take("2001:db8:0:1::1", 0)).toBe(true);
    expect(limiter.take("192.0.2.1", 0)).toBe(true);
    expect(limiter.take("::ffff:192.0.2.1", 0)).toBe(false);
    expect(limiter.take("192.0.2.2", 0)).toBe(true);
    expect(limiter.take(undefined, 0)).toBe(true);
    expect(limiter.take(undefined, 0)).toBe(false);
    expect(limiter.take("019a0000-0000-7000-8000-000000000001", 0)).toBe(true);
    expect(limiter.take("019a0000-0000-7000-8000-000000000001", 0)).toBe(false);
    expect(limiter.take("019a0000-0000-7000-8000-000000000002", 0)).toBe(true);
  });

  test("a full table forgets the client that tried longest ago, so a flood of new clients never locks out a new visitor", () => {
    const limiter = createAttemptLimiter(1, 1000, 3);
    for (const client of ["192.0.2.1", "192.0.2.2", "192.0.2.3"]) {
      expect(limiter.take(client, 0)).toBe(true);
    }
    expect(limiter.take("192.0.2.4", 10)).toBe(true);
    // The one forgotten was the oldest; the others still hold their tries.
    expect(limiter.take("192.0.2.1", 10)).toBe(true);
    expect(limiter.take("192.0.2.3", 10)).toBe(false);
  });

  test("the client forgotten is the one that tried longest ago, not the one first seen", () => {
    const limiter = createAttemptLimiter(2, 1000, 3);
    expect(limiter.take("192.0.2.1", 0)).toBe(true);
    expect(limiter.take("192.0.2.2", 1)).toBe(true);
    expect(limiter.take("192.0.2.3", 2)).toBe(true);
    // The first client tries again, so the second is now the one that tried longest ago.
    expect(limiter.take("192.0.2.1", 3)).toBe(true);
    expect(limiter.take("192.0.2.4", 4)).toBe(true);
    expect(limiter.take("192.0.2.1", 5)).toBe(false);
  });

  test("a refunded try, the right password's, leaves the client its share", () => {
    const limiter = createAttemptLimiter(2, 1000, 100);
    expect(limiter.take("192.0.2.1", 0)).toBe(true);
    limiter.refund("192.0.2.1", 0);
    expect(limiter.take("192.0.2.1", 1)).toBe(true);
    expect(limiter.take("192.0.2.1", 2)).toBe(true);
    expect(limiter.take("192.0.2.1", 3)).toBe(false);
  });

  test("a client past its share waits until its oldest try leaves the period, and one with room waits for nothing", () => {
    const limiter = createAttemptLimiter(2, 1000, 100);
    expect(limiter.retryAfter("192.0.2.1", 0)).toBe(0);
    limiter.take("192.0.2.1", 100);
    limiter.take("192.0.2.1", 400);
    expect(limiter.retryAfter("192.0.2.1", 500)).toBe(600);
    expect(limiter.retryAfter("192.0.2.1", 1100)).toBe(0);
  });

  test("the wait it names is exact: one millisecond short is still refused, and the moment it ends takes the try", () => {
    const limiter = createAttemptLimiter(1, 1000, 100);
    limiter.take("192.0.2.1", 0);
    expect(limiter.retryAfter("192.0.2.1", 400)).toBe(600);
    expect(limiter.take("192.0.2.1", 999)).toBe(false);
    expect(limiter.take("192.0.2.1", 1000)).toBe(true);
  });
});

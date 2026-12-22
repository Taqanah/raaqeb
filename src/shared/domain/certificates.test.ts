import { describe, expect, test } from "bun:test";
import {
  certificateExpiresWithin,
  certificateWarningDue,
  certificateWarningsDue,
  daysLeft,
} from "./certificates.ts";

const day = 86_400_000;
const hour = 3_600_000;
const now = 1_700_000_000_000;

/** A certificate valid for a year, long enough that only the days asked for count. */
const yearLong = (validTo: number) => ({
  validFrom: validTo - 365 * day,
  validTo,
});

describe("the TLS expiry threshold", () => {
  test("a certificate expiring at the threshold or inside it is expiring", () => {
    expect(certificateExpiresWithin(yearLong(now + 14 * day), 14, now)).toBe(
      true
    );
    expect(certificateExpiresWithin(yearLong(now + 3 * day), 14, now)).toBe(
      true
    );
  });

  test("a certificate expiring one millisecond past the threshold is not", () => {
    expect(
      certificateExpiresWithin(yearLong(now + 14 * day + 1), 14, now)
    ).toBe(false);
  });

  test("an expired certificate is expiring at every threshold", () => {
    expect(certificateExpiresWithin(yearLong(now - day), 1, now)).toBe(true);
  });
});

describe("the certificate warning due", () => {
  test("a certificate with more than its threshold left is owed no warning", () => {
    expect(
      certificateWarningDue(yearLong(now + 14 * day + 1), 14, now)
    ).toBeUndefined();
  });

  test("a certificate that crosses the threshold is owed the threshold's warning", () => {
    expect(certificateWarningDue(yearLong(now + 14 * day), 14, now)).toBe(
      "threshold"
    );
    expect(certificateWarningDue(yearLong(now + 2 * day), 14, now)).toBe(
      "threshold"
    );
  });

  test("a certificate with a day or less left, or already expired, is owed the last day's warning", () => {
    expect(certificateWarningDue(yearLong(now + day), 14, now)).toBe(
      "last_day"
    );
    expect(
      certificateWarningDue(
        { ...yearLong(now + day), warned: "threshold" },
        14,
        now
      )
    ).toBe("last_day");
    expect(certificateWarningDue(yearLong(now - day), 14, now)).toBe(
      "last_day"
    );
  });

  test("each warning is owed once: a certificate that had it is owed nothing until the next", () => {
    expect(
      certificateWarningDue(
        { ...yearLong(now + 3 * day), warned: "threshold" },
        14,
        now
      )
    ).toBeUndefined();
    expect(
      certificateWarningDue(
        { ...yearLong(now + day / 2), warned: "last_day" },
        14,
        now
      )
    ).toBeUndefined();
  });

  test("a certificate that had the last day's warning is owed no threshold warning after it, even when the threshold grows", () => {
    expect(
      certificateWarningDue(
        { ...yearLong(now + 20 * day), warned: "last_day" },
        30,
        now
      )
    ).toBeUndefined();
  });

  test("a threshold of one day gives the last day's warning alone", () => {
    expect(certificateWarningDue(yearLong(now + day), 1, now)).toBe("last_day");
    expect(
      certificateWarningDue(yearLong(now + day + 1), 1, now)
    ).toBeUndefined();
  });
});

describe("a certificate's warning over its life, asked for 14 days before expiry", () => {
  /** The warning due at an age, for a certificate of this life that had none yet. */
  const dueAt = (life: number, age: number) =>
    certificateWarningDue(
      { validFrom: now - age, validTo: now - age + life },
      14,
      now
    );

  const lives: readonly [string, number, number][] = [
    ["90 days warns 14 days before", 90 * day, 14 * day],
    ["45 days warns 11 days and 6 hours before", 45 * day, 11.25 * day],
    ["160 hours warns 40 hours before", 160 * hour, 40 * hour],
  ];
  for (const [name, life, before] of lives) {
    test(`one of ${name}: never at birth nor at two thirds of its life, when it is renewed`, () => {
      expect(dueAt(life, 0)).toBeUndefined();
      expect(dueAt(life, (life * 2) / 3)).toBeUndefined();
      expect(dueAt(life, life - before - 1)).toBeUndefined();
      expect(dueAt(life, life - before)).toBe("threshold");
      expect(dueAt(life, life - day)).toBe("last_day");
    });
  }

  test("one of 24 hours is on its last day from birth, and warns in its last 6 hours alone", () => {
    expect(dueAt(day, 0)).toBeUndefined();
    expect(dueAt(day, 18 * hour - 1)).toBeUndefined();
    expect(dueAt(day, 18 * hour)).toBe("last_day");
  });
});

describe("every warning due", () => {
  const own = {
    fingerprint: "AA",
    issuer: "CN=R3",
    lastSeenAt: now,
    monitorId: "m1",
    names: [],
    subject: "CN=example.test",
    validFrom: now - 76 * day,
    validTo: now + 14 * day,
  };
  const r3 = {
    subject: "CN=R3",
    validFrom: now - 1000 * day,
    validTo: now + 10 * day,
  };

  test("an intermediate within the monitor's days: warns by name, and silences no other warning", () => {
    const both = { ...own, intermediate: r3 };
    expect(certificateWarningsDue(both, 14, now)).toEqual([
      { validTo: own.validTo, warning: "threshold" },
      { intermediate: r3, validTo: r3.validTo, warning: "threshold" },
    ]);
    const told = { ...r3, validTo: now - day, warned: "last_day" } as const;
    expect(
      certificateWarningsDue({ ...own, intermediate: told }, 14, now)
    ).toEqual([{ validTo: own.validTo, warning: "threshold" }]);
  });

  test("one long before its days, and a server that sends none, warn of nothing", () => {
    const fine = { ...own, validTo: now + 60 * day };
    expect(certificateWarningsDue(fine, 14, now)).toEqual([]);
    const later = { ...r3, validTo: now + 14 * day + 1 };
    expect(
      certificateWarningsDue({ ...fine, intermediate: later }, 14, now)
    ).toEqual([]);
  });
});

describe("the whole days a certificate has left", () => {
  test("are rounded down, and negative once it has expired", () => {
    expect(daysLeft(now + 14 * day, now)).toBe(14);
    expect(daysLeft(now + 14 * day - 1, now)).toBe(13);
    expect(daysLeft(now + day / 2, now)).toBe(0);
    expect(daysLeft(now - day / 2, now)).toBe(-1);
  });
});

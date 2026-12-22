import { describe, expect, test } from "bun:test";
import {
  reasonMessageId,
  reasonName,
  reasonNames,
  reasonParamsSchema,
  reasons,
} from "./reason.ts";

describe("the reason dictionary", () => {
  test("every reason has a code, numbered once and never renumbered", () => {
    expect(reasons).toEqual({
      ok: 0,
      timeout: 1,
      dns_failed: 2,
      connection_refused: 3,
      connection_failed: 4,
      certificate_expired: 5,
      certificate_invalid: 6,
      unexpected_status: 7,
      assertion_failed: 8,
      slow: 9,
      too_many_redirects: 10,
      heartbeat_late: 11,
      unknown: 12,
      dns_mismatch: 13,
      auth_failed: 14,
      query_failed: 15,
      container_not_found: 16,
      container_not_running: 17,
      container_restarting: 18,
      container_paused: 19,
      container_dead: 20,
      container_unhealthy: 21,
      tls_required: 22,
      smtp_no_greeting: 23,
      smtp_stalled: 24,
      heartbeat_failed: 25,
      client_certificate_expired: 26,
      client_certificate_refused: 27,
      oauth2_token_failed: 28,
      tls_proxy_unsupported: 29,
      proxy_failed: 30,
      alert_open: 31,
      heartbeat_overran: 32,
      value_too_long: 33,
      pattern_unsupported: 34,
      not_a_number: 35,
    });
  });

  test("codes are unique and fit one byte of a sealed day", () => {
    const codes = reasonNames.map((name) => reasons[name]);
    expect(new Set(codes).size).toBe(codes.length);
    expect(codes.every((code) => code >= 0 && code < 256)).toBe(true);
  });

  test("a stored code names its reason and an unknown code names nothing", () => {
    expect(reasonName(0)).toBe("ok");
    expect(reasonName(9)).toBe("slow");
    expect(reasonName(200)).toBeUndefined();
  });

  test("every reason renders through a catalog message in both locales", async () => {
    const root = `${import.meta.dir}/../../..`;
    const catalogs = await Promise.all(
      ["ar", "en"].map(async (locale) => ({
        locale,
        text: await Bun.file(`${root}/locales/${locale}/messages.po`).text(),
      }))
    );
    for (const { locale, text } of catalogs) {
      for (const name of reasonNames) {
        expect(
          text.includes(`msgid "${reasonMessageId(name)}"`),
          `${locale} lacks ${reasonMessageId(name)}`
        ).toBe(true);
      }
    }
  });

  test("TLS required tells a MongoDB monitor to add ?tls=true and any other to add ?sslmode=require, under one reason code", async () => {
    expect(reasonMessageId("tls_required", "mongodb")).toBe(
      "reason_tls_required_mongodb"
    );
    expect(reasonMessageId("tls_required", "mysql")).toBe(
      "reason_tls_required"
    );
    expect(reasonMessageId("timeout", "mongodb")).toBe("reason_timeout");
    const root = `${import.meta.dir}/../../..`;
    for (const locale of ["ar", "en"]) {
      // biome-ignore lint/performance/noAwaitInLoops: two catalogs
      const text = await Bun.file(
        `${root}/locales/${locale}/messages.po`
      ).text();
      const message = (id: string) =>
        text.split(`msgid "${id}"\nmsgstr "`)[1]?.split('"\n')[0] ?? "";
      expect(message("reason_tls_required_mongodb")).toContain("?tls=true");
      expect(message("reason_tls_required_mongodb")).not.toContain("sslmode");
      expect(message("reason_tls_required")).toContain("?sslmode=require");
      expect(message("reason_tls_required")).not.toContain("tls=true");
    }
  });

  test("the parameters of a reason parse from the failure detail's JSON", () => {
    expect(
      reasonParamsSchema.parse({
        expected: ["2xx"],
        observed: 503,
        reason: "unexpected_status",
      })
    ).toEqual({
      expected: ["2xx"],
      observed: 503,
      reason: "unexpected_status",
    });
    expect(
      reasonParamsSchema.safeParse({ reason: "slow", limitMs: 500 }).success
    ).toBe(false);
    expect(
      reasonParamsSchema.parse({
        expected: "192.0.2.1",
        observed: "192.0.2.2, 192.0.2.3",
        reason: "dns_mismatch",
      })
    ).toEqual({
      expected: "192.0.2.1",
      observed: "192.0.2.2, 192.0.2.3",
      reason: "dns_mismatch",
    });
    expect(
      reasonParamsSchema.safeParse({ reason: "later_reason" }).success
    ).toBe(false);
  });
});

describe("the client certificate reasons", () => {
  test("an expired or not yet valid certificate carries which, and a refused one the driver's code", () => {
    for (const code of ["expired", "not_yet_valid"]) {
      expect(
        reasonParamsSchema.safeParse({
          code,
          reason: "client_certificate_expired",
        }).success
      ).toBe(true);
    }
    expect(
      reasonParamsSchema.safeParse({
        code: "revoked",
        reason: "client_certificate_expired",
      }).success
    ).toBe(false);
    expect(
      reasonParamsSchema.safeParse({
        code: "ECONNRESET",
        reason: "client_certificate_refused",
      }).success
    ).toBe(true);
    expect(reasonName(26)).toBe("client_certificate_expired");
    expect(reasonName(27)).toBe("client_certificate_refused");
  });
});

describe("the heartbeat_failed reason", () => {
  test("carries the exit code the job gave, or none", () => {
    expect(
      reasonParamsSchema.safeParse({ exitCode: 2, reason: "heartbeat_failed" })
        .success
    ).toBe(true);
    expect(
      reasonParamsSchema.safeParse({ reason: "heartbeat_failed" }).success
    ).toBe(true);
    expect(
      reasonParamsSchema.safeParse({
        exitCode: 256,
        reason: "heartbeat_failed",
      }).success
    ).toBe(false);
    expect(reasonName(25)).toBe("heartbeat_failed");
  });
});

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  type MonitorConfig,
  monitorConfigSchema,
  startTlsProtocols,
} from "@/shared/schemas/monitor.ts";
import { reasonName } from "@/shared/schemas/reason.ts";
import { readCertificate } from "./certificate.ts";
import { liveIo } from "./io.ts";
import { type MutualTls, mutualTls } from "./mtls-fixture.ts";
import { runCheck } from "./run.ts";
import { type StartTlsServer, startTlsServer } from "./starttls-fixture.ts";
import { runTlsCheck } from "./tls.ts";

const fixtures = `${import.meta.dir}/fixtures`;
const pem = async (name: string) => ({
  cert: await Bun.file(`${fixtures}/${name}-cert.pem`).text(),
  key: await Bun.file(`${fixtures}/${name}-key.pem`).text(),
});
/** Self-signed, for `localhost` and 127.0.0.1, valid for a century. */
const valid = await pem("tls");
const expired = await pem("tls-expired");

let certs: MutualTls;
const servers: StartTlsServer[] = [];
beforeAll(async () => {
  certs = await mutualTls();
});
afterAll(async () => {
  for (const server of servers) {
    server.stop();
  }
  await certs.cleanup();
});

/** A listener that speaks TLS from the first byte with the certificate. */
function tlsServer(pair: { cert: string; key: string }): number {
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data: () => undefined, error: () => undefined },
    tls: pair,
  });
  servers.push({ port: server.port, stop: () => server.stop(true) });
  return server.port;
}

function serving(...args: Parameters<typeof startTlsServer>): number {
  const server = startTlsServer(...args);
  servers.push(server);
  return server.port;
}

function configOf(fields: Record<string, unknown>): MonitorConfig {
  return monitorConfigSchema.parse({
    host: "127.0.0.1",
    type: "tls",
    ...fields,
  });
}

/** One check of a TLS monitor on the loopback, with no retry. */
async function check(fields: Record<string, unknown>, timeoutMs = 2000) {
  const outcome = await runCheck(
    {
      config: configOf(fields),
      degradedMs: undefined,
      id: "m1",
      retries: 0,
      timeoutMs,
    },
    liveIo()
  );
  if (!outcome) {
    throw new Error("a TLS monitor has a check to run");
  }
  return {
    error: outcome.detail?.error,
    params: outcome.detail?.params,
    reason: reasonName(outcome.check.reason),
    result: outcome.check.result,
  };
}

describe("one TLS check against a real listener", () => {
  test("a certificate no well-known authority signed is invalid, with the platform's code", async () => {
    expect(await check({ port: tlsServer(valid) })).toMatchObject({
      params: {
        code: "DEPTH_ZERO_SELF_SIGNED_CERT",
        reason: "certificate_invalid",
      },
      result: "down",
    });
  });

  test("a monitor that trusts any issuer is up on the same certificate", async () => {
    expect(
      await check({ port: tlsServer(valid), trustAnyIssuer: true })
    ).toEqual({
      error: undefined,
      params: undefined,
      reason: "ok",
      result: "up",
    });
  });

  test("an expired certificate is down even for a monitor that trusts any issuer", async () => {
    expect(
      await check({ port: tlsServer(expired), trustAnyIssuer: true })
    ).toMatchObject({
      params: { reason: "certificate_expired" },
      result: "down",
    });
  });

  test("a certificate whose dates have not started is invalid even for a monitor that trusts any issuer", async () => {
    const port = tlsServer(certs.clientNotYetValid);
    expect(await check({ port, trustAnyIssuer: true })).toMatchObject({
      params: { code: "CERT_NOT_YET_VALID", reason: "certificate_invalid" },
      result: "down",
    });
  });

  for (const startTls of startTlsProtocols) {
    test(`a ${startTls} server that upgrades on STARTTLS is up, and its certificate is judged as any other`, async () => {
      const good = serving(startTls, valid);
      expect(
        await check({ port: good, startTls, trustAnyIssuer: true })
      ).toMatchObject({ reason: "ok", result: "up" });
      const old = serving(startTls, expired);
      expect(
        await check({ port: old, startTls, trustAnyIssuer: true })
      ).toMatchObject({ reason: "certificate_expired", result: "down" });
    });

    test(`a ${startTls} server that refuses STARTTLS is a failed connection`, async () => {
      const port = serving(startTls, valid, { refuse: true });
      expect(await check({ port, startTls })).toMatchObject({
        params: { code: "STARTTLS_REFUSED", reason: "connection_failed" },
        result: "down",
      });
    });
  }

  for (const splitAt of [10, 12]) {
    test(`an LDAP answer that arrives in two parts, cut at byte ${splitAt}, is still up`, async () => {
      const port = serving("ldap", valid, { splitAt });
      expect(
        await check({ port, startTls: "ldap", trustAnyIssuer: true })
      ).toMatchObject({ reason: "ok", result: "up" });
    });
  }

  test("a refused STARTTLS keeps the server's own words as the error", async () => {
    const port = serving("smtp", valid, { refuse: true });
    const outcome = await check({ port, startTls: "smtp" });
    expect(outcome.error).toBe(
      "the server refused STARTTLS: 502 5.5.1 command not recognized"
    );
  });

  test("a server that accepts the connection and never greets is a timeout", async () => {
    const port = serving("smtp", valid, { silent: true });
    expect(await check({ port, startTls: "smtp" }, 1000)).toMatchObject({
      params: { reason: "timeout", timeoutMs: 1000 },
      result: "down",
    });
  });

  test("direct TLS to a port that answers in plain text is a failed connection", async () => {
    // An SMTP server greets in clear, which is no TLS record.
    const port = serving("smtp", valid);
    expect(await check({ port })).toMatchObject({
      params: { reason: "connection_failed" },
      result: "down",
    });
  });

  test("a port nothing listens on is a refused connection naming the host and port", async () => {
    expect(await check({ port: 1 })).toMatchObject({
      params: { host: "127.0.0.1", port: 1, reason: "connection_refused" },
      result: "down",
    });
  });
});

describe("a certificate at the edge of its dates", () => {
  const from = Date.UTC(2026, 0, 1);
  const to = Date.UTC(2027, 0, 1);
  /** One check at `now` of a certificate valid from 2026 to 2027 that the platform verified. */
  async function reasonAt(now: number) {
    const outcome = await runTlsCheck(
      {
        config: {
          host: "mail.example.test",
          port: 465,
          tlsExpiryDays: 14,
          type: "tls",
        },
        degradedMs: undefined,
        id: "m1",
        retries: 0,
        timeoutMs: 1000,
      },
      {
        handshakeTls: () =>
          Promise.resolve({
            peer: {
              fingerprint256: "AA",
              issuer: {},
              subject: {},
              valid_from: new Date(from).toUTCString(),
              valid_to: new Date(to).toUTCString(),
            },
            verifyError: undefined,
          }),
        now: () => now,
        sleep: () => Promise.resolve(),
      }
    );
    return reasonName(outcome.check.reason);
  }

  test("is valid from its first instant to the one before its last", async () => {
    expect(await reasonAt(from - 1)).toBe("certificate_invalid");
    expect(await reasonAt(from)).toBe("ok");
    expect(await reasonAt(to - 1)).toBe("ok");
    expect(await reasonAt(to)).toBe("certificate_expired");
  });
});

describe("the certificate record of a TLS monitor", () => {
  test("is read through the server's STARTTLS", async () => {
    const port = serving("imap", valid);
    const record = await readCertificate(
      { config: configOf({ port, startTls: "imap" }), id: "m1" },
      liveIo()
    );
    expect(record).toMatchObject({
      monitorId: "m1",
      names: ["localhost", "127.0.0.1"],
      subject: "C=SA, O=Raaqeb tests, CN=localhost",
    });
  });
});

describe("a TLS monitor's config", () => {
  test("warns 14 days before expiry unless told otherwise, and takes no protocol but SMTP, IMAP and LDAP", () => {
    expect(configOf({ port: 636 })).toEqual({
      host: "127.0.0.1",
      port: 636,
      tlsExpiryDays: 14,
      type: "tls",
    });
    const parses = (fields: Record<string, unknown>) =>
      monitorConfigSchema.safeParse({
        host: "mail.example.test",
        port: 587,
        type: "tls",
        ...fields,
      }).success;
    expect(parses({ startTls: "smtp", tlsExpiryDays: 30 })).toBe(true);
    expect(parses({ startTls: "pop3" })).toBe(false);
    expect(parses({ tlsExpiryDays: 366 })).toBe(false);
  });
});

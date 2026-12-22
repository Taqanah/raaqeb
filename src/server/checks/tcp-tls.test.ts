import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  type MonitorConfig,
  monitorConfigSchema,
  startTlsProtocols,
} from "@/shared/schemas/monitor.ts";
import { reasonName } from "@/shared/schemas/reason.ts";
import { readCertificate } from "./certificate.ts";
import { type OldChain, oldChain } from "./chain-fixture.ts";
import { liveIo } from "./io.ts";
import { type MutualTls, mutualTls } from "./mtls-fixture.ts";
import { runCheck } from "./run.ts";
import { type StartTlsServer, startTlsServer } from "./starttls-fixture.ts";
import { runTcpCheck } from "./tcp.ts";

const fixtures = `${import.meta.dir}/fixtures`;
const pem = async (name: string) => ({
  cert: await Bun.file(`${fixtures}/${name}-cert.pem`).text(),
  key: await Bun.file(`${fixtures}/${name}-key.pem`).text(),
});
/** Self-signed, for `localhost` and 127.0.0.1, valid for a century. */
const valid = await pem("tls");
const expired = await pem("tls-expired");

const acceptedPort = /ACCEPT \S+:(\d+)/;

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

/** OpenSSL's own server, held to TLS 1.2, where the handshake ends with the server's answer to the client's part. */
async function opensslServer(...options: string[]): Promise<number> {
  const server = Bun.spawn(
    [
      ...["openssl", "s_server", "-accept", "127.0.0.1:0", "-tls1_2"],
      ...["-cert", `${fixtures}/tls-cert.pem`],
      ...["-key", `${fixtures}/tls-key.pem`],
      ...options,
    ],
    { stderr: "ignore", stdin: "pipe", stdout: "pipe" }
  );
  let said = "";
  for await (const chunk of server.stdout) {
    said += new TextDecoder().decode(chunk);
    const port = Number(acceptedPort.exec(said)?.[1]);
    if (port) {
      servers.push({ port, stop: () => server.kill() });
      return port;
    }
  }
  throw new Error(`openssl s_server named no port: ${said}`);
}

/** Passes the client's first message to the server and what the server answers back, and closes on the client's next one. */
function hangingUp(behind: number): number {
  const relay = Bun.listen<{ passed: boolean }>({
    data: { passed: false },
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data: async (client, bytes) => {
        if (client.data.passed) {
          client.end();
          return;
        }
        client.data = { passed: true };
        const hello = new Uint8Array(bytes);
        const server = await Bun.connect({
          hostname: "127.0.0.1",
          port: behind,
          socket: {
            data: (_, answer) => {
              client.write(answer);
            },
          },
        });
        server.write(hello);
      },
    },
  });
  servers.push({ port: relay.port, stop: () => relay.stop(true) });
  return relay.port;
}

function serving(...args: Parameters<typeof startTlsServer>): number {
  const server = startTlsServer(...args);
  servers.push(server);
  return server.port;
}

function configOf(fields: Record<string, unknown>): MonitorConfig {
  return monitorConfigSchema.parse({
    host: "127.0.0.1",
    tls: true,
    type: "tcp",
    ...fields,
  });
}

/** One check of a TCP monitor over TLS on the loopback, with no retry. */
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
    throw new Error("a TCP monitor has a check to run");
  }
  return {
    error: outcome.detail?.error,
    params: outcome.detail?.params,
    reason: reasonName(outcome.check.reason),
    result: outcome.check.result,
  };
}

describe("one TCP check over TLS against a real listener", () => {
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

  test("a TLS 1.2 server that wants a client certificate: down for a monitor that trusts any issuer", async () => {
    const port = await opensslServer("-Verify", "1", "-verify_return_error");
    expect(await check({ port, trustAnyIssuer: true })).toMatchObject({
      params: { code: "EPROTO", reason: "connection_failed" },
      result: "down",
    });
  });

  test("a server that hangs up between its certificate and the end of the handshake: down", async () => {
    const port = hangingUp(await opensslServer());
    expect(await check({ port, trustAnyIssuer: true })).toMatchObject({
      params: { code: "ECONNRESET", reason: "connection_failed" },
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

  test("a server that is slower to finish its answer than the check may take is a timeout", async () => {
    const port = serving("ldap", valid, { splitAt: 10 });
    expect(await check({ port, startTls: "ldap" }, 20)).toMatchObject({
      params: { reason: "timeout", timeoutMs: 20 },
      result: "down",
    });
  });

  test("what is sent and expected goes over the connection STARTTLS upgraded", async () => {
    const port = serving("smtp", valid, {
      answer: "250 mail.example.test\r\n",
    });
    const over = {
      port,
      send: String.raw`EHLO raaqeb\r\n`,
      startTls: "smtp",
      trustAnyIssuer: true,
    };
    expect(await check({ ...over, expected: "250 mail" })).toMatchObject({
      reason: "ok",
      result: "up",
    });
    expect(await check({ ...over, expected: "PIPELINING" }, 500)).toMatchObject(
      {
        params: {
          expected: "PIPELINING",
          observed: String.raw`250 mail.example.test\r\n`,
          reason: "assertion_failed",
        },
        result: "down",
      }
    );
  });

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
    const outcome = await runTcpCheck(
      {
        config: {
          host: "mail.example.test",
          port: 465,
          tls: true,
          type: "tcp",
        },
        degradedMs: undefined,
        id: "m1",
        retries: 0,
        timeoutMs: 1000,
      },
      {
        connect: ({ tls }) => {
          const refused = tls?.refuses({
            peer: {
              fingerprint256: "AA",
              issuer: {},
              subject: {},
              valid_from: new Date(from).toUTCString(),
              valid_to: new Date(to).toUTCString(),
            },
            verifyError: undefined,
          });
          return refused
            ? Promise.reject(refused)
            : Promise.resolve("192.0.2.1");
        },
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

describe("the certificate record of a TCP monitor over TLS", () => {
  test("is read through the server's STARTTLS", async () => {
    const port = serving("imap", valid);
    const record = await readCertificate(
      {
        config: configOf({ port, startTls: "imap", tlsExpiryDays: 14 }),
        id: "m1",
      },
      liveIo()
    );
    expect(record).toMatchObject({
      monitorId: "m1",
      names: ["localhost", "127.0.0.1"],
      subject: "C=SA, O=Raaqeb tests, CN=localhost",
    });
  });
});

describe("the intermediates a server sends", () => {
  const crossed = {
    subject: "CN=Modern Root",
    validFrom: Date.UTC(2000, 4, 30),
    validTo: Date.UTC(2020, 4, 30, 10, 48, 38),
  };
  let chain: OldChain;
  beforeAll(async () => {
    chain = await oldChain();
  });

  for (const startTls of [undefined, ...startTlsProtocols]) {
    test(`the record names the expired one of a chain sent ${startTls ? `after ${startTls} STARTTLS` : "from the first byte"}`, async () => {
      const port = startTls
        ? serving(startTls, chain.sent)
        : tlsServer(chain.sent);
      const record = await readCertificate(
        { config: configOf({ port, startTls, tlsExpiryDays: 14 }), id: "m1" },
        liveIo()
      );
      expect(record).toMatchObject({
        intermediate: crossed,
        subject: "CN=localhost",
      });
    });
  }

  test("a server that sends its certificate alone has none", async () => {
    const port = tlsServer(valid);
    const record = await readCertificate(
      { config: configOf({ port, tlsExpiryDays: 14 }), id: "m1" },
      liveIo()
    );
    expect(record?.subject).toBe("C=SA, O=Raaqeb tests, CN=localhost");
    expect(record?.intermediate).toBeUndefined();
  });

  test("an expired one never makes a check down: a client that trusts the modern root connects", async () => {
    const server = Bun.serve({
      fetch: () => new Response("ok"),
      hostname: "127.0.0.1",
      port: 0,
      tls: chain.sent,
    });
    servers.push({ port: server.port ?? 0, stop: () => server.stop(true) });
    const outcome = await runCheck(
      {
        config: monitorConfigSchema.parse({
          caCertificates: chain.ca.trim(),
          type: "http",
          url: `https://127.0.0.1:${server.port}/`,
        }),
        degradedMs: undefined,
        id: "m1",
        retries: 0,
        timeoutMs: 2000,
      },
      liveIo()
    );
    expect(outcome?.check.result).toBe("up");
  });
});

describe("a TCP monitor's TLS choice", () => {
  test("takes STARTTLS for SMTP, IMAP and LDAP, and only with TLS on", () => {
    const parses = (fields: Record<string, unknown>) =>
      monitorConfigSchema.safeParse({
        host: "mail.example.test",
        port: 587,
        type: "tcp",
        ...fields,
      }).success;
    expect(parses({ startTls: "smtp", tls: true })).toBe(true);
    expect(parses({ startTls: "pop3", tls: true })).toBe(false);
    expect(parses({ startTls: "smtp", tls: false })).toBe(false);
    expect(parses({ startTls: "smtp" })).toBe(false);
  });
});

import { describe, expect, test } from "bun:test";
import {
  type IpVersion,
  monitorConfigSchema,
} from "@/shared/schemas/monitor.ts";
import { reasons } from "@/shared/schemas/reason.ts";
import type { PeerCertificate } from "./certificate.ts";
import type { DnsQuery } from "./dns.ts";
import { requestDocker } from "./docker-io.ts";
import {
  askWhois,
  liveIo,
  openConnection,
  type RecordResolver,
  readPeerCertificate,
  resolveRecords,
  type SocketOpener,
  whoisReplyBytes,
} from "./io.ts";
import { runCheck } from "./run.ts";
import type { ConnectTarget } from "./tcp.ts";

const fixtures = `${import.meta.dir}/fixtures`;
/** The fixture certificate's SHA-256 fingerprint, from `openssl x509 -fingerprint -sha256`. */
const fixtureFingerprint =
  "BE:3A:C0:A5:14:41:16:4A:A3:08:77:42:E2:7B:8C:4A:04:DD:02:E1:DB:DB:C1:85:08:C3:F9:88:CB:72:8B:E6";

type Handlers = Parameters<SocketOpener>[0]["socket"];
type Options = Parameters<SocketOpener>[0];

/**
 * A fake `Bun.connect` scripted by what happens after the call: the socket
 * opens, the handshake completes with a peer, the connection fails, or
 * nothing happens at all. Records the options it was given and whether the
 * socket was ended.
 */
function opener(
  script:
    | { opens: true; peer?: PeerCertificate; afterMs?: number }
    | { opens: true; handshakeFails: Error | null; peer?: PeerCertificate }
    | { closes: true }
    | { fails: Error }
    | { hangs: true }
) {
  const seen: Options[] = [];
  const ended: boolean[] = [];
  const connect = ((options: Options) => {
    seen.push(options);
    const handlers = options.socket as Handlers;
    const socket = {
      authorized: false,
      end: () => {
        ended.push(true);
      },
      getPeerCertificate: () => ("peer" in script ? script.peer : undefined),
      remoteAddress: "192.0.2.80",
      terminate: () => {
        ended.push(true);
      },
    } as unknown as Bun.Socket<undefined>;
    if ("fails" in script) {
      handlers.connectError?.(socket, script.fails);
      return Promise.reject(script.fails);
    }
    if ("closes" in script) {
      setTimeout(() => {
        handlers.open?.(socket);
        handlers.close?.(socket);
      }, 0);
      return Promise.resolve(socket);
    }
    if ("handshakeFails" in script) {
      setTimeout(() => {
        handlers.open?.(socket);
        handlers.handshake?.(socket, false, script.handshakeFails);
      }, 0);
      return Promise.resolve(socket);
    }
    if ("hangs" in script) {
      // A connection that never opens: the promise stays pending.
      return new Promise<Bun.Socket<undefined>>(() => undefined);
    }
    setTimeout(() => {
      handlers.open?.(socket);
      if (script.peer) {
        // With verification off the platform reports success and still names the authorization error (probed on Bun 1.5.0).
        handlers.handshake?.(socket, true, new Error("self signed"));
      }
    }, script.afterMs ?? 0);
    return Promise.resolve(socket);
  }) as unknown as SocketOpener;
  return { connect, ended, seen };
}

function coded(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}

/** The first question of a DNS query packet: its name and the bytes of the question section. */
function readQuestion(packet: Uint8Array): {
  name: string;
  question: Uint8Array;
} {
  const labels: string[] = [];
  let at = 12;
  for (let length = packet[at]; length; length = packet[at]) {
    labels.push(
      new TextDecoder().decode(packet.slice(at + 1, at + 1 + length))
    );
    at += 1 + length;
  }
  return { name: labels.join("."), question: packet.slice(12, at + 5) };
}

/** A DNS reply to the query that answers its question with one TXT record. */
function txtAnswer(
  query: Uint8Array,
  question: Uint8Array,
  text: string
): Uint8Array {
  const data = new TextEncoder().encode(text);
  const header = Uint8Array.from([
    query[0] ?? 0,
    query[1] ?? 0,
    0x81,
    0x80,
    0,
    1,
    0,
    1,
    0,
    0,
    0,
    0,
  ]);
  const record = Uint8Array.from([
    0xc0,
    0x0c,
    0,
    16,
    0,
    1,
    0,
    0,
    0,
    0,
    0,
    data.length + 1,
    data.length,
  ]);
  return Uint8Array.from([...header, ...question, ...record, ...data]);
}

describe("opening a TCP connection", () => {
  test("resolves with the address the open socket reached, closes it, and asks for the host and port with no TLS", async () => {
    const { connect, ended, seen } = opener({ opens: true });
    expect(
      await openConnection(
        { host: "example.test", port: 5432, timeoutMs: 1000 },
        connect
      )
    ).toEqual({ address: "192.0.2.80", peer: undefined });
    expect(seen[0]).toMatchObject({ hostname: "example.test", port: 5432 });
    expect(seen[0]?.tls).toBeUndefined();
    expect(ended).toEqual([true]);
  });

  test("rejects with the platform's error when the connection fails", async () => {
    const { connect } = opener({
      fails: coded("ECONNREFUSED", "Failed to connect"),
    });
    await expect(
      openConnection(
        { host: "example.test", port: 5432, timeoutMs: 1000 },
        connect
      )
    ).rejects.toMatchObject({ code: "ECONNREFUSED" });
  });

  test("an opener that throws instead of rejecting still rejects the call with its error", async () => {
    const throwing = (() => {
      throw coded("EINVAL", "bad hostname");
    }) as unknown as SocketOpener;
    await expect(
      openConnection(
        { host: "example.test", port: 5432, timeoutMs: 1000 },
        throwing
      )
    ).rejects.toMatchObject({ code: "EINVAL" });
  });

  test("a socket not open by the timeout rejects with a TimeoutError", async () => {
    const { connect } = opener({ hangs: true });
    await expect(
      openConnection(
        { host: "example.test", port: 5432, timeoutMs: 20 },
        connect
      )
    ).rejects.toMatchObject({ name: "TimeoutError" });
  });

  test("a socket that opens after the timeout is closed and changes nothing", async () => {
    const { connect, ended } = opener({ opens: true, afterMs: 60 });
    await expect(
      openConnection(
        { host: "example.test", port: 5432, timeoutMs: 20 },
        connect
      )
    ).rejects.toMatchObject({ name: "TimeoutError" });
    await Bun.sleep(80);
    expect(ended).toEqual([true]);
  });
});

describe("the IP version of a TCP connection", () => {
  test("an IP version: the name connects at that version, and an address of the other is not found", async () => {
    const listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data: () => undefined },
    });
    const connect = (host: string, ipVersion: IpVersion) =>
      openConnection(
        { host, ipVersion, port: listener.port, timeoutMs: 1000 },
        Bun.connect
      );
    try {
      expect(await connect("localhost", 4)).toMatchObject({
        address: "127.0.0.1",
      });
      await expect(connect("127.0.0.1", 6)).rejects.toMatchObject({
        code: "ENOTFOUND",
      });
      await expect(connect("::1", 4)).rejects.toMatchObject({
        code: "ENOTFOUND",
      });
    } finally {
      listener.stop(true);
    }
  });
});

describe("a TCP check that looks for a reply", () => {
  /** Runs a TCP check through the live I/O against a loopback server that says `greeting` on connecting and answers what it is sent. */
  async function check(
    server: {
      greeting?: (string | Uint8Array)[];
      answer?: (sent: string) => string;
    },
    config: { expected?: string; send?: string; tls?: boolean },
    options: {
      ca?: string;
      closes?: boolean;
      serverName?: string;
      timeoutMs?: number;
    } = {}
  ) {
    const greet = async (socket: Bun.Socket<undefined>) => {
      for (const part of server.greeting ?? []) {
        socket.write(part);
        // biome-ignore lint/performance/noAwaitInLoops: the parts go out as packets of their own
        await Bun.sleep(5);
      }
      if (options.closes) {
        socket.end();
      }
    };
    const tls = config.tls && {
      cert: await Bun.file(`${fixtures}/tls-cert.pem`).text(),
      key: await Bun.file(`${fixtures}/tls-key.pem`).text(),
    };
    const listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      ...(tls && { tls }),
      socket: {
        data: (socket, data) => {
          socket.write(server.answer?.(data.toString("latin1")) ?? "");
        },
        error: () => undefined,
        [tls ? "handshake" : "open"]: greet,
      },
    });
    const io = {
      ...liveIo(),
      connect: async (target: ConnectTarget) => {
        const { ca, serverName } = options;
        const trusting = ((given: Options) =>
          Bun.connect(
            given.tls && ca
              ? { ...given, tls: { rejectUnauthorized: false, ca, serverName } }
              : given
          )) as SocketOpener;
        return (await openConnection(target, trusting)).address;
      },
    };
    try {
      return await runCheck(
        {
          config: {
            host: "127.0.0.1",
            port: listener.port,
            type: "tcp",
            ...config,
          },
          degradedMs: undefined,
          id: "m1",
          retries: 0,
          timeoutMs: options.timeoutMs ?? 1000,
        },
        io
      );
    } finally {
      listener.stop(true);
    }
  }

  test("a greeting that holds the text is up, in whatever packets it comes", async () => {
    const outcome = await check(
      { greeting: ["220 mail.exam", "ple.test ESMTP\r\n"] },
      { expected: "example.test ESMTP" }
    );
    expect(outcome?.check).toMatchObject({ reason: reasons.ok, result: "up" });
  });

  test("the bytes typed are sent, an escape as the byte it names, and the reply to them is read", async () => {
    let received = "";
    const outcome = await check(
      {
        answer: (sent) => {
          received += sent;
          return "+PONG\r\n";
        },
      },
      { expected: "+PONG", send: "PING\\r\\n\\x00\\xffé\\\\n" }
    );
    expect(outcome?.check.result).toBe("up");
    expect(received).toBe("PING\r\n\u0000\u00ff\u00c3\u00a9\\n");
  });

  test("the text looked for reads the same escapes as the bytes sent", async () => {
    const outcome = await check(
      { greeting: ["220 ready\r\n"] },
      { expected: String.raw`ready\r\n` }
    );
    expect(outcome?.check.result).toBe("up");
  });

  test("bytes past 0x7f are looked for as the bytes they are, a character split across packets included", async () => {
    const found = async (sent: Uint8Array[], expected: string) =>
      (await check({ greeting: sent }, { expected }))?.check.result;
    const ff = [Uint8Array.of(0xff)];
    expect(await found(ff, String.raw`\xff`)).toBe("up");
    expect(await found(ff, String.raw`\xfe`)).toBe("down");
    expect(await found([Uint8Array.of(0x81, 0)], String.raw`\x82\x00`)).toBe(
      "down"
    );
    expect(await found([Uint8Array.of(0xc3), Uint8Array.of(0xa9)], "é")).toBe(
      "up"
    );
  });

  test("another reply: a failed assertion with both texts, whether the server closes or waits", async () => {
    for (const closes of [true, false]) {
      // biome-ignore lint/performance/noAwaitInLoops: each case has a server of its own
      const outcome = await check(
        { greeting: ["554 no service\r\n"] },
        { expected: "220 " },
        { closes, timeoutMs: 100 }
      );
      expect(outcome?.check).toMatchObject({
        reason: reasons.assertion_failed,
        result: "down",
      });
      expect(outcome?.detail?.params).toEqual({
        expected: "220 ",
        observed: String.raw`554 no service\r\n`,
        reason: "assertion_failed",
      });
    }
  });

  test("bytes sent with no expected value are up on any reply and down when none comes", async () => {
    const send = String.raw`PING\r\n`;
    const replied = await check({ answer: () => "-ERR\r\n" }, { send });
    expect(replied?.check.result).toBe("up");
    const silent = await check({}, { send }, { timeoutMs: 50 });
    expect(silent?.check.reason).toBe(reasons.timeout);
  });

  test("a server that closes without a word is a failed connection, not a wrong reply", async () => {
    const outcome = await check(
      { greeting: [] },
      { expected: "220" },
      { closes: true }
    );
    expect(outcome?.detail?.params).toEqual({
      code: "ConnectionClosed",
      reason: "connection_failed",
    });
  });

  test("a server that says nothing times out", async () => {
    const outcome = await check({}, { expected: "220" }, { timeoutMs: 50 });
    expect(outcome?.check.reason).toBe(reasons.timeout);
  });

  test("the text counts in the first KB alone, and a longer reply ends the check there", async () => {
    const before = (length: number) =>
      check(
        { greeting: [`${"x".repeat(length)}ready`] },
        { expected: "ready" },
        // Longer than the test may run, so a check that waits on fails it.
        { timeoutMs: 60_000 }
      );
    expect((await before(1019))?.check.result).toBe("up");
    const late = await before(1020);
    expect(late?.check).toMatchObject({
      reason: reasons.assertion_failed,
      result: "down",
    });
  });

  test("over TLS, a certificate refused by its issuer or its host name: nothing is sent", async () => {
    const ca = await Bun.file(`${fixtures}/tls-cert.pem`).text();
    const sentTo = async (options: { ca?: string; serverName?: string }) => {
      let received = "";
      const outcome = await check(
        {
          answer: (sent) => {
            received += sent;
            return "+PONG";
          },
        },
        { expected: "+PONG", send: "PING", tls: true },
        options
      );
      return [received, outcome?.detail?.params];
    };
    expect(await sentTo({ ca, serverName: "localhost" })).toEqual([
      "PING",
      undefined,
    ]);
    expect(await sentTo({ ca, serverName: "mail.example.test" })).toEqual([
      "",
      { code: "ERR_TLS_CERT_ALTNAME_INVALID", reason: "certificate_invalid" },
    ]);
    expect(await sentTo({})).toEqual([
      "",
      { code: "DEPTH_ZERO_SELF_SIGNED_CERT", reason: "certificate_invalid" },
    ]);
  });

  test("over TLS the reply is read after the handshake, from a certificate the check trusts", async () => {
    const ca = await Bun.file(`${fixtures}/tls-cert.pem`).text();
    const trusted = await check(
      { greeting: ["* OK IMAP4 ready\r\n"] },
      { expected: "* OK", tls: true },
      { ca }
    );
    expect(trusted?.check.result).toBe("up");
    const untrusted = await check(
      { greeting: ["* OK IMAP4 ready\r\n"] },
      { expected: "* OK", tls: true }
    );
    expect(untrusted?.check).toMatchObject({
      reason: reasons.certificate_invalid,
      result: "down",
    });
  });
});

describe("reading a peer certificate", () => {
  const peer = {
    fingerprint256: "AA:BB",
    issuer: { CN: "x" },
    subject: { CN: "x" },
    valid_from: "Jul 29 22:10:08 2026 GMT",
    valid_to: "Oct 27 22:17:21 2026 GMT",
  };

  test("connects with TLS, the server name and verification off, and answers the leaf after the handshake even when unauthorized", async () => {
    const { connect, ended, seen } = opener({ opens: true, peer });
    const read = await readPeerCertificate(
      {
        host: "example.test",
        port: 443,
        timeoutMs: 1000,
      },
      connect
    );
    expect(read).toEqual(peer);
    expect(seen[0]).toMatchObject({
      hostname: "example.test",
      port: 443,
      tls: { rejectUnauthorized: false, serverName: "example.test" },
    });
    expect(ended).toEqual([true]);
  });

  test("a certificate kept to an IP version: read at that version's address, asked for by name", async () => {
    const { connect, seen } = opener({ opens: true, peer });
    await readPeerCertificate(
      {
        host: "localhost",
        ipVersion: 4,
        port: 443,
        timeoutMs: 1000,
      },
      connect
    );
    expect(seen[0]).toMatchObject({
      hostname: "127.0.0.1",
      tls: { serverName: "localhost" },
    });
  });

  test("an IP literal target sends no server name", async () => {
    const { connect, seen } = opener({ opens: true, peer });
    await readPeerCertificate(
      { host: "192.0.2.1", port: 443, timeoutMs: 1000 },
      connect
    );
    expect(seen[0]?.tls).toEqual({ rejectUnauthorized: false });
  });

  test("a handshake that fails rejects with its error rather than answering an empty record", async () => {
    const { connect, ended } = opener({
      handshakeFails: new Error("WRONG_VERSION_NUMBER"),
      opens: true,
    });
    await expect(
      readPeerCertificate(
        {
          host: "example.test",
          port: 80,
          timeoutMs: 1000,
        },
        connect
      )
    ).rejects.toMatchObject({ message: "WRONG_VERSION_NUMBER" });
    expect(ended).toEqual([true]);
  });

  test("a handshake that fails with no error given: judged as a closed connection, not as a good one", async () => {
    const { connect } = opener({ handshakeFails: null, opens: true, peer });
    const judged: unknown[] = [];
    await openConnection(
      {
        host: "example.test",
        port: 443,
        timeoutMs: 1000,
        tls: {
          refuses: ({ verifyError }) => {
            judged.push(verifyError);
          },
        },
      },
      connect
    );
    expect(judged).toEqual([
      expect.objectContaining({ code: "ConnectionClosed" }),
    ]);
  });

  test("a handshake the platform did not authorize still answers the leaf when one arrived", async () => {
    const { connect } = opener({
      handshakeFails: coded("ERR_TLS_CERT_ALTNAME_INVALID"),
      opens: true,
      peer,
    });
    const read = await readPeerCertificate(
      { host: "192.0.2.1", port: 443, timeoutMs: 1000 },
      connect
    );
    expect(read).toEqual(peer);
  });

  test("a handshake that stalls past the timeout closes the socket it opened", async () => {
    const { connect, ended } = opener({ opens: true });
    await expect(
      readPeerCertificate(
        {
          host: "example.test",
          port: 443,
          timeoutMs: 20,
        },
        connect
      )
    ).rejects.toMatchObject({ name: "TimeoutError" });
    expect(ended).toEqual([true]);
  });

  test("a socket closed before the handshake rejects at once, not at the timeout", async () => {
    const { connect } = opener({ closes: true });
    const started = performance.now();
    await expect(
      readPeerCertificate(
        {
          host: "example.test",
          port: 80,
          timeoutMs: 5000,
        },
        connect
      )
    ).rejects.toMatchObject({ code: "ConnectionClosed" });
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test("rejects on a connection failure and on the timeout", async () => {
    const { connect } = opener({ fails: coded("ENOTFOUND") });
    await expect(
      readPeerCertificate(
        {
          host: "nowhere.example.test",
          port: 443,
          timeoutMs: 1000,
        },
        connect
      )
    ).rejects.toMatchObject({ code: "ENOTFOUND" });
    const { connect: hanging } = opener({ hangs: true });
    await expect(
      readPeerCertificate(
        {
          host: "example.test",
          port: 443,
          timeoutMs: 20,
        },
        hanging
      )
    ).rejects.toMatchObject({ name: "TimeoutError" });
  });
});

describe("resolving records", () => {
  const query: DnsQuery = {
    name: "example.test",
    recordType: "MX",
    resolver: undefined,
    timeoutMs: 3000,
  };

  function factory(answer: () => Promise<unknown>) {
    const made: number[] = [];
    const servers: (readonly string[])[] = [];
    const queries: [string, string][] = [];
    const makeResolver = (timeoutMs: number): RecordResolver => {
      made.push(timeoutMs);
      return {
        cancel: () => undefined,
        resolve: (name, recordType) => {
          queries.push([name, recordType]);
          return answer() as ReturnType<RecordResolver["resolve"]>;
        },
        setServers: (list) => {
          servers.push(list);
        },
      };
    };
    return { made, makeResolver, queries, servers };
  }

  test("makes a resolver with the query's timeout, asks it for the name and type, and answers the records as text", async () => {
    const { made, makeResolver, queries, servers } = factory(() =>
      Promise.resolve([{ exchange: "mail.example.test", priority: 10 }])
    );
    expect(await resolveRecords(query, makeResolver)).toEqual([
      "mail.example.test",
    ]);
    expect(made).toEqual([3000]);
    expect(queries).toEqual([["example.test", "MX"]]);
    expect(servers).toEqual([]);
  });

  test("a custom resolver is set on the instance before the query", async () => {
    const { makeResolver, servers } = factory(() =>
      Promise.resolve(["192.0.2.1"])
    );
    await resolveRecords(
      { ...query, recordType: "A", resolver: "192.0.2.53" },
      makeResolver
    );
    expect(servers).toEqual([["192.0.2.53"]]);
  });

  test("a resolver that never answers is cancelled and rejected at the query's timeout, whatever c-ares counts per server", async () => {
    const cancelled: boolean[] = [];
    const makeResolver = (): RecordResolver => ({
      cancel: () => {
        cancelled.push(true);
      },
      resolve: () => new Promise(() => undefined),
      setServers: () => undefined,
    });
    const started = performance.now();
    await expect(
      resolveRecords({ ...query, timeoutMs: 30 }, makeResolver)
    ).rejects.toMatchObject({ name: "TimeoutError" });
    expect(performance.now() - started).toBeLessThan(1000);
    expect(cancelled).toEqual([true]);
  });

  test("the resolver's error is passed through", async () => {
    const { makeResolver } = factory(() => Promise.reject(coded("ENOTFOUND")));
    await expect(resolveRecords(query, makeResolver)).rejects.toMatchObject({
      code: "ENOTFOUND",
    });
  });
});

describe("the live bundle", () => {
  test("carries the platform's own fetch, clock, pause and Docker request", () => {
    const io = liveIo();
    expect(io.fetch).toBe(fetch);
    expect(io.now).toBe(Date.now);
    expect(io.sleep).toBe(Bun.sleep);
    expect(io.requestDocker).toBe(requestDocker);
  });

  test("connects to a listening local port and reports a closed one as refused", async () => {
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data: () => undefined,
        open(socket) {
          socket.end();
        },
      },
    });
    try {
      expect(
        await liveIo().connect({
          host: "127.0.0.1",
          port: server.port,
          timeoutMs: 2000,
        })
      ).toBe("127.0.0.1");
    } finally {
      server.stop(true);
    }
    await expect(
      liveIo().connect({
        host: "127.0.0.1",
        port: server.port,
        timeoutMs: 2000,
      })
    ).rejects.toMatchObject({ code: "ECONNREFUSED" });
  });

  test("a DNS monitor on an underscore name asks the resolver for that name and is up when the record is the expected one", async () => {
    const asked: string[] = [];
    const server = await Bun.udpSocket({
      hostname: "127.0.0.1",
      socket: {
        data(socket, request, port, address) {
          const { name, question } = readQuestion(request);
          asked.push(name);
          socket.send(
            txtAnswer(request, question, "v=DMARC1; p=none"),
            port,
            address
          );
        },
      },
    });
    try {
      const config = monitorConfigSchema.parse({
        expected: "v=DMARC1; p=none",
        name: "_dmarc.example.test",
        recordType: "TXT",
        resolver: `127.0.0.1:${server.port}`,
        type: "dns",
      });
      const outcome = await runCheck(
        {
          config,
          degradedMs: undefined,
          id: "m1",
          retries: 0,
          timeoutMs: 2000,
        },
        liveIo()
      );
      expect(outcome?.check.result).toBe("up");
      expect(asked).toEqual(["_dmarc.example.test"]);
    } finally {
      server.close();
    }
  });

  test.each([
    ["missing.example.test", "NXDOMAIN", "up", ""],
    ["empty.example.test", "NXDOMAIN", "down", "NOERROR"],
    ["broken.example.test", "SERVFAIL", "up", ""],
    ["broken.example.test", "NXDOMAIN", "down", "SERVFAIL"],
  ] as const)(
    "a DNS monitor that expects a response code, asking %s of a real resolver for %s, is %s",
    async (name, responseCode, result, observed) => {
      // The resolver answers by the name's first label: a name that does not exist, one with no record of the type, and one it fails on.
      const codes: Readonly<Record<string, number>> = {
        broken: 2,
        empty: 0,
        missing: 3,
      };
      const server = await Bun.udpSocket({
        hostname: "127.0.0.1",
        socket: {
          data(socket, request, port, address) {
            const { name: asked, question } = readQuestion(request);
            const answer = Uint8Array.from([
              request[0] ?? 0,
              request[1] ?? 0,
              0x81,
              0x80 + (codes[asked.split(".")[0] ?? ""] ?? 0),
              0,
              1,
              0,
              0,
              0,
              0,
              0,
              0,
              ...question,
            ]);
            socket.send(answer, port, address);
          },
        },
      });
      try {
        const outcome = await runCheck(
          {
            config: monitorConfigSchema.parse({
              name,
              resolver: `127.0.0.1:${server.port}`,
              responseCode,
              type: "dns",
            }),
            degradedMs: undefined,
            id: "m1",
            retries: 0,
            timeoutMs: 2000,
          },
          liveIo()
        );
        expect(outcome?.check.result).toBe(result);
        if (result === "down") {
          expect(outcome?.detail?.params).toEqual({
            expected: responseCode,
            observed,
            reason: "dns_mismatch",
          });
        }
      } finally {
        server.close();
      }
    }
  );

  test(
    "a resolver that never answers: the DNS query waits its whole timeout, past the first 5-second try",
    async () => {
      const server = await Bun.udpSocket({
        hostname: "127.0.0.1",
        socket: { data: () => undefined },
      });
      const started = performance.now();
      try {
        await expect(
          liveIo().resolve({
            name: "example.test",
            recordType: "A",
            resolver: `127.0.0.1:${server.port}`,
            timeoutMs: 5300,
          })
        ).rejects.toMatchObject({ name: "TimeoutError" });
        expect(performance.now() - started).toBeGreaterThanOrEqual(5250);
      } finally {
        server.close();
      }
    },
    { timeout: 8000 }
  );

  test(
    "a DNS query whose first packet is lost asks again within its timeout",
    async () => {
      let packets = 0;
      const server = await Bun.udpSocket({
        hostname: "127.0.0.1",
        socket: {
          data(socket, query, port, address) {
            packets += 1;
            if (packets > 1) {
              socket.send(answered(query), port, address);
            }
          },
        },
      });
      try {
        expect(
          await liveIo().resolve({
            name: "example.test",
            recordType: "A",
            resolver: `127.0.0.1:${server.port}`,
            timeoutMs: 7000,
          })
        ).toEqual(["192.0.2.1"]);
        expect(packets).toBe(2);
      } finally {
        server.close();
      }
    },
    { timeout: 9000 }
  );

  test("a TCP monitor whose host is the IPv6 loopback is up while it listens", async () => {
    const server = Bun.listen({
      hostname: "::1",
      port: 0,
      socket: {
        data: () => undefined,
        open(socket) {
          socket.end();
        },
      },
    });
    try {
      const config = monitorConfigSchema.parse({
        host: "::1",
        port: server.port,
        type: "tcp",
      });
      const outcome = await runCheck(
        {
          config,
          degradedMs: undefined,
          id: "m1",
          retries: 0,
          timeoutMs: 2000,
        },
        liveIo()
      );
      expect(outcome?.check.result).toBe("up");
    } finally {
      server.stop(true);
    }
  });

  test("reads the leaf certificate of a local TLS listener, self-signed and all", async () => {
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data: () => undefined },
      tls: {
        cert: Bun.file(`${fixtures}/tls-cert.pem`),
        key: Bun.file(`${fixtures}/tls-key.pem`),
      },
    });
    try {
      const peer = await liveIo().readTls({
        host: "127.0.0.1",
        port: server.port,
        timeoutMs: 2000,
      });
      expect(peer.fingerprint256).toBe(fixtureFingerprint);
      expect(peer.subject).toMatchObject({ CN: "localhost" });
      expect(peer.subjectaltname).toBe("DNS:localhost, IP Address:127.0.0.1");
    } finally {
      server.stop(true);
    }
  });

  test("asks WHOIS over Bun's own sockets, on port 43", async () => {
    // Nothing listens on the loopback's port 43, so the ask fails as the platform reports it.
    await expect(
      liveIo().whois("127.0.0.1", "raaqeb.dev")
    ).rejects.toMatchObject({ code: "ECONNREFUSED" });
  });
});

describe("asking a WHOIS server", () => {
  /** A local WHOIS server: records each query and answers it with the parts, then ends, unless told to stay open. */
  function whoisServer(parts: readonly (string | Uint8Array)[], end = true) {
    const queries: string[] = [];
    const server = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data(socket, data) {
          queries.push(new TextDecoder().decode(data));
          for (const part of parts) {
            socket.write(part);
          }
          if (end) {
            socket.end();
          }
        },
      },
    });
    const asked: Bun.TCPSocketConnectOptions<undefined>[] = [];
    /** `Bun.connect` with the port asked for swapped for the local server's. */
    const connect = ((options: Bun.TCPSocketConnectOptions<undefined>) => {
      asked.push(options);
      return Bun.connect({ ...options, port: server.port });
    }) as SocketOpener;
    return { asked, connect, queries, server };
  }

  test("sends the query on its own line and answers the whole reply once the server closes", async () => {
    const { connect, queries, server } = whoisServer([
      "Domain Name: google.tn\r\n",
      "Supported ccTLDs : .tn , .تونس\r\n",
    ]);
    try {
      expect(await askWhois("127.0.0.1", "google.tn", connect, 2000)).toBe(
        "Domain Name: google.tn\r\nSupported ccTLDs : .tn , .تونس\r\n"
      );
      expect(queries).toEqual(["google.tn\r\n"]);
    } finally {
      server.stop(true);
    }
  });

  test("asks port 43 of the server named", async () => {
    const { asked, connect, server } = whoisServer(["No Data Found\n"]);
    try {
      await askWhois("127.0.0.1", "raaqeb.ae", connect, 2000);
      expect(asked).toMatchObject([{ hostname: "127.0.0.1", port: 43 }]);
    } finally {
      server.stop(true);
    }
  });

  test("a reply as long as the cap is the answer", async () => {
    const { connect, server } = whoisServer([
      new Uint8Array(whoisReplyBytes).fill(65),
    ]);
    try {
      expect(
        await askWhois("127.0.0.1", "example.so", connect, 2000)
      ).toHaveLength(whoisReplyBytes);
    } finally {
      server.stop(true);
    }
  });

  test("a reply past the cap is no answer", async () => {
    const { connect, server } = whoisServer([
      new Uint8Array(whoisReplyBytes + 1).fill(65),
    ]);
    try {
      await expect(
        askWhois("127.0.0.1", "example.so", connect, 2000)
      ).rejects.toThrow();
    } finally {
      server.stop(true);
    }
  });

  test("a server that never closes rejects at the timeout", async () => {
    const { connect, server } = whoisServer(
      ["Domain Name: example.so\n"],
      false
    );
    try {
      await expect(
        askWhois("127.0.0.1", "example.so", connect, 200)
      ).rejects.toMatchObject({ name: "TimeoutError" });
    } finally {
      server.stop(true);
    }
  });

  test("a server that refuses the connection rejects with the platform's error", async () => {
    const { connect, server } = whoisServer([]);
    server.stop(true);
    await expect(
      askWhois("127.0.0.1", "example.so", connect, 2000)
    ).rejects.toMatchObject({ code: "ECONNREFUSED" });
  });
});

/** A DNS answer to a query for one A record: its question back, then 192.0.2.1. */
function answered(query: Buffer): Buffer {
  // The header is 12 bytes; the question ends with the name's zero byte, a type and a class.
  const question = query.subarray(12, query.indexOf(0, 12) + 5);
  const header = Buffer.from([0x81, 0x80, 0, 1, 0, 1, 0, 0, 0, 0]);
  const record = Buffer.from([
    0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 192, 0, 2, 1,
  ]);
  return Buffer.concat([query.subarray(0, 2), header, question, record]);
}

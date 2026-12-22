import { afterAll, describe, expect, test } from "bun:test";
// biome-ignore lint/style/noRestrictedImports: a resolver that can be pointed at the test's own silent server; Bun.dns.lookup asks the system's
import { Resolver } from "node:dns/promises";
import { monitorConfigSchema } from "@/shared/schemas/monitor.ts";
import { reasonName } from "@/shared/schemas/reason.ts";
import { askUdp, liveIo, type UdpOpener } from "./io.ts";
import { runCheck } from "./run.ts";

const received: string[] = [];

/** A real UDP service on the loopback: answers `time` with an NTP-like 48 bytes, `status` with text, stays silent on `quiet`, and echoes anything else. */
const service = await Bun.udpSocket({
  hostname: "127.0.0.1",
  socket: {
    data(socket, data, port, address) {
      const text = data.toString();
      received.push(data.toHex());
      if (text === "quiet") {
        return;
      }
      if (data[0] === 0x1b) {
        socket.send(new Uint8Array(48).fill(0x24, 0, 1), port, address);
      } else if (text === "status") {
        socket.send("ready, 3 peers", port, address);
      } else {
        socket.send(data, port, address);
      }
    },
  },
});
afterAll(() => service.close());

/** One check of a UDP monitor at the service, with no retry. */
async function check(fields: Record<string, unknown>, timeoutMs = 2000) {
  const config = monitorConfigSchema.parse({
    host: "127.0.0.1",
    port: service.port,
    type: "udp",
    ...fields,
  });
  const outcome = await runCheck(
    { config, degradedMs: undefined, id: "m1", retries: 0, timeoutMs },
    liveIo()
  );
  if (!outcome) {
    throw new Error("a UDP monitor has a check to run");
  }
  return {
    bytes: outcome.check.bytes,
    params: outcome.detail?.params,
    reason: reasonName(outcome.check.reason),
    result: outcome.check.result,
  };
}

describe("one UDP check against a real service", () => {
  test("a datagram that gets any reply is up, with the reply's size", async () => {
    expect(await check({ send: "status" })).toEqual({
      bytes: 14,
      params: undefined,
      reason: "ok",
      result: "up",
    });
  });

  test("a reply that contains the expected text is up, and one that does not is down with both values", async () => {
    expect((await check({ expected: "ready", send: "status" })).result).toBe(
      "up"
    );
    expect(await check({ expected: "draining", send: "status" })).toEqual({
      bytes: 14,
      params: {
        expected: "draining",
        observed: "ready, 3 peers",
        reason: "assertion_failed",
      },
      reason: "assertion_failed",
      result: "down",
    });
  });

  test("an escape is sent as the byte it names", async () => {
    received.length = 0;
    const outcome = await check({ send: "\\x1b\\0é" });
    expect(outcome).toMatchObject({ bytes: 48, result: "up" });
    expect(received).toEqual(["1b00c3a9"]);
  });

  test("a binary reply is matched by its bytes, and one without them is shown with the escapes that write it", async () => {
    const send = String.raw`\xc0\xff\xee ok\n`;
    expect((await check({ expected: String.raw`\xff\xee`, send })).result).toBe(
      "up"
    );
    expect(await check({ expected: String.raw`\xee\xff`, send })).toMatchObject(
      {
        params: {
          expected: String.raw`\xee\xff`,
          observed: send,
          reason: "assertion_failed",
        },
        result: "down",
      }
    );
  });

  test("a service that sends nothing back is a timeout", async () => {
    expect(await check({ send: "quiet" }, 1000)).toMatchObject({
      params: { reason: "timeout", timeoutMs: 1000 },
      result: "down",
    });
  });

  test("a port nothing listens on is a refused connection naming the host and port", async () => {
    expect(await check({ send: "status", port: 9 })).toMatchObject({
      params: { host: "127.0.0.1", port: 9, reason: "connection_refused" },
      result: "down",
    });
  });

  test("a host name that does not resolve is a failed lookup", async () => {
    expect(
      await check({ host: "nothing.invalid", send: "status" })
    ).toMatchObject({
      params: { host: "nothing.invalid", reason: "dns_failed" },
      result: "down",
    });
  });

  test("a service on the IPv6 loopback is reached", async () => {
    const six = await Bun.udpSocket({
      hostname: "::1",
      socket: {
        data(socket, data, port, address) {
          socket.send(data, port, address);
        },
      },
    });
    try {
      const outcome = await check({
        expected: "hello",
        host: "::1",
        send: "hello",
        port: six.port,
      });
      expect(outcome.result).toBe("up");
    } finally {
      six.close();
    }
  });
});

describe("the live UDP ask", () => {
  const hello = new TextEncoder().encode("hello");

  test("looks the host name up itself and sends to the address it got, the IPv4 one before the IPv6", async () => {
    const asked: string[] = [];
    const reply = await askUdp(
      {
        host: "service.example.test",
        send: hello,
        port: service.port,
        timeoutMs: 2000,
      },
      Bun.udpSocket,
      (host) => {
        asked.push(host);
        return Promise.resolve([
          { address: "::1", family: 6 },
          { address: "127.0.0.1", family: 4 },
        ]);
      }
    );
    expect(new TextDecoder().decode(reply)).toBe("hello");
    expect(asked).toEqual(["service.example.test"]);
  });

  test("a resolver that never answers ends at the timeout, sends nothing, and leaves the event loop turning", async () => {
    // A resolver the test starts, which takes the query and says nothing.
    const silent = await Bun.udpSocket({
      hostname: "127.0.0.1",
      socket: { data: () => undefined },
    });
    const resolver = new Resolver({ timeout: 5000, tries: 1 });
    resolver.setServers([`127.0.0.1:${silent.port}`]);
    let opened = 0;
    let longestGap = 0;
    let last = performance.now();
    const ticking = setInterval(() => {
      const now = performance.now();
      longestGap = Math.max(longestGap, now - last);
      last = now;
    }, 5);
    try {
      await expect(
        askUdp(
          {
            host: "service.example.test",
            send: hello,
            port: service.port,
            timeoutMs: 1000,
          },
          ((options: Parameters<UdpOpener>[0]) => {
            opened += 1;
            return Bun.udpSocket(options);
          }) as UdpOpener,
          async (host) =>
            (await resolver.resolve4(host)).map((address) => ({
              address,
              family: 4,
            }))
        )
      ).rejects.toMatchObject({ name: "TimeoutError" });
      expect(opened).toBe(0);
      // The loop kept turning through the whole second of waiting: no gap near the timeout's length.
      expect(longestGap).toBeLessThan(500);
    } finally {
      clearInterval(ticking);
      resolver.cancel();
      silent.close();
    }
  });

  test("an address that arrives after the timeout opens no socket and sends nothing", async () => {
    const answer =
      Promise.withResolvers<{ address: string; family: number }[]>();
    let opened = 0;
    received.length = 0;
    await expect(
      askUdp(
        {
          host: "slow.example.test",
          send: hello,
          port: service.port,
          timeoutMs: 300,
        },
        ((options: Parameters<UdpOpener>[0]) => {
          opened += 1;
          return Bun.udpSocket(options);
        }) as UdpOpener,
        () => answer.promise
      )
    ).rejects.toMatchObject({ name: "TimeoutError" });
    // The resolver answers only now, with the service's own address.
    answer.resolve([{ address: "127.0.0.1", family: 4 }]);
    await answer.promise;
    // One turn of the event loop, for whatever the late answer would start.
    await new Promise((resolve) => setImmediate(resolve));
    expect(opened).toBe(0);
    expect(received).toEqual([]);
  });

  test("a lookup that answers no address is a failed lookup", async () => {
    await expect(
      askUdp(
        {
          host: "empty.example.test",
          send: hello,
          port: 9,
          timeoutMs: 2000,
        },
        Bun.udpSocket,
        () => Promise.resolve([])
      )
    ).rejects.toMatchObject({ code: "DNSResolutionFailed" });
  });

  test("a send the system refuses closes the socket it opened", async () => {
    let opened = 0;
    let closed = 0;
    // 70,000 bytes is more than a datagram holds, so the send itself throws.
    await expect(
      askUdp(
        {
          host: "127.0.0.1",
          send: new Uint8Array(70_000),
          port: service.port,
          timeoutMs: 2000,
        },
        (async (options: Parameters<UdpOpener>[0]) => {
          const socket = await Bun.udpSocket(options);
          opened += 1;
          const close = socket.close.bind(socket);
          socket.close = () => {
            closed += 1;
            close();
          };
          return socket;
        }) as UdpOpener
      )
    ).rejects.toMatchObject({ code: "EMSGSIZE" });
    expect({ closed, opened }).toEqual({ closed: 1, opened: 1 });
  });
});

test("a UDP monitor needs something to send, since silence proves nothing", () => {
  const { success } = monitorConfigSchema.safeParse({
    host: "ntp.example.test",
    port: 123,
    type: "udp",
  });
  expect(success).toBe(false);
});

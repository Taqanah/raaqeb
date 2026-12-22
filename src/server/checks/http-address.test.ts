/**
 * The address an HTTP check goes to when its monitor keeps to an IP version
 * or asserts on the resolved IP, over loopback servers and a resolver that
 * answers names of its own.
 */
import { afterEach, describe, expect, test } from "bun:test";
import type { HttpConfig, IpVersion } from "@/shared/schemas/monitor.ts";
import { reasons } from "@/shared/schemas/reason.ts";
import { type Opens, runHttpCheck } from "./http.ts";
import { liveIo, opens } from "./io.ts";
import { setProxyEnvironment, startProxy } from "./proxy-fixture.ts";
import { runCheck } from "./run.ts";

const fixtures = `${import.meta.dir}/fixtures`;
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) {
    cleanup();
  }
});

/** Whether the check sent it: a script that polls a port it found free a moment ago asks for the address. */
const byName = (request: Request) =>
  new URL(request.url).hostname.endsWith(".test");

/** A loopback server that records the Host and the path of each request, and sends `/moved` to `/there` of another name. */
function server(tls?: { cert: string; key: string }, hostname = "127.0.0.1") {
  const asked: string[] = [];
  const running = Bun.serve({
    fetch: (request): Response => {
      const { pathname } = new URL(request.url);
      if (byName(request)) {
        asked.push(`${request.headers.get("host")}${pathname}`);
      }
      return pathname === "/moved"
        ? new Response(null, {
            headers: { location: `http://other.test:${running.port}/there` },
            status: 302,
          })
        : new Response("ok");
    },
    hostname,
    port: 0,
    ...(tls && { tls }),
  });
  cleanups.push(() => running.stop(true));
  return { asked, port: running.port };
}

/** One check with every name resolved to 127.0.0.1, unless the test says how; answers the outcome and each lookup. */
async function check(
  config: Partial<HttpConfig> & { url: string },
  options: {
    now?: () => number;
    opens?: Opens;
    resolve?: () => Promise<readonly string[]>;
    timeoutMs?: number;
  } = {}
) {
  const lookups: [string, IpVersion | undefined][] = [];
  const outcome = await runCheck(
    {
      config: {
        assertions: [{ codes: ["2xx"], kind: "status" }],
        captureMode: "off",
        followRedirects: true,
        ignoreTlsErrors: false,
        method: "GET",
        type: "http",
        ...config,
      },
      degradedMs: undefined,
      id: "m1",
      retries: 0,
      timeoutMs: options.timeoutMs ?? 2000,
    },
    {
      ...liveIo(),
      ...(options.now && { now: options.now }),
      ...(options.opens && { opens: options.opens }),
      resolveAddress: (host, ipVersion) => {
        lookups.push([host, ipVersion]);
        return options.resolve?.() ?? Promise.resolve(["127.0.0.1"]);
      },
    }
  );
  if (!outcome) {
    throw new Error("no check ran");
  }
  return { lookups, outcome };
}

const resolvedIn = (...ranges: string[]) => ({
  assertions: [{ kind: "resolved_ip" as const, ranges }],
});

describe("the address an HTTP check goes to", () => {
  test("a monitor that asks for no IP version and no resolved IP leaves the name to the platform", async () => {
    const { port } = server();
    const { lookups, outcome } = await check({
      url: `http://127.0.0.1:${port}/`,
    });
    expect(outcome.check.result).toBe("up");
    expect(lookups).toEqual([]);
  });

  test("an IP version goes to an address of that version, on every hop, still asking for each host by name", async () => {
    const { asked, port } = server();
    const { lookups, outcome } = await check({
      ipVersion: 4,
      url: `http://web.test:${port}/moved`,
    });
    expect(outcome.check.result).toBe("up");
    expect(lookups).toEqual([
      ["web.test", 4],
      ["other.test", 4],
    ]);
    expect(asked).toEqual([
      `web.test:${port}/moved`,
      `other.test:${port}/there`,
    ]);
  });

  test("a resolved IP in one of the ranges passes, and one outside them fails with the address", async () => {
    const { port } = server();
    const url = `http://web.test:${port}/`;
    const inside = await check({
      ...resolvedIn("10.0.0.0/8", "127.0.0.1"),
      url,
    });
    expect(inside.outcome.check.result).toBe("up");
    const outside = await check({ ...resolvedIn("10.0.0.0/8", "::1"), url });
    expect(outside.outcome.detail?.params).toEqual({
      expected: "10.0.0.0/8, ::1",
      observed: "127.0.0.1",
      reason: "assertion_failed",
    });
  });

  test("the live bundle resolves the name: localhost kept to IPv4 is 127.0.0.1", async () => {
    const { port } = server();
    const outcome = await runCheck(
      {
        config: {
          assertions: [{ kind: "resolved_ip", ranges: ["127.0.0.0/8"] }],
          captureMode: "off",
          followRedirects: true,
          ignoreTlsErrors: false,
          ipVersion: 4,
          method: "GET",
          type: "http",
          url: `http://localhost:${port}/`,
        },
        degradedMs: undefined,
        id: "m1",
        retries: 0,
        timeoutMs: 2000,
      },
      liveIo()
    );
    expect(outcome?.check.result).toBe("up");
  });

  test("a name with no address of the version is a failed DNS lookup of the name", async () => {
    const { outcome } = await check(
      { ipVersion: 6, url: "http://web.test/" },
      {
        resolve: () =>
          Promise.reject(
            Object.assign(new Error("none"), { code: "ENOTFOUND" })
          ),
      }
    );
    expect(outcome.detail?.params).toEqual({
      host: "web.test",
      reason: "dns_failed",
    });
  });

  test("a resolver that never answers times out with the check", async () => {
    const { outcome } = await check(
      { ipVersion: 4, url: "http://web.test/" },
      { resolve: () => new Promise(() => undefined), timeoutMs: 50 }
    );
    expect(outcome.check.reason).toBe(reasons.timeout);
  });

  test("over https the certificate is verified for the name, never for the address", async () => {
    const [cert, key] = await Promise.all(
      ["cert", "key"].map((name) =>
        Bun.file(`${fixtures}/tls-${name}.pem`).text()
      )
    );
    const { port } = server({ cert: cert ?? "", key: key ?? "" });
    const ask = (host: string) =>
      check({
        caCertificates: cert,
        ipVersion: 4,
        url: `https://${host}:${port}/`,
      });
    // The certificate names localhost and 127.0.0.1.
    expect((await ask("localhost")).outcome.check.result).toBe("up");
    expect((await ask("web.test")).outcome.check.reason).toBe(
      reasons.certificate_invalid
    );
  });

  test("a proxy resolves the name itself: the request names the host, and the resolved IP is not known", async () => {
    const proxy = startProxy();
    cleanups.push(proxy.stop, setProxyEnvironment({ HTTP_PROXY: proxy.url }));
    const { lookups, outcome } = await check({
      ...resolvedIn("0.0.0.0/0"),
      ipVersion: 4,
      url: "http://web.test:8080/",
    });
    expect(lookups).toEqual([]);
    expect(proxy.requests.map((request) => request.line)).toEqual([
      "GET http://web.test:8080/ HTTP/1.1",
    ]);
    expect(outcome.detail?.params).toMatchObject({ observed: "" });
  });

  test("a name NO_PROXY exempts stays direct once it is an address", async () => {
    const { port } = server();
    const proxy = startProxy();
    cleanups.push(
      proxy.stop,
      setProxyEnvironment({ HTTP_PROXY: proxy.url, NO_PROXY: "web.test" })
    );
    const { outcome } = await check({
      ...resolvedIn("127.0.0.0/8"),
      url: `http://web.test:${port}/`,
    });
    expect(outcome.check.result).toBe("up");
    expect(proxy.requests).toEqual([]);
  });
});

describe("which address of a name a check uses", () => {
  /** Healthy servers on these addresses and one port, each answering after `delayMs`; records each request as `<ip> <method> <body>`. */
  function servers(ips: readonly string[], delayMs: number) {
    const got: string[] = [];
    let port = 0;
    for (const ip of ips) {
      const running = Bun.serve({
        fetch: async (request) => {
          if (byName(request)) {
            got.push(`${ip} ${request.method} ${await request.text()}`.trim());
          }
          await Bun.sleep(delayMs);
          return new Response("ok");
        },
        hostname: ip,
        port,
      });
      port = Number(running.port);
      cleanups.push(() => running.stop(true));
    }
    return { got, port };
  }

  /** A listener that accepts and never answers. */
  function silent(hostname: string, port: number) {
    const listening = Bun.listen({
      hostname,
      port,
      socket: { data: () => undefined },
    });
    cleanups.push(() => listening.stop(true));
  }

  /** A clock that moves only as a connection that never opens uses up its time; answers the times given. */
  function neverOpening(...unreachable: readonly string[]) {
    let at = Date.now();
    const shares: number[] = [];
    const open: Opens = (ip, _port, withinMs) => {
      shares.push(withinMs);
      if (!unreachable.includes(ip)) {
        return Promise.resolve(true);
      }
      at += withinMs;
      return Promise.resolve(false);
    };
    return { now: () => at, opens: open, shares };
  }

  /** One check of `web.test` resolved to `ips`, timed. */
  async function timed(
    ips: readonly string[],
    port: number,
    {
      method,
      timeoutMs = 4000,
      ...io
    }: {
      method?: "GET" | "POST";
      now?: () => number;
      opens?: Opens;
      timeoutMs?: number;
    } = {}
  ) {
    const began = performance.now();
    const { outcome } = await check(
      {
        ...resolvedIn("127.0.0.0/8"),
        ...(method === "POST" && { body: "order", method: "POST" }),
        url: `http://web.test:${port}/`,
      },
      {
        ...io,
        resolve: () => Promise.resolve(ips),
        timeoutMs,
      }
    );
    const tookMs = performance.now() - began;
    // The addresses share one timeout: a second one would take the check to twice its length.
    expect(tookMs).toBeLessThan(2 * timeoutMs);
    return outcome;
  }

  const hosts = (n: number) =>
    Array.from({ length: n }, (_, index) => `127.0.0.${index + 1}`);

  test("healthy addresses slower than their share: a GET or a POST is up, on the first, sent once", async () => {
    const timeoutMs = 8000;
    const cases = [1, 2, 5, 8].flatMap((count) =>
      (["GET", "POST"] as const).map((method) => ({ count, method }))
    );
    // At once, so the slowest case is the whole wait: just over half the timeout.
    const seen = await Promise.all(
      cases.map(async ({ count, method }) => {
        const share = count === 1 ? 0 : timeoutMs / count;
        const { got, port } = servers(hosts(count), share + 100);
        const outcome = await timed(hosts(count), port, {
          method,
          timeoutMs,
        });
        return { count, got, method, result: outcome.check.result };
      })
    );
    expect(seen).toEqual(
      cases.map(({ count, method }) => ({
        count,
        got: [method === "GET" ? "127.0.0.1 GET" : "127.0.0.1 POST order"],
        method,
        result: "up",
      }))
    );
  }, 20_000);

  test("a first address that refuses the connection gives way to the next", async () => {
    const { got, port } = servers(["127.0.0.2"], 0);
    const outcome = await timed(["127.0.0.20", "127.0.0.2"], port, {
      method: "POST",
    });
    expect(outcome.check.result).toBe("up");
    expect(got).toEqual(["127.0.0.2 POST order"]);
  });

  test("a first address that never opens has its share, and its wait is no response time", async () => {
    const { got, port } = servers(["127.0.0.2"], 0);
    const { shares, ...io } = neverOpening("127.0.0.20");
    const outcome = await timed(["127.0.0.20", "127.0.0.2"], port, {
      ...io,
      timeoutMs: 3000,
    });
    expect(outcome.check.result).toBe("up");
    expect(shares).toEqual([1500]);
    expect(outcome.check.responseMs).toBe(0);
    expect(got).toEqual(["127.0.0.2 GET"]);
  });

  test("each address but the last has an equal share of the time left to open", async () => {
    const { got, port } = servers(["127.0.0.2"], 0);
    const { shares, ...io } = neverOpening("127.0.0.20", "127.0.0.21");
    const ips = ["127.0.0.20", "127.0.0.21", "127.0.0.2", "127.0.0.22"];
    const outcome = await timed(ips, port, { ...io, timeoutMs: 4000 });
    expect(outcome.check.result).toBe("up");
    expect(got).toEqual(["127.0.0.2 GET"]);
    // A quarter of the timeout, then a third of what is left, then a half.
    expect(shares).toEqual([1000, 1000, 1000]);
  });

  test("a test connection that has not opened by its limit answers no", async () => {
    const began = performance.now();
    // An address reserved for documentation: nothing answers it.
    expect(await opens("192.0.2.1", 80, 100)).toBe(false);
    // The system's own limit is minutes.
    expect(performance.now() - began).toBeLessThan(3000);
  });

  test("no address has more than two seconds to open, however long the timeout", async () => {
    const limits: number[] = [];
    const { got, port } = servers(["127.0.0.2"], 0);
    await check(
      { ...resolvedIn("127.0.0.0/8"), url: `http://web.test:${port}/` },
      {
        opens: (_ip, _port, withinMs) => {
          limits.push(withinMs);
          return Promise.resolve(false);
        },
        resolve: () => Promise.resolve(["127.0.0.20", "127.0.0.2"]),
        timeoutMs: 10_000,
      }
    );
    expect(limits).toEqual([2000]);
    expect(got).toEqual(["127.0.0.2 GET"]);
  });

  test("the connection is tested on the URL's port, or its scheme's", async () => {
    const ports: number[] = [];
    const closed: Opens = (_ip, at) => {
      ports.push(at);
      return Promise.resolve(false);
    };
    for (const url of ["http://web.test/", "https://web.test/"]) {
      // biome-ignore lint/performance/noAwaitInLoops: one check after another
      await check(
        { ...resolvedIn("127.0.0.0/8"), url },
        {
          opens: closed,
          resolve: () => Promise.resolve(["127.0.0.20", "127.0.0.21"]),
          timeoutMs: 500,
        }
      );
    }
    expect(ports).toEqual([80, 443]);
  });

  test("without a way to test a connection, the first address is the one", async () => {
    const { got, port } = servers(["127.0.0.1", "127.0.0.2"], 0);
    const outcome = await runHttpCheck(
      {
        config: {
          ...resolvedIn("127.0.0.0/8"),
          captureMode: "off",
          followRedirects: true,
          ignoreTlsErrors: false,
          method: "GET",
          type: "http",
          url: `http://web.test:${port}/`,
        },
        id: "m1",
        retries: 0,
        timeoutMs: 1000,
      },
      {
        fetch,
        now: Date.now,
        resolveAddress: () => Promise.resolve(["127.0.0.1", "127.0.0.2"]),
        sleep: Bun.sleep,
      }
    );
    expect(outcome.check.result).toBe("up");
    expect(got).toEqual(["127.0.0.1 GET"]);
  });

  test("a first address that accepts and says nothing ends the check as a timeout, the next never asked", async () => {
    const { got, port } = servers(["127.0.0.2"], 0);
    silent("127.0.0.3", port);
    const outcome = await timed(["127.0.0.3", "127.0.0.2"], port, {
      method: "POST",
      timeoutMs: 1000,
    });
    expect(outcome.check.reason).toBe(reasons.timeout);
    expect(got).toEqual([]);
  });

  test("when no address opens, the last one's own failure is the check's", async () => {
    const { port } = servers(["127.0.0.2"], 0);
    const outcome = await timed(["127.0.0.20", "127.0.0.21"], port);
    expect(outcome.check.reason).toBe(reasons.connection_refused);
  });

  test("a monitor with no IP version and no resolved IP opens no connection to choose", async () => {
    const { port } = servers(["127.0.0.1"], 0);
    let opened = 0;
    const { outcome } = await check(
      { url: `http://127.0.0.1:${port}/` },
      {
        opens: (...args) => {
          opened += 1;
          return opens(...args);
        },
      }
    );
    expect(outcome.check.result).toBe("up");
    expect(opened).toBe(0);
  });
});

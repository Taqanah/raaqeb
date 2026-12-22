import { afterAll, describe, expect, test } from "bun:test";
import { monitorConfigSchema } from "@/shared/schemas/monitor.ts";
import { reasonName } from "@/shared/schemas/reason.ts";
import { liveIo } from "./io.ts";
import { runCheck } from "./run.ts";
import { runWebSocketCheck } from "./websocket.ts";

/** A real WebSocket server on a free loopback port: `/echo` answers each message, `/hello` greets on open, `/quiet` never sends, `/bye` closes on open, `/binary` greets in bytes, `/bytes` in bytes that are no text, and any other path refuses the handshake with 401. */
const server = Bun.serve({
  fetch(request, self) {
    const { pathname } = new URL(request.url);
    if (
      ["/echo", "/hello", "/quiet", "/bye", "/binary", "/bytes"].includes(
        pathname
      ) &&
      self.upgrade(request, { data: pathname })
    ) {
      return;
    }
    return new Response("sign in first", { status: 401 });
  },
  hostname: "127.0.0.1",
  port: 0,
  websocket: {
    data: "",
    message(socket, message) {
      if (socket.data === "/echo") {
        socket.send(`echo:${message}`);
      }
    },
    open(socket) {
      if (socket.data === "/hello") {
        socket.send('{"status":"ready"}');
      } else if (socket.data === "/binary") {
        socket.send(new TextEncoder().encode("ready in bytes"));
      } else if (socket.data === "/bytes") {
        socket.send(Uint8Array.of(0x24, 0x01, 0xff));
      } else if (socket.data === "/bye") {
        socket.close(4001, "going away");
      }
    },
  },
});
afterAll(() => server.stop(true));

/** One check of a WebSocket monitor at the server's `path`, with no retry. */
async function check(
  path: string,
  fields: { expected?: string; send?: string } = {},
  timeoutMs = 2000
) {
  const config = monitorConfigSchema.parse({
    ...fields,
    type: "websocket",
    url: path.startsWith("ws") ? path : `ws://127.0.0.1:${server.port}${path}`,
  });
  const outcome = await runCheck(
    { config, degradedMs: undefined, id: "m1", retries: 0, timeoutMs },
    liveIo()
  );
  if (!outcome) {
    throw new Error("a WebSocket monitor has a check to run");
  }
  return {
    params: outcome.detail?.params,
    reason: reasonName(outcome.check.reason),
    result: outcome.check.result,
    statusCode: outcome.check.statusCode,
  };
}

describe("one WebSocket check against a real server", () => {
  test("a connection that opens is up when the monitor sends nothing and expects nothing", async () => {
    expect(await check("/quiet")).toEqual({
      params: undefined,
      reason: "ok",
      result: "up",
      statusCode: undefined,
    });
  });

  test("the message is sent and a reply that contains the expected value is up", async () => {
    const outcome = await check("/echo", {
      expected: "echo:are you there",
      send: "are you there",
    });
    expect(outcome.result).toBe("up");
  });

  test("a backslash in the message: sent as typed, since a message reads no escapes", async () => {
    const send = String.raw`{"line":"a\n\x41"}`;
    expect(await check("/echo", { expected: send, send })).toMatchObject({
      result: "up",
    });
    expect(await check("/echo", { expected: "none", send })).toMatchObject({
      params: { observed: `echo:${send}` },
    });
  });

  test("a message in bytes that are no text: shown with escapes, as TCP and UDP show a reply", async () => {
    expect(await check("/bytes", { expected: "ready" })).toMatchObject({
      params: { observed: String.raw`$\x01\xff`, reason: "assertion_failed" },
      result: "down",
    });
    expect((await check("/bytes", { expected: "$" })).result).toBe("up");
  });

  test("a message with no expected value is up on any reply and down when none comes", async () => {
    expect((await check("/echo", { send: "ping" })).result).toBe("up");
    expect(await check("/quiet", { send: "ping" }, 1000)).toMatchObject({
      params: { reason: "timeout", timeoutMs: 1000 },
      result: "down",
    });
  });

  test("the first message the server sends is judged without sending one", async () => {
    expect((await check("/hello", { expected: '"ready"' })).result).toBe("up");
  });

  test("a binary first message is read as text", async () => {
    const outcome = await check("/binary", { expected: "ready in bytes" });
    expect(outcome.result).toBe("up");
  });

  test("a first message without the expected value is down with both values", async () => {
    expect(await check("/hello", { expected: "draining" })).toEqual({
      params: {
        expected: "draining",
        observed: '{"status":"ready"}',
        reason: "assertion_failed",
      },
      reason: "assertion_failed",
      result: "down",
      statusCode: undefined,
    });
  });

  test("a handshake the server refuses is down with the status it answered", async () => {
    expect(await check("/admin")).toEqual({
      params: { expected: ["101"], observed: 401, reason: "unexpected_status" },
      reason: "unexpected_status",
      result: "down",
      statusCode: 401,
    });
  });

  test("a server that closes before the awaited message is a failed connection", async () => {
    expect(await check("/bye", { expected: "ready" })).toMatchObject({
      params: { code: "ConnectionClosed", reason: "connection_failed" },
      result: "down",
    });
  });

  test("a port nothing listens on is a refused connection naming the host and port", async () => {
    expect(await check("ws://127.0.0.1:1/")).toMatchObject({
      params: { host: "127.0.0.1", port: 1, reason: "connection_refused" },
      result: "down",
    });
  });

  test("a wss address on a server without TLS is a failed connection", async () => {
    const outcome = await check(`wss://127.0.0.1:${server.port}/echo`);
    expect(outcome).toMatchObject({
      params: { reason: "connection_failed" },
      result: "down",
    });
  });
});

describe("a refused WebSocket connection", () => {
  test("names the scheme's own port when the address has none", async () => {
    const refused = Object.assign(new Error("Failed to connect"), {
      code: "ECONNREFUSED",
    });
    const ports = await Promise.all(
      ["wss://live.example.test/", "ws://live.example.test/"].map(
        async (url) => {
          const outcome = await runWebSocketCheck(
            {
              config: { type: "websocket", url },
              degradedMs: undefined,
              id: "m1",
              retries: 0,
              timeoutMs: 1000,
            },
            {
              askWebSocket: () => Promise.reject(refused),
              now: () => 0,
              sleep: () => Promise.resolve(),
            }
          );
          return outcome.detail?.params;
        }
      )
    );
    expect(ports).toEqual([
      { host: "live.example.test", port: 443, reason: "connection_refused" },
      { host: "live.example.test", port: 80, reason: "connection_refused" },
    ]);
  });
});

describe("a WebSocket monitor's config", () => {
  const parses = (config: Record<string, unknown>) =>
    monitorConfigSchema.safeParse({ type: "websocket", ...config }).success;

  test("takes a ws or wss address and refuses any other, and one that carries a user name or a password", () => {
    expect(parses({ url: "ws://example.test/socket" })).toBe(true);
    expect(parses({ url: "wss://example.test/socket" })).toBe(true);
    expect(parses({ url: "https://example.test/socket" })).toBe(false);
    expect(parses({ url: "wss://user:secret@example.test/" })).toBe(false);
  });

  test("refuses an address with a fragment, which no WebSocket connection can carry", () => {
    expect(parses({ url: "wss://example.test/socket#live" })).toBe(false);
    expect(parses({ url: "wss://example.test/socket#" })).toBe(false);
    expect(parses({ url: "wss://example.test/socket?room=%23live" })).toBe(
      true
    );
  });
});

import { afterAll, describe, expect, test } from "bun:test";
// A gRPC server answers with HTTP/2 trailers, which Bun.serve does not send.
import {
  connect,
  createSecureServer,
  createServer,
  type ServerHttp2Stream,
} from "node:http2";
import { monitorConfigSchema } from "@/shared/schemas/monitor.ts";
import { reasonName } from "@/shared/schemas/reason.ts";
import { type CallGrpc, type GrpcReply, runGrpcCheck } from "./grpc.ts";
import { callGrpc, liveIo } from "./io.ts";
import { runCheck } from "./run.ts";

const fixtures = `${import.meta.dir}/fixtures`;
/** Self-signed, for `localhost` and 127.0.0.1. */
const certificate = await Bun.file(`${fixtures}/tls-cert.pem`).text();
const key = await Bun.file(`${fixtures}/tls-key.pem`).text();

type Server = ReturnType<typeof createServer>;
const bytesPath = /^\/bytes\/(\d+)$/;
const asked: string[] = [];

/** A real gRPC health service: `orders` is serving, `billing` is not, any other named service is unknown to it, and the server as a whole is serving. A path other than the health check's is unimplemented. */
function serveHealth(server: Server): Promise<number> {
  server.on("stream", (stream: ServerHttp2Stream, headers) => {
    const chunks: Uint8Array[] = [];
    stream.on("data", (chunk: Uint8Array) => chunks.push(chunk));
    stream.on("end", () => {
      const service = new TextDecoder().decode(
        Bun.concatArrayBuffers(chunks).slice(7)
      );
      asked.push(service);
      const grpc = { ":status": 200, "content-type": "application/grpc" };
      // `/bytes/<n>` answers a reply of that size, to find the adapter's cap.
      const size = bytesPath.exec(String(headers[":path"]))?.[1];
      if (size !== undefined) {
        stream.respond(grpc, { waitForTrailers: true });
        stream.on("wantTrailers", () =>
          stream.sendTrailers({ "grpc-status": "0" })
        );
        stream.end(new Uint8Array(Number(size)));
        return;
      }
      if (headers[":path"] !== "/grpc.health.v1.Health/Check") {
        stream.respond({ ...grpc, "grpc-status": "12" }, { endStream: true });
        return;
      }
      if (!["", "orders", "billing"].includes(service)) {
        stream.respond(
          { ...grpc, "grpc-message": "unknown service", "grpc-status": "5" },
          { endStream: true }
        );
        return;
      }
      stream.respond(grpc, { waitForTrailers: true });
      stream.on("wantTrailers", () =>
        stream.sendTrailers({ "grpc-status": "0" })
      );
      // One uncompressed message: field 1, SERVING (1) or NOT_SERVING (2).
      stream.end(
        Uint8Array.from([0, 0, 0, 0, 2, 8, service === "billing" ? 2 : 1])
      );
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(typeof address === "object" && address ? address.port : 0);
    });
  });
}

const plain = createServer();
const secure = createSecureServer({ cert: certificate, key });
const plainPort = await serveHealth(plain);
const securePort = await serveHealth(secure);
/** An HTTP/2 server that is no gRPC server: every path is 404. */
const web = createServer((_request, response) => {
  response.writeHead(404).end();
});
const webPort = await new Promise<number>((resolve) => {
  web.listen(0, "127.0.0.1", () => {
    const address = web.address();
    resolve(typeof address === "object" && address ? address.port : 0);
  });
});
/** An HTTP/1.1 server, which answers the HTTP/2 preface with an error page. */
const old = Bun.serve({
  fetch: () => new Response("HTTP/1.1 only"),
  hostname: "127.0.0.1",
  port: 0,
});
afterAll(() => {
  plain.close();
  secure.close();
  web.close();
  old.stop(true);
});

/** One check of a gRPC monitor on the loopback, with no retry; `call` stands in for the live adapter. */
async function check(
  fields: Record<string, unknown>,
  call?: CallGrpc,
  timeoutMs = 2000
) {
  const config = monitorConfigSchema.parse({
    host: "127.0.0.1",
    port: plainPort,
    type: "grpc",
    ...fields,
  });
  const outcome = await runCheck(
    { config, degradedMs: undefined, id: "m1", retries: 0, timeoutMs },
    { ...liveIo(), ...(call && { callGrpc: call }) }
  );
  if (!outcome) {
    throw new Error("a gRPC monitor has a check to run");
  }
  return {
    error: outcome.detail?.error,
    params: outcome.detail?.params,
    reason: reasonName(outcome.check.reason),
    result: outcome.check.result,
    statusCode: outcome.check.statusCode,
  };
}

describe("one gRPC check against a real health service, in plain HTTP/2", () => {
  test("a server that is serving is up, asked about the server as a whole", async () => {
    asked.length = 0;
    expect(await check({})).toEqual({
      error: undefined,
      params: undefined,
      reason: "ok",
      result: "up",
      statusCode: undefined,
    });
    expect(asked).toEqual([""]);
  });

  test("a named service that is serving is up, asked about by its name", async () => {
    asked.length = 0;
    expect((await check({ service: "orders" })).result).toBe("up");
    expect(asked).toEqual(["orders"]);
  });

  test("a service that is not serving is down with the status it answered", async () => {
    expect(await check({ service: "billing" })).toMatchObject({
      params: {
        expected: "SERVING",
        observed: "NOT_SERVING",
        reason: "assertion_failed",
      },
      result: "down",
    });
  });

  test("a service the server does not know is down with the gRPC status and its message", async () => {
    expect(await check({ service: "shipping" })).toEqual({
      error: "gRPC status 5 NOT_FOUND: unknown service",
      params: { expected: ["0"], observed: 5, reason: "unexpected_status" },
      reason: "unexpected_status",
      result: "down",
      statusCode: undefined,
    });
  });

  test("an HTTP/2 server that is no gRPC server is down with its HTTP status", async () => {
    expect(await check({ port: webPort })).toMatchObject({
      params: { expected: ["200"], observed: 404, reason: "unexpected_status" },
      result: "down",
      statusCode: 404,
    });
  });

  test("a server that speaks HTTP/1.1 is a failed connection with the platform's code", async () => {
    expect(await check({ port: old.port })).toMatchObject({
      params: { code: "ERR_HTTP2_ERROR", reason: "connection_failed" },
      result: "down",
    });
  });

  test("a server that speaks TLS, asked in plain, is a failed connection", async () => {
    expect(await check({ port: securePort })).toMatchObject({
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

describe("one gRPC check over TLS", () => {
  test("a certificate no well-known authority signed is invalid", async () => {
    expect(await check({ port: securePort, tls: true })).toMatchObject({
      params: {
        code: "DEPTH_ZERO_SELF_SIGNED_CERT",
        reason: "certificate_invalid",
      },
      result: "down",
    });
  });

  test("a server whose certificate verifies is up", async () => {
    // The live adapter, on a connection that trusts the test's own certificate as its CA.
    const trusting: CallGrpc = (call) =>
      callGrpc(call, () =>
        Promise.resolve({
          connect: ((authority: string) =>
            connect(authority, { ca: certificate })) as typeof connect,
        })
      );
    const outcome = await check({ port: securePort, tls: true }, trusting);
    expect(outcome).toMatchObject({ reason: "ok", result: "up" });
  });

  test("a plain server, asked over TLS, is a failed connection", async () => {
    expect(await check({ port: plainPort, tls: true })).toMatchObject({
      params: { reason: "connection_failed" },
      result: "down",
    });
  });
});

describe("the live gRPC call", () => {
  const sized = (bytes: number) =>
    callGrpc({
      authority: `http://127.0.0.1:${plainPort}`,
      body: new Uint8Array(5),
      path: `/bytes/${bytes}`,
      timeoutMs: 2000,
    });

  test("takes a reply of 4096 bytes and refuses one byte more", async () => {
    expect((await sized(4096)).body.byteLength).toBe(4096);
    await expect(sized(4097)).rejects.toThrow("the gRPC reply is past its cap");
  });
});

describe("an error a gRPC call meets", () => {
  test("is unknown unless the platform's code says the port spoke another protocol", async () => {
    const reasonOf = async (code: string | undefined) => {
      const outcome = await runGrpcCheck(
        {
          config: { host: "api.example.test", port: 443, type: "grpc" },
          degradedMs: undefined,
          id: "m1",
          retries: 0,
          timeoutMs: 1000,
        },
        {
          callGrpc: () =>
            Promise.reject(Object.assign(new Error("boom"), { code })),
          now: () => 0,
          sleep: () => Promise.resolve(),
        }
      );
      return outcome.detail?.params;
    };
    expect(await reasonOf(undefined)).toEqual({ reason: "unknown" });
    expect(await reasonOf("ERR_SOMETHING_ELSE")).toEqual({ reason: "unknown" });
    expect(await reasonOf("ERR_SSL_WRONG_VERSION_NUMBER")).toEqual({
      code: "ERR_SSL_WRONG_VERSION_NUMBER",
      reason: "connection_failed",
    });
  });
});

describe("how a gRPC reply is judged", () => {
  const ok: GrpcReply = {
    body: Uint8Array.from([0, 0, 0, 0, 2, 8, 1]),
    grpcMessage: undefined,
    grpcStatus: 0,
    httpStatus: 200,
  };
  /** The reason of one check whose call answers `reply`, and the call it made. */
  async function judged(reply: Partial<GrpcReply>, service?: string) {
    const calls: Parameters<CallGrpc>[0][] = [];
    const outcome = await runGrpcCheck(
      {
        config: { host: "2001:db8::1", port: 50_051, service, type: "grpc" },
        degradedMs: undefined,
        id: "m1",
        retries: 0,
        timeoutMs: 1000,
      },
      {
        callGrpc: (call) => {
          calls.push(call);
          return Promise.resolve({ ...ok, ...reply });
        },
        now: () => 0,
        sleep: () => Promise.resolve(),
      }
    );
    return {
      call: calls[0],
      error: outcome.detail?.error,
      observed:
        outcome.detail?.params.reason === "assertion_failed"
          ? outcome.detail.params.observed
          : undefined,
      reason: reasonName(outcome.check.reason),
    };
  }

  test("the request names the service as a protobuf string, framed as one uncompressed message, to the bracketed IPv6 address", async () => {
    const { call } = await judged({}, "a.B");
    expect(call).toEqual({
      authority: "http://[2001:db8::1]:50051",
      body: Uint8Array.from([0, 0, 0, 0, 5, 0x0a, 3, 0x61, 0x2e, 0x42]),
      path: "/grpc.health.v1.Health/Check",
      timeoutMs: 1000,
    });
    const whole = await judged({});
    expect(whole.call?.body).toEqual(Uint8Array.from([0, 0, 0, 0, 0]));
  });

  test("an empty reply message is the default status, UNKNOWN, and each other status reads by its name", async () => {
    const empty = Uint8Array.from([0, 0, 0, 0, 0]);
    expect(await judged({ body: empty })).toMatchObject({
      observed: "UNKNOWN",
      reason: "assertion_failed",
    });
    const unknownService = Uint8Array.from([0, 0, 0, 0, 2, 8, 3]);
    expect((await judged({ body: unknownService })).observed).toBe(
      "SERVICE_UNKNOWN"
    );
  });

  test("a reply that is compressed, cut short or another message is no health reply", async () => {
    for (const body of [
      Uint8Array.from([1, 0, 0, 0, 2, 8, 1]),
      Uint8Array.from([0, 0, 0]),
      Uint8Array.from([0, 0, 0, 0, 2, 0x12, 1]),
      Uint8Array.from([0, 0, 0, 0, 2, 8, 9]),
    ]) {
      // biome-ignore lint/performance/noAwaitInLoops: four small cases, one after another
      expect(await judged({ body })).toMatchObject({
        observed: "not a health reply",
        reason: "assertion_failed",
      });
    }
  });

  test("the error names the gRPC status, and adds the server's message only when it sent one", async () => {
    // Python's own health service answers NOT_FOUND with no message.
    expect((await judged({ grpcStatus: 5 })).error).toBe(
      "gRPC status 5 NOT_FOUND"
    );
    expect((await judged({ grpcMessage: "", grpcStatus: 5 })).error).toBe(
      "gRPC status 5 NOT_FOUND"
    );
    expect(
      (await judged({ grpcMessage: "no such thing", grpcStatus: 99 })).error
    ).toBe("gRPC status 99: no such thing");
  });

  test("an answer with no gRPC status is an unknown error", async () => {
    expect((await judged({ grpcStatus: undefined })).reason).toBe("unknown");
  });
});

describe("a gRPC monitor's config", () => {
  const parses = (config: Record<string, unknown>) =>
    monitorConfigSchema.safeParse({
      host: "api.example.test",
      port: 50_051,
      type: "grpc",
      ...config,
    }).success;

  test("takes a service name as a proto file writes it, up to 120 characters", () => {
    expect(parses({ service: "shop.v1.Orders" })).toBe(true);
    expect(parses({ service: "a".repeat(120) })).toBe(true);
    expect(parses({ service: "a".repeat(121) })).toBe(false);
    expect(parses({ service: "shop/Orders" })).toBe(false);
    expect(parses({ service: "طلبات" })).toBe(false);
  });
});

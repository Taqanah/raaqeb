/**
 * The gRPC check: `grpc.health.v1.Health/Check`, the gRPC health checking protocol, answers SERVING
 * for the server or for the service the monitor names. The request and the reply are one small
 * protobuf message each, written and read here by hand.
 */
import { addressOf } from "@/shared/domain/monitors.ts";
import { errorMaxLength } from "@/shared/schemas/check.ts";
import type { GrpcConfig } from "@/shared/schemas/monitor.ts";
import {
  type AttemptIo,
  checkOf,
  failed,
  up,
  type Verdict,
} from "./attempts.ts";
import { codeOf, reasonForError } from "./errors.ts";

/** One unary call as the adapter makes it: `body` is the framed request. */
export interface GrpcCall {
  /** `http://host:port` for plain HTTP/2, `https://` for TLS. */
  readonly authority: string;
  readonly body: Uint8Array;
  readonly path: string;
  readonly timeoutMs: number;
}

/** What the server answered: the HTTP status, the gRPC status and message of its trailers (or of its headers, when it answered with nothing else), and the framed reply. */
export interface GrpcReply {
  readonly body: Uint8Array;
  readonly grpcMessage: string | undefined;
  readonly grpcStatus: number | undefined;
  readonly httpStatus: number;
}

/** Makes one call over a fresh HTTP/2 connection; rejects with the runtime error, a connection that ended with no answer among them, or a `TimeoutError`. */
export type CallGrpc = (call: GrpcCall) => Promise<GrpcReply>;

/** The I/O a gRPC check borrows; tests hand in fakes. */
export interface GrpcIo extends AttemptIo {
  readonly callGrpc: CallGrpc;
}

const healthCheckPath = "/grpc.health.v1.Health/Check";

/** `HealthCheckResponse.ServingStatus`, by its number. */
const servingStatuses = [
  "UNKNOWN",
  "SERVING",
  "NOT_SERVING",
  "SERVICE_UNKNOWN",
];

/** The gRPC status codes, by their number, as the failure's error text names them. */
const grpcStatuses = [
  "OK",
  "CANCELLED",
  "UNKNOWN",
  "INVALID_ARGUMENT",
  "DEADLINE_EXCEEDED",
  "NOT_FOUND",
  "ALREADY_EXISTS",
  "PERMISSION_DENIED",
  "RESOURCE_EXHAUSTED",
  "FAILED_PRECONDITION",
  "ABORTED",
  "OUT_OF_RANGE",
  "UNIMPLEMENTED",
  "INTERNAL",
  "UNAVAILABLE",
  "DATA_LOSS",
  "UNAUTHENTICATED",
];

/** A gRPC message on the wire: one byte that says it is not compressed, its length in four, then the message. */
function framed(message: Uint8Array): Uint8Array {
  const frame = new Uint8Array(5 + message.byteLength);
  new DataView(frame.buffer).setUint32(1, message.byteLength);
  frame.set(message, 5);
  return frame;
}

/** `HealthCheckRequest { string service = 1; }`: field 1 as a length and the name, or nothing for the server as a whole. The schema keeps the name under 128 bytes, so its length is one byte. */
function healthCheckRequest(service: string | undefined): Uint8Array {
  if (service === undefined) {
    return new Uint8Array(0);
  }
  const name = new TextEncoder().encode(service);
  return Uint8Array.from([0x0a, name.byteLength, ...name]);
}

/** The serving status of a framed `HealthCheckResponse { ServingStatus status = 1; }`: field 1 as a varint, absent when it is 0. Nothing for a reply that is not one uncompressed message of that shape. */
function servingStatusOf(body: Uint8Array): string | undefined {
  if (body.byteLength < 5 || body[0] !== 0) {
    return;
  }
  const length = new DataView(body.buffer, body.byteOffset).getUint32(1);
  if (length === 0) {
    return servingStatuses[0];
  }
  return body[5] === 0x08 ? servingStatuses[body[6] ?? -1] : undefined;
}

export const runGrpcCheck = checkOf<GrpcConfig, GrpcIo>(
  async ({ config: { host, port, service, tls }, timeoutMs }, io) =>
    judged(
      await io.callGrpc({
        authority: `${tls ? "https" : "http"}://${addressOf(host, port)}`,
        body: framed(healthCheckRequest(service)),
        path: healthCheckPath,
        timeoutMs,
      })
    ),
  (error, { config, timeoutMs }) => {
    const mapped = reasonForError(error, { ...config, timeoutMs });
    const code = codeOf(error);
    // The connection opened and did not speak HTTP/2, or TLS, as asked: the platform's code says which.
    return mapped.reason === "unknown" &&
      code !== undefined &&
      protocolCode.test(code)
      ? failed({ code, reason: "connection_failed" }, mapped.error)
      : mapped;
  }
);

const protocolCode = /^ERR_(HTTP2|SSL)_/;

/** Down for an HTTP status that is not 200, a gRPC status that is not OK, then a serving status that is not SERVING. */
function judged(reply: GrpcReply): Verdict {
  const { grpcStatus, httpStatus } = reply;
  if (httpStatus !== 200) {
    return {
      ...failed({
        expected: ["200"],
        observed: httpStatus,
        reason: "unexpected_status",
      }),
      statusCode: httpStatus,
    };
  }
  if (grpcStatus === undefined) {
    return failed(
      { reason: "unknown" },
      "the server answered without a gRPC status"
    );
  }
  if (grpcStatus !== 0) {
    const name = grpcStatuses[grpcStatus];
    const status = name ? `${grpcStatus} ${name}` : String(grpcStatus);
    return failed(
      { expected: ["0"], observed: grpcStatus, reason: "unexpected_status" },
      // The server's message when it sent one: Python's health service sends none.
      [`gRPC status ${status}`, reply.grpcMessage]
        .filter(Boolean)
        .join(": ")
        .slice(0, errorMaxLength)
    );
  }
  const serving = servingStatusOf(reply.body);
  return serving === "SERVING"
    ? up
    : failed({
        expected: "SERVING",
        observed: serving ?? "not a health reply",
        reason: "assertion_failed",
      });
}

/**
 * The gRPC check (CONTEXT.md "Check", "Check type"; gRPC): the host and
 * port answer `grpc.health.v1.Health/Check`, the gRPC health checking
 * protocol, with SERVING for the server or for the service the monitor
 * names. The request and the reply are one small protobuf message each,
 * written and read here by hand. One call is one check with its retries and
 * the degraded threshold over the time to the reply. It does no I/O beyond
 * the injected `callGrpc`, takes `now` and `sleep` as parameters, and never
 * throws. A gRPC check keeps no capture.
 */
import { addressOf } from "@/shared/domain/monitors.ts";
import type { CheckOutcome } from "@/shared/schemas/check.ts";
import { errorMaxLength } from "@/shared/schemas/check.ts";
import type { GrpcConfig, Monitor } from "@/shared/schemas/monitor.ts";
import { type Attempt, type AttemptIo, runAttempts } from "./attempts.ts";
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

/** What the gRPC check needs of a monitor. */
export type GrpcMonitor = Pick<
  Monitor,
  "id" | "timeoutMs" | "retries" | "degradedMs"
> & { readonly config: GrpcConfig };

/** Runs one check of the monitor now: attempts until one succeeds or the retries are spent. */
export function runGrpcCheck(
  monitor: GrpcMonitor,
  io: GrpcIo
): Promise<CheckOutcome> {
  return runAttempts(monitor, io, () => attemptOnce(monitor, io));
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

/** One call made and its reply judged, or the error it met. */
async function attemptOnce(monitor: GrpcMonitor, io: GrpcIo): Promise<Attempt> {
  const { host, port, service, tls } = monitor.config;
  const { timeoutMs } = monitor;
  const start = io.now();
  const elapsed = () => Math.min(io.now() - start, timeoutMs);
  const failed = (
    attempt: Pick<Attempt, "error" | "params" | "reason" | "statusCode">
  ): Attempt => ({ ...attempt, responseMs: elapsed(), succeeded: false });
  try {
    const reply = await io.callGrpc({
      authority: `${tls ? "https" : "http"}://${addressOf(host, port)}`,
      body: framed(healthCheckRequest(service)),
      path: healthCheckPath,
      timeoutMs,
    });
    return (
      judged(reply, failed) ?? {
        params: { reason: "ok" },
        reason: "ok",
        responseMs: elapsed(),
        succeeded: true,
      }
    );
  } catch (error) {
    const mapped = reasonForError(error, { host, port, timeoutMs });
    const code = codeOf(error);
    // The connection opened and did not speak HTTP/2, or TLS, as asked: the platform's code says which.
    return failed(
      mapped.reason === "unknown" &&
        code !== undefined &&
        protocolCode.test(code)
        ? {
            error: mapped.error,
            params: { code, reason: "connection_failed" },
            reason: "connection_failed",
          }
        : mapped
    );
  }
}

const protocolCode = /^ERR_(HTTP2|SSL)_/;

/** Why the reply fails the check, or nothing: an HTTP status that is not 200, a gRPC status that is not OK, then a serving status that is not SERVING. */
function judged(
  reply: GrpcReply,
  failed: (
    attempt: Pick<Attempt, "error" | "params" | "reason" | "statusCode">
  ) => Attempt
): Attempt | undefined {
  const { grpcStatus, httpStatus } = reply;
  if (httpStatus !== 200) {
    return failed({
      params: {
        expected: ["200"],
        observed: httpStatus,
        reason: "unexpected_status",
      },
      reason: "unexpected_status",
      statusCode: httpStatus,
    });
  }
  if (grpcStatus === undefined) {
    return failed({
      error: "the server answered without a gRPC status",
      params: { reason: "unknown" },
      reason: "unknown",
    });
  }
  if (grpcStatus !== 0) {
    const name = grpcStatuses[grpcStatus];
    const status = name ? `${grpcStatus} ${name}` : String(grpcStatus);
    return failed({
      // The server's message when it sent one: Python's health service sends none.
      error: [`gRPC status ${status}`, reply.grpcMessage]
        .filter(Boolean)
        .join(": ")
        .slice(0, errorMaxLength),
      params: {
        expected: ["0"],
        observed: grpcStatus,
        reason: "unexpected_status",
      },
      reason: "unexpected_status",
    });
  }
  const serving = servingStatusOf(reply.body);
  if (serving === "SERVING") {
    return;
  }
  return failed({
    params: {
      expected: "SERVING",
      observed: serving ?? "not a health reply",
      reason: "assertion_failed",
    },
    reason: "assertion_failed",
  });
}

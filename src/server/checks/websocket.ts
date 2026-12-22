/**
 * The WebSocket check (CONTEXT.md "Check", "Check type"; WebSocket): the
 * address accepts a WebSocket connection and, when the monitor sends a
 * message or names an expected value, the first message the server sends
 * arrives and contains that value. One call is one check with its retries
 * and the degraded threshold over the time to the open connection or to
 * that message. It does no I/O beyond the injected `askWebSocket`, takes
 * `now` and `sleep` as parameters, and never throws. A WebSocket check
 * keeps no capture.
 */
import type { CheckOutcome } from "@/shared/schemas/check.ts";
import type { Monitor, WebSocketConfig } from "@/shared/schemas/monitor.ts";
import { type Attempt, type AttemptIo, runAttempts } from "./attempts.ts";
import { reasonForError, statusOf } from "./errors.ts";
import { textOf, unexpectedReply } from "./exchange.ts";

/** One connection as the adapter opens it; `awaitReply` says the check waits for the server's first message. */
export interface WebSocketAsk {
  readonly awaitReply: boolean;
  readonly send: string | undefined;
  readonly timeoutMs: number;
  readonly url: string;
}

/** Opens the connection, sends the message when there is one, and answers the first message the server sends as its frame came, or nothing when the check waits for none; rejects with the runtime error, which carries the HTTP `status` of a handshake the server refused. */
export type AskWebSocket = (
  ask: WebSocketAsk
) => Promise<string | Uint8Array | undefined>;

/** A message as it is shown: a text frame as it is, a binary one as TCP and UDP show a reply. */
export const shownMessage = (reply: string | Uint8Array | undefined): string =>
  typeof reply === "object" ? textOf(reply) : (reply ?? "");

/** The I/O a WebSocket check borrows; tests hand in fakes. */
export interface WebSocketIo extends AttemptIo {
  readonly askWebSocket: AskWebSocket;
}

/** What the WebSocket check needs of a monitor. */
export type WebSocketMonitor = Pick<
  Monitor,
  "id" | "timeoutMs" | "retries" | "degradedMs"
> & { readonly config: WebSocketConfig };

/** Runs one check of the monitor now: attempts until one succeeds or the retries are spent. */
export function runWebSocketCheck(
  monitor: WebSocketMonitor,
  io: WebSocketIo
): Promise<CheckOutcome> {
  return runAttempts(monitor, io, () => attemptOnce(monitor, io));
}

/** One connection opened, asked and judged, or the error it met. */
async function attemptOnce(
  monitor: WebSocketMonitor,
  io: WebSocketIo
): Promise<Attempt> {
  const { expected, send, url } = monitor.config;
  const { timeoutMs } = monitor;
  const start = io.now();
  const elapsed = () => Math.min(io.now() - start, timeoutMs);
  try {
    const reply = await io.askWebSocket({
      awaitReply: send !== undefined || expected !== undefined,
      send,
      timeoutMs,
      url,
    });
    const text =
      typeof reply === "string" ? reply : new TextDecoder().decode(reply);
    if (expected !== undefined && !text.includes(expected)) {
      return {
        ...unexpectedReply(expected, shownMessage(reply)),
        responseMs: elapsed(),
      };
    }
    return {
      params: { reason: "ok" },
      reason: "ok",
      responseMs: elapsed(),
      succeeded: true,
    };
  } catch (error) {
    const status = statusOf(error);
    const { hostname, port, protocol } = new URL(url);
    const mapped = reasonForError(error, {
      host: hostname,
      port: Number(port) || (protocol === "wss:" ? 443 : 80),
      timeoutMs,
    });
    return {
      ...mapped,
      // The server answered the handshake with HTTP and no upgrade: its status is the reason.
      ...(status !== undefined && {
        params: {
          expected: ["101"],
          observed: status,
          reason: "unexpected_status",
        },
        reason: "unexpected_status",
        statusCode: status,
      }),
      responseMs: elapsed(),
      succeeded: false,
    };
  }
}

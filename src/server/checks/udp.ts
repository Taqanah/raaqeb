/**
 * The UDP check (CONTEXT.md "Check", "Check type"; UDP): the check sends
 * one datagram to the host and port, and the first datagram that comes
 * back arrives and, when the monitor names an expected value, contains it.
 * UDP has no connection, so a reply is the only proof of a service: a
 * service that never answers cannot be watched this way. One call is one
 * check with its retries and the degraded threshold over the time to the
 * reply. It does no I/O beyond the injected `askUdp`, takes `now` and
 * `sleep` as parameters, and never throws. A UDP check keeps no capture.
 */
import type { CheckOutcome } from "@/shared/schemas/check.ts";
import type { Monitor, UdpConfig } from "@/shared/schemas/monitor.ts";
import { type Attempt, type AttemptIo, runAttempts } from "./attempts.ts";
import { reasonForError } from "./errors.ts";
import { bytesOf, textOf, unexpectedReply } from "./exchange.ts";

/** One datagram to send, and how long to wait for one back. */
export interface UdpAsk {
  readonly host: string;
  readonly port: number;
  readonly send: Uint8Array;
  readonly timeoutMs: number;
}

/** Sends the datagram and answers the first datagram the host and port send back; rejects with the runtime error, a port that answers "unreachable" among them, or a `TimeoutError` when nothing comes back. */
export type AskUdp = (ask: UdpAsk) => Promise<Uint8Array>;

/** The I/O a UDP check borrows; tests hand in fakes. */
export interface UdpIo extends AttemptIo {
  readonly askUdp: AskUdp;
}

/** What the UDP check needs of a monitor. */
export type UdpMonitor = Pick<
  Monitor,
  "id" | "timeoutMs" | "retries" | "degradedMs"
> & { readonly config: UdpConfig };

/** Runs one check of the monitor now: attempts until one succeeds or the retries are spent. */
export function runUdpCheck(
  monitor: UdpMonitor,
  io: UdpIo
): Promise<CheckOutcome> {
  return runAttempts(monitor, io, () => attemptOnce(monitor, io));
}

/** One datagram sent and its reply judged, or the error it met. */
async function attemptOnce(monitor: UdpMonitor, io: UdpIo): Promise<Attempt> {
  const { timeoutMs } = monitor;
  const { expected = "", host, port, send } = monitor.config;
  const start = io.now();
  const elapsed = () => Math.min(io.now() - start, timeoutMs);
  try {
    const reply = await io.askUdp({
      host,
      port,
      send: bytesOf(send),
      timeoutMs,
    });
    if (!Buffer.from(reply).includes(bytesOf(expected))) {
      return {
        ...unexpectedReply(expected, textOf(reply)),
        bytes: reply.byteLength,
        responseMs: elapsed(),
      };
    }
    return {
      bytes: reply.byteLength,
      params: { reason: "ok" },
      reason: "ok",
      responseMs: elapsed(),
      succeeded: true,
    };
  } catch (error) {
    const mapped = reasonForError(error, { host, port, timeoutMs });
    return { ...mapped, responseMs: elapsed(), succeeded: false };
  }
}

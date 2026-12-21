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
import { observedMaxLength } from "@/shared/schemas/reason.ts";
import { type Attempt, type AttemptIo, runAttempts } from "./attempts.ts";
import { reasonForError } from "./errors.ts";

/** One datagram to send, and how long to wait for one back. */
export interface UdpAsk {
  readonly host: string;
  readonly payload: Uint8Array;
  readonly port: number;
  readonly timeoutMs: number;
}

/** Sends the payload and answers the first datagram the host and port send back; rejects with the runtime error, a port that answers "unreachable" among them, or a `TimeoutError` when nothing comes back. */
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

const whitespace = /\s+/g;

/** Hex as written, `1b 00` or `1B00`, as one lower-case run of digit pairs. */
function hexOf(written: string): string {
  return written.replace(whitespace, "").toLowerCase();
}

/** The bytes a payload stands for: the hex pairs, or the text as UTF-8. */
function bytesOf(config: UdpConfig): Uint8Array {
  return config.encoding === "hex"
    ? Uint8Array.fromHex(hexOf(config.payload))
    : new TextEncoder().encode(config.payload);
}

/** A reply as the monitor's values are written: lower-case hex, or UTF-8 text. */
export function replyText(config: UdpConfig, reply: Uint8Array): string {
  return config.encoding === "hex"
    ? reply.toHex()
    : new TextDecoder().decode(reply);
}

/** Whether the reply contains the expected value: text anywhere, hex only where a byte starts. */
function contains(config: UdpConfig, reply: string, expected: string): boolean {
  if (config.encoding !== "hex") {
    return reply.includes(expected);
  }
  const bytes = hexOf(expected);
  for (
    let at = reply.indexOf(bytes);
    at !== -1;
    at = reply.indexOf(bytes, at + 1)
  ) {
    if (at % 2 === 0) {
      return true;
    }
  }
  return false;
}

/** One datagram sent and its reply judged, or the error it met. */
async function attemptOnce(monitor: UdpMonitor, io: UdpIo): Promise<Attempt> {
  const { config, timeoutMs } = monitor;
  const { expected, host, port } = config;
  const start = io.now();
  const elapsed = () => Math.min(io.now() - start, timeoutMs);
  try {
    const reply = await io.askUdp({
      host,
      payload: bytesOf(config),
      port,
      timeoutMs,
    });
    const observed = replyText(config, reply);
    if (expected !== undefined && !contains(config, observed, expected)) {
      return {
        bytes: reply.byteLength,
        params: {
          expected,
          observed: observed.slice(0, observedMaxLength),
          reason: "assertion_failed",
        },
        reason: "assertion_failed",
        responseMs: elapsed(),
        succeeded: false,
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

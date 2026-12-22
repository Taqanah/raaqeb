/**
 * The TCP check: the port accepts a connection, over TLS when asked, and the
 * reply's first KB holds the text when one is named. No I/O beyond `connect`;
 * never throws, every runtime error is a reason.
 */
import type { CheckOutcome } from "@/shared/schemas/check.ts";
import type {
  IpVersion,
  Monitor,
  TcpConfig,
} from "@/shared/schemas/monitor.ts";
import { observedMaxLength } from "@/shared/schemas/reason.ts";
import { type Attempt, type AttemptIo, runAttempts } from "./attempts.ts";
import { reasonForError } from "./errors.ts";

/** What a connection attempt needs; `timeoutMs` bounds the attempt and is reported as a timeout. */
export interface ConnectTarget {
  readonly host: string;
  readonly ipVersion?: IpVersion | undefined;
  readonly port: number;
  /** A text the reply's first KB must hold before the connection resolves. */
  readonly replyContains?: Uint8Array | undefined;
  /** Written once connected. */
  readonly send?: Uint8Array | undefined;
  readonly timeoutMs: number;
  readonly tls?: boolean | undefined;
}

/** The server answered, and what it said does not hold the text looked for. */
export class ReplyError extends Error {
  readonly reply: string;
  constructor(reply: string) {
    super("the reply does not hold the text");
    this.reply = reply;
  }
}

/** Opens a connection and closes it again; resolves once the connection is open, and the reply asked for has come, with the address it reached, which "test now" shows; rejects with the runtime error, or a `ReplyError` when the server answered something else. */
export type Connect = (target: ConnectTarget) => Promise<string>;

/** The I/O a TCP check borrows; tests hand in fakes. */
export interface TcpIo extends AttemptIo {
  readonly connect: Connect;
}

/** What the TCP check needs of a monitor. */
export type TcpMonitor = Pick<
  Monitor,
  "id" | "timeoutMs" | "retries" | "degradedMs"
> & { readonly config: TcpConfig };

/** Runs one check of the monitor now: attempts until one succeeds or the retries are spent. */
export function runTcpCheck(
  monitor: TcpMonitor,
  io: TcpIo
): Promise<CheckOutcome> {
  return runAttempts(monitor, io, () => attemptOnce(monitor, io));
}

const escapes = /\\(?:x([\dA-Fa-f]{2})|([0nrt\\]))/g;
const escaped: Partial<Record<string, number>> = {
  "0": 0,
  "\\": 0x5c,
  n: 0x0a,
  r: 0x0d,
  t: 0x09,
};

/** The bytes a typed text stands for: UTF-8, with `\r`, `\n`, `\t`, `\0`, `\\` and `\x00` as the byte each names. */
export function sentBytes(typed: string): Uint8Array {
  const encoder = new TextEncoder();
  const parts: Uint8Array[] = [];
  let from = 0;
  for (const match of typed.matchAll(escapes)) {
    const [whole, hex, letter = ""] = match;
    parts.push(
      encoder.encode(typed.slice(from, match.index)),
      Uint8Array.of(hex ? Number.parseInt(hex, 16) : (escaped[letter] ?? 0))
    );
    from = match.index + whole.length;
  }
  parts.push(encoder.encode(typed.slice(from)));
  return new Uint8Array(Bun.concatArrayBuffers(parts));
}

/** One connection opened and closed, or the error it met. */
async function attemptOnce(monitor: TcpMonitor, io: TcpIo): Promise<Attempt> {
  const { host, ipVersion, port, replyContains, send, tls } = monitor.config;
  const target = {
    host,
    ipVersion,
    port,
    // The text looked for reads the same escapes as the bytes sent, and is looked for as bytes.
    replyContains:
      replyContains === undefined ? undefined : sentBytes(replyContains),
    send: send === undefined ? undefined : sentBytes(send),
    timeoutMs: monitor.timeoutMs,
    tls,
  };
  const start = io.now();
  const elapsed = () => Math.min(io.now() - start, monitor.timeoutMs);
  try {
    await io.connect(target);
    return {
      error: undefined,
      params: { reason: "ok" },
      reason: "ok",
      responseMs: elapsed(),
      succeeded: true,
    };
  } catch (error) {
    if (error instanceof ReplyError) {
      return {
        params: {
          expected: (replyContains ?? "").slice(0, observedMaxLength),
          observed: error.reply.slice(0, observedMaxLength),
          reason: "assertion_failed",
        },
        reason: "assertion_failed",
        responseMs: elapsed(),
        succeeded: false,
      };
    }
    const mapped = reasonForError(error, target);
    return { ...mapped, responseMs: elapsed(), succeeded: false };
  }
}

/**
 * The UDP check: the first datagram that comes back for the one sent contains the expected value,
 * when there is one. UDP has no connection, so a service that never answers cannot be watched.
 */
import type { UdpConfig } from "@/shared/schemas/monitor.ts";
import { type AttemptIo, checkOf, up } from "./attempts.ts";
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

export const runUdpCheck = checkOf<UdpConfig, UdpIo>(
  async ({ config, timeoutMs }, io) => {
    const { expected = "", host, port, send } = config;
    const reply = await io.askUdp({
      host,
      port,
      send: bytesOf(send),
      timeoutMs,
    });
    return {
      ...(Buffer.from(reply).includes(bytesOf(expected))
        ? up
        : unexpectedReply(expected, textOf(reply))),
      bytes: reply.byteLength,
    };
  },
  (error, { config, timeoutMs }) =>
    reasonForError(error, { ...config, timeoutMs })
);

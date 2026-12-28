/**
 * The TCP check: the port accepts a connection, plain, over TLS or after STARTTLS, with a
 * certificate that passes, and a reply comes when the monitor sends something or expects a value.
 */
import type {
  IpVersion,
  StartTlsProtocol,
  TcpConfig,
} from "@/shared/schemas/monitor.ts";
import { type AttemptIo, checkOf, type MonitorOf, up } from "./attempts.ts";
import { certificateError, type TlsHandshake } from "./certificate.ts";
import { reasonForError } from "./errors.ts";
import { bytesOf, textOf, unexpectedReply } from "./exchange.ts";

/** What a connection attempt needs; `timeoutMs` bounds the attempt and is reported as a timeout. */
export interface ConnectTarget {
  /** What the reply's first KB must contain before the connection resolves, any reply when it is empty; absent, the check reads nothing. */
  readonly expected?: Uint8Array | undefined;
  readonly host: string;
  readonly ipVersion?: IpVersion | undefined;
  readonly port: number;
  /** Written once connected. */
  readonly send?: Uint8Array | undefined;
  readonly timeoutMs: number;
  /** Absent, the connection is plain. */
  readonly tls?:
    | {
        /** Why the certificate is refused, as the error to reject with, or nothing; asked once the handshake completes, before anything is sent. */
        readonly refuses: (handshake: TlsHandshake) => unknown;
        /** The protocol asked to upgrade a plain connection first. */
        readonly startTls?: StartTlsProtocol | undefined;
      }
    | undefined;
}

/** The server answered, and what it said does not contain the expected value. */
export class ReplyError extends Error {
  readonly reply: Uint8Array;
  constructor(reply: Uint8Array) {
    super("the reply does not contain the expected value");
    this.reply = reply;
  }
}

/** Opens a connection and closes it again; resolves once the connection is open, and the reply asked for has come, with the address it reached, which "test now" shows; rejects with the runtime error, or a `ReplyError` when the server answered something else. */
export type Connect = (target: ConnectTarget) => Promise<string>;

/** The I/O a TCP check borrows; tests hand in fakes. */
export interface TcpIo extends AttemptIo {
  readonly connect: Connect;
}

export type TcpMonitor = MonitorOf<TcpConfig>;

export const runTcpCheck = checkOf<TcpConfig, TcpIo>(
  async ({ config, timeoutMs }, io) => {
    const { expected, host, ipVersion, port, send } = config;
    await io.connect({
      // What is sent asks for a reply, whatever the reply is.
      expected:
        send === undefined && expected === undefined
          ? undefined
          : bytesOf(expected ?? ""),
      host,
      ipVersion,
      port,
      send: send === undefined ? undefined : bytesOf(send),
      timeoutMs,
      tls: config.tls
        ? {
            refuses: (handshake) =>
              certificateError(handshake, config.trustAnyIssuer, io.now()),
            startTls: config.startTls,
          }
        : undefined,
    });
    return up;
  },
  (error, { config, timeoutMs }) =>
    error instanceof ReplyError
      ? unexpectedReply(config.expected ?? "", textOf(error.reply))
      : reasonForError(error, { ...config, timeoutMs })
);

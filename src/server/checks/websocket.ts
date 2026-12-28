/**
 * The WebSocket check: the address accepts a WebSocket connection and, when the monitor sends a
 * message or names an expected value, the server's first message arrives and contains that value.
 */
import type { WebSocketConfig } from "@/shared/schemas/monitor.ts";
import { type AttemptIo, checkOf, failed, up } from "./attempts.ts";
import { reasonForError, statusOf, urlTarget } from "./errors.ts";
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

export const runWebSocketCheck = checkOf<WebSocketConfig, WebSocketIo>(
  async ({ config, timeoutMs }, io) => {
    const { expected, send, url } = config;
    const reply = await io.askWebSocket({
      awaitReply: send !== undefined || expected !== undefined,
      send,
      timeoutMs,
      url,
    });
    const text =
      typeof reply === "string" ? reply : new TextDecoder().decode(reply);
    return expected === undefined || text.includes(expected)
      ? up
      : unexpectedReply(expected, shownMessage(reply));
  },
  (error, { config, timeoutMs }) => {
    const mapped = reasonForError(error, urlTarget(config.url, timeoutMs));
    const status = statusOf(error);
    // The server answered the handshake with HTTP and no upgrade: its status is the reason.
    return status === undefined
      ? mapped
      : {
          ...failed(
            {
              expected: ["101"],
              observed: status,
              reason: "unexpected_status",
            },
            mapped.error
          ),
          statusCode: status,
        };
  }
);

/**
 * What a TLS monitor says on a plain connection before the handshake
 * (STARTTLS): the SMTP, IMAP and LDAP exchange that asks the server to
 * upgrade, and how each server's answer reads. Pure: the adapter feeds a
 * dialogue the bytes the server sent and does what it answers.
 */
import type { StartTlsProtocol } from "@/shared/schemas/monitor.ts";

/** What comes next after the bytes read so far: send this and read on, start the handshake, read on, or give up with the server's own words. */
export type StartTlsStep =
  | { readonly send: string }
  | { readonly upgrade: true }
  | { readonly wait: true }
  | { readonly refused: string };

export interface StartTlsDialogue {
  /** What the client says before the server has said anything; nothing for a protocol whose server greets first. */
  readonly opening: Uint8Array | undefined;
  /** Takes the bytes the server just sent. */
  readonly read: (data: Uint8Array) => StartTlsStep;
}

/** The code of the error a refused STARTTLS rejects with. */
export const startTlsRefusedCode = "STARTTLS_REFUSED";

/** A server whose answer never ends, or states a length past this, is cut off here; a real one answers in a few hundred bytes. */
const answerLengthMax = 16_384;

const wait: StartTlsStep = { wait: true };
const upgrade: StartTlsStep = { upgrade: true };

/** One exchange of a line protocol: the line that ends the server's answer, whether that line accepts, and what the client sends next (nothing before the handshake). */
interface Exchange {
  readonly accepted: RegExp;
  readonly ends: RegExp;
  readonly send?: string;
}

/** A reply's last line carries its code and a space; a line of a longer reply carries a hyphen (RFC 5321 section 4.2.1). */
const smtpReplyEnd = /^\d{3}(?: |$)/;
const smtp: readonly Exchange[] = [
  { accepted: /^220/, ends: smtpReplyEnd, send: "EHLO localhost\r\n" },
  { accepted: /^250/, ends: smtpReplyEnd, send: "STARTTLS\r\n" },
  { accepted: /^220/, ends: smtpReplyEnd },
];

/** The greeting is untagged, the answer carries the command's tag (RFC 9051 section 6.2.1). */
const imap: readonly Exchange[] = [
  { accepted: /^\* OK/i, ends: /^\* /, send: "a1 STARTTLS\r\n" },
  { accepted: /^a1 OK/i, ends: /^a1 / },
];

function lineDialogue(exchanges: readonly Exchange[]): StartTlsDialogue {
  const decoder = new TextDecoder();
  let text = "";
  let at = 0;
  return {
    opening: undefined,
    read(data) {
      text += decoder.decode(data);
      if (text.length > answerLengthMax) {
        return { refused: "the server's answer did not end" };
      }
      const exchange = exchanges[at];
      const line = text.endsWith("\n")
        ? (text.trimEnd().split("\n").at(-1)?.trimEnd() ?? "")
        : undefined;
      if (!exchange || line === undefined || !exchange.ends.test(line)) {
        return wait;
      }
      text = "";
      at += 1;
      if (!exchange.accepted.test(line)) {
        return { refused: line };
      }
      return exchange.send === undefined ? upgrade : { send: exchange.send };
    },
  };
}

/** The StartTLS extended request, message 1 (RFC 4511 section 4.14.1): its name is the whole of it. */
const ldapStartTls = Uint8Array.from([
  0x30,
  0x1d,
  0x02,
  0x01,
  0x01,
  0x77,
  0x18,
  0x80,
  0x16,
  ...new TextEncoder().encode("1.3.6.1.4.1.1466.20037"),
]);

/** The length octets at `at` (X.690 section 8.1.3), short form or long: how long the contents are and where they start. Nothing while the bytes are short, and `malformed` for a form LDAP never writes. */
function lengthAt(
  bytes: Uint8Array,
  at: number
):
  | { readonly length: number; readonly start: number }
  | "malformed"
  | undefined {
  const first = bytes[at];
  if (first === undefined) {
    return;
  }
  if (first < 0x80) {
    return { length: first, start: at + 1 };
  }
  const octets = first - 0x80;
  if (octets === 0 || octets > 4) {
    return "malformed";
  }
  const start = at + 1 + octets;
  if (bytes.length < start) {
    return;
  }
  let length = 0;
  for (const octet of bytes.subarray(at + 1, start)) {
    length = length * 256 + octet;
  }
  return { length, start };
}

/** The result code of the extended response to message 1: `SEQUENCE { INTEGER 1, [APPLICATION 24] { ENUMERATED code, ... } }`. Nothing until the whole message has arrived, since what follows the code would otherwise land in the handshake; `malformed` for anything else, a message past the cap among them. */
function ldapResultCode(bytes: Uint8Array): number | "malformed" | undefined {
  if (bytes[0] !== undefined && bytes[0] !== 0x30) {
    return "malformed";
  }
  const message = lengthAt(bytes, 1);
  if (message === undefined || message === "malformed") {
    return message;
  }
  if (message.length > answerLengthMax) {
    return "malformed";
  }
  if (bytes.length < message.start + message.length) {
    return;
  }
  const id = message.start;
  const result = lengthAt(bytes, id + 4);
  if (result === undefined || result === "malformed") {
    return "malformed";
  }
  const shaped =
    bytes[id] === 0x02 &&
    bytes[id + 1] === 0x01 &&
    bytes[id + 2] === 0x01 &&
    bytes[id + 3] === 0x78 &&
    bytes[result.start] === 0x0a &&
    bytes[result.start + 1] === 0x01;
  return shaped ? (bytes[result.start + 2] ?? "malformed") : "malformed";
}

function ldapDialogue(): StartTlsDialogue {
  const chunks: Uint8Array[] = [];
  return {
    opening: ldapStartTls,
    read(data) {
      chunks.push(data);
      // The message states its own length, and one past the cap is refused, so the wait is bounded.
      const code = ldapResultCode(
        Bun.concatArrayBuffers(chunks, Number.POSITIVE_INFINITY, true)
      );
      if (code === 0) {
        return upgrade;
      }
      if (code === undefined) {
        return wait;
      }
      return {
        refused:
          code === "malformed"
            ? "the server's answer is not an LDAP extended response"
            : `LDAP result code ${code}`,
      };
    },
  };
}

/** A fresh dialogue for one connection. */
export function startTlsDialogue(protocol: StartTlsProtocol): StartTlsDialogue {
  if (protocol === "ldap") {
    return ldapDialogue();
  }
  return lineDialogue(protocol === "smtp" ? smtp : imap);
}

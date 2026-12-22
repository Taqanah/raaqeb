/**
 * `send` and `expected` as an operator writes them: text, with an escape for a byte no character
 * writes. A reply is shown in the same writing, so what a failed check observed can be typed back.
 */
import { byteOf, escapeOf, escapes } from "@/shared/domain/escapes.ts";
import { observedMaxLength } from "@/shared/schemas/reason.ts";
import type { Attempt } from "./attempts.ts";

/** The bytes a written text stands for: UTF-8, with each escape as its byte. */
export function bytesOf(written: string): Uint8Array {
  // One character for each byte, so an escape may name any byte.
  const bytes = Buffer.from(written)
    .toString("latin1")
    .replace(escapes, (_, hex?: string, letter?: string) =>
      String.fromCharCode(byteOf(hex, letter))
    );
  return Buffer.from(bytes, "latin1");
}

/** A run of bytes that may be one UTF-8 character past ASCII, or one byte that is not printable ASCII. */
const unprintable =
  /[\xc2-\xdf][\x80-\xbf]|[\xe0-\xef][\x80-\xbf]{2}|[\xf0-\xf4][\x80-\xbf]{3}|[^\x20-\x5b\x5d-\x7e]/g;
/** A character shown as its bytes: one nobody can see, one that starts an escape, or the mark of bytes that are not UTF-8. */
const unseen = /[\p{C}\\\ufffd]/u;

/** The bytes as text that `bytesOf` reads back: each UTF-8 character as it is, and an escape for every other byte. */
export function textOf(bytes: Uint8Array): string {
  return Buffer.from(bytes)
    .toString("latin1")
    .replace(unprintable, (run) => {
      const character = Buffer.from(run, "latin1").toString();
      return unseen.test(character)
        ? Array.from(Buffer.from(run, "latin1"), escapeOf).join("")
        : character;
    });
}

/** One character as it is shown: an escape, or a character of one or two code units. */
const shown = /\\x[\da-f]{2}|\\.|./gsu;

/** An observed reply cut as a reason keeps it, never inside an escape or a character. */
export function cutReply(reply: string): string {
  let kept = "";
  for (const [character] of reply
    .slice(0, observedMaxLength + 4)
    .matchAll(shown)) {
    if (kept.length + character.length > observedMaxLength) {
      break;
    }
    kept += character;
  }
  return kept;
}

/** The failed attempt of a reply without the expected value, both cut as a reason keeps them. */
export function unexpectedReply(
  expected: string,
  observed: string
): Pick<Attempt, "params" | "reason" | "succeeded"> {
  return {
    params: {
      expected,
      observed: cutReply(observed),
      reason: "assertion_failed",
    },
    reason: "assertion_failed",
    succeeded: false,
  };
}

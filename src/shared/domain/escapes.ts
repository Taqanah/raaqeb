/** The escapes `send` and `expected` are written with, for the bytes no character writes. */

/** The escapes with a letter of their own and the byte each names, place by place; any other byte is `\xHH`. */
const letters = "0nrt\\";
const named = "\0\n\r\t\\";
/** One written escape: its two hex digits, or its letter. */
export const escapes = /\\(?:x([\dA-Fa-f]{2})|([0nrt\\]))/g;

/** The byte an escape names. */
export const byteOf = (
  hex: string | undefined,
  letter: string | undefined
): number =>
  hex === undefined
    ? named.charCodeAt(letters.indexOf(letter ?? ""))
    : Number.parseInt(hex, 16);

export function escapeOf(byte: number): string {
  const letter = letters[named.indexOf(String.fromCharCode(byte))];
  return `\\${letter ?? `x${byte.toString(16).padStart(2, "0")}`}`;
}

/** An escape as it is, a backslash that would start one with the escape after it, or a control character. */
const unescaped = new RegExp(
  String.raw`${escapes.source}|\\(?=\p{Cc})|\p{Cc}`,
  "gu"
);

/** The text with each control character written as its escape, for the same bytes: a form's field drops a real line break. */
export function withEscapes(written: string): string {
  return written.replace(
    unescaped,
    (found, hex: string | undefined, letter: string | undefined) =>
      hex === undefined && letter === undefined
        ? Array.from(new TextEncoder().encode(found), escapeOf).join("")
        : found
  );
}

import { describe, expect, test } from "bun:test";
import { withEscapes } from "@/shared/domain/escapes.ts";
import { bytesOf, textOf, unexpectedReply } from "./exchange.ts";

const control = /\p{Cc}/u;

describe("a reply's bytes as text", () => {
  const cases: readonly [string, Uint8Array, string][] = [
    [
      "text as it is",
      new TextEncoder().encode("220 جاهز é 😀"),
      "220 جاهز é 😀",
    ],
    [
      "a control character by its letter, or in hex",
      Uint8Array.of(0, 0x09, 0x0a, 0x0d, 0x1b, 0x7f),
      String.raw`\0\t\n\r\x1b\x7f`,
    ],
    [
      "a backslash doubled, so it never starts an escape",
      new TextEncoder().encode(String.raw`C:\x41`),
      String.raw`C:\\x41`,
    ],
    [
      "a byte that is no UTF-8 in hex, beside the characters that are",
      Uint8Array.of(0x24, 0xff, 0xc3, 0xa9, 0xe2, 0x80),
      "$\\xffé\\xe2\\x80",
    ],
    [
      "a sequence no character has, byte by byte",
      Uint8Array.of(0xed, 0xa0, 0x80),
      String.raw`\xed\xa0\x80`,
    ],
    [
      "a character nobody can see, by its bytes",
      new TextEncoder().encode("\u200e\u0085"),
      String.raw`\xe2\x80\x8e\xc2\x85`,
    ],
  ];
  for (const [name, bytes, written] of cases) {
    test(name, () => {
      expect(textOf(bytes)).toBe(written);
    });
  }

  test("typed back, it stands for the same bytes, whatever they are", () => {
    const every = Uint8Array.from({ length: 65_536 }, (_, at) =>
      at % 2 ? Math.floor(at / 512) : Math.floor(at / 2) % 256
    );
    expect(bytesOf(textOf(every))).toEqual(Buffer.from(every));
  });
});

describe("a written text with its control characters escaped", () => {
  test("every text of up to five signs: the same bytes, and no control character left", () => {
    const signs = ["\\", "\n", "x", "0", "\u0085"];
    let texts = [""];
    for (let length = 0; length < 5; length += 1) {
      texts = texts.flatMap((text) =>
        ["", ...signs].map((sign) => text + sign)
      );
    }
    for (const text of new Set(texts)) {
      const escaped = withEscapes(text);
      expect(escaped).not.toMatch(control);
      expect(bytesOf(escaped)).toEqual(bytesOf(text));
    }
  });
});

describe("an observed reply cut to 200 characters", () => {
  const observed = (reply: string) => {
    const { params } = unexpectedReply("up", reply);
    return "observed" in params ? params.observed : undefined;
  };

  test.each([
    ["a byte in hex", "\\xff"],
    ["a line break", "\\n"],
    ["an emoji", "😀"],
  ])("%s at the cut: left out whole", (_, last) => {
    for (let over = 1; over < last.length; over += 1) {
      const kept = "a".repeat(200 - last.length + over);
      expect(observed(kept + last)).toBe(kept);
    }
    const whole = "a".repeat(200 - last.length) + last;
    expect(observed(`${whole}more`)).toBe(whole);
  });
});

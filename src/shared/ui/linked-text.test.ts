import { describe, expect, test } from "bun:test";
import { linkPieces } from "./linked-text.tsx";

const links = (text: string) =>
  linkPieces(text).flatMap((piece) => (piece.link ? [piece.text] : []));

describe("the web addresses in a text", () => {
  test("an address that ends a sentence: the punctuation stays outside it", () => {
    expect(links("Read https://wiki.example.com/pay. Then call Sara.")).toEqual(
      ["https://wiki.example.com/pay"]
    );
    expect(links("(see https://wiki.example.com/pay)،")).toEqual([
      "https://wiki.example.com/pay",
    ]);
  });

  test("an address with brackets of its own keeps them", () => {
    expect(links("https://wiki.example.com/Pay_(API)")).toEqual([
      "https://wiki.example.com/Pay_(API)",
    ]);
  });

  test("any scheme but http and https is text", () => {
    expect(links("javascript:alert(1) data:text/html,x ftp://a")).toEqual([]);
  });

  test("the pieces put together are the text, each at its own offset", () => {
    const text = "أعد التشغيل: https://a.test/x, ثم HTTPS://b.test.\nانتهى";
    const pieces = linkPieces(text);
    expect(pieces.map((piece) => piece.text).join("")).toBe(text);
    for (const { at, text: piece } of pieces) {
      expect(text.slice(at, at + piece.length)).toBe(piece);
    }
    expect(new Set(pieces.map(({ at, link }) => `${at}${link}`)).size).toBe(
      pieces.length
    );
  });
});

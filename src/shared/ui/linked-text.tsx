/** Text a person wrote, with its web addresses apart from the words between them. */
import type { ReactNode } from "react";

const urls = /(https?:\/\/\S+)/i;
/** What ends a sentence, not an address; a closing bracket stays while the address opened one. */
const sentenceEnd = /[.,;:!?'"»،؛؟]$/;

/** An address without the punctuation of the sentence around it. */
function trimmed(url: string): string {
  const end = url.at(-1) ?? "";
  const unopened = end === ")" && !url.includes("(");
  return sentenceEnd.test(end) || unopened ? trimmed(url.slice(0, -1)) : url;
}

/** The text cut into its links and what lies between, each with its offset as a stable key. */
export function linkPieces(
  text: string
): { at: number; link: boolean; text: string }[] {
  const out: { at: number; link: boolean; text: string }[] = [];
  const push = (piece: string, link: boolean) => {
    const last = out.at(-1);
    out.push({ at: last ? last.at + last.text.length : 0, link, text: piece });
  };
  // split with a capture group puts each link at an odd position.
  for (const [position, piece] of text.split(urls).entries()) {
    const url = position % 2 === 1 ? trimmed(piece) : "";
    if (url !== "") {
      push(url, true);
    }
    push(piece.slice(url.length), false);
  }
  return out;
}

/** The text as typed, never as markup, its web addresses open in a new tab. */
export function LinkedText({ text }: { readonly text: string }): ReactNode {
  return linkPieces(text).map(({ at, link, text: piece }) =>
    link && URL.canParse(piece) ? (
      <a
        className="break-all font-medium underline underline-offset-4"
        dir="ltr"
        href={piece}
        key={at}
        rel="noopener noreferrer"
        target="_blank"
      >
        {piece}
      </a>
    ) : (
      piece
    )
  );
}

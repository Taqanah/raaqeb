/** A text as a search compares it: no case, and Arabic spelled either way. */

// The alef with or without its hamza or madda, a taa marbuta as haa, an alef maqsura as yaa, no short vowels.
const hamzaAlef = /[أإآ]/g;
const shortVowels = /[\u064B-\u0652]/g;

export function searchable(text: string): string {
  return text
    .toLowerCase()
    .replaceAll("_", " ")
    .replace(hamzaAlef, "ا")
    .replaceAll("ة", "ه")
    .replaceAll("ى", "ي")
    .replace(shortVowels, "");
}

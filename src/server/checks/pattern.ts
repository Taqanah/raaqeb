/**
 * An operator's pattern runs on RE2: a hostile target picks the text, and one JavaScript
 * pattern can hold the process for seconds on it.
 */
import { RE2JS, RE2JSSyntaxException, RE2Set } from "re2js";

const textMax = 8192;

/** The instructions RE2 compiles one monitor's patterns to, together. */
const programMax = 2000;

/** The copies RE2 allows a repeat, those of the repeats inside it included. */
const copiesMax = 1000;

/** Tokens with every repeat written out: a bound on what a compile may build, which is known too late. */
const tokensMax = 4000;

/** Instructions times characters, which is what matching costs. */
const workMax = 2_048_000;

/** The memory RE2 may keep its states in, in bytes; past it RE2 goes on without. */
const statesMemory = 262_144;

// Escapes RE2 reads differently from JavaScript, or in some patterns only: `\12` is a newline
// until the pattern has twelve groups.
const differs = String.raw`\\(?:[1-9]\d*|[pP](?:\{[^}]*\})?|[AEQakz]|c(?![A-Za-z])|[xu]\{[^}]*\}?|u[dD][89A-Fa-f][\dA-Fa-f]{2})`;
const inClass = new RegExp(
  String.raw`(${differs}|\\[bB]|\[:)|\\u[\dA-Fa-f]{4}|\\x[\dA-Fa-f]{2}|\\.|.`,
  "gs"
);

/** A form refused, a named group's opening, a class, a counted repeat's two bounds, or any one escape or character. */
const token = new RegExp(
  String.raw`(${differs}|\(\?(?:<?[=!]|[a-z-]*m[a-z-]*:))|(\(\?<[^>]*>)|\[(?:\\.|[^\]\\])*\]|\{(\d+)(?:,(\d*))?\}|\\.|.`,
  "gs"
);

const ignoresCase = /\(\?s?i/;

/** A class's parts that can span the whole alphabet: `\S`, or a range that ends past ASCII. */
const wideRange = /\\S|-(?:\\[ux]|[^\0-\x7f])/g;

/** Wide ranges one monitor's patterns may hold where case is ignored: RE2 folds each letter by letter, about a millisecond a range, on every compile. */
const wideRangesMax = 30;

/** How many members of a class weigh as one token, and how many where case is ignored: RE2 folds each. */
const membersPerToken = 16;
const foldedPerToken = 4;

/** Why a pattern does not run: the part RE2 does not read as JavaScript does, or none when it is too large. */
export interface PatternRefusal {
  readonly part: string | undefined;
}

type Matcher = (text: string) => boolean;

interface PatternSize {
  readonly tokens: number;
  readonly wideRanges: number;
}

function readClass(text: string, folds: boolean): PatternSize | PatternRefusal {
  const members = [...text.slice(1).matchAll(inClass)];
  const part = members.find(([, each]) => each)?.[1];
  return part === undefined
    ? {
        tokens:
          1 +
          Math.floor(
            members.length / (folds ? foldedPerToken : membersPerToken)
          ),
        wideRanges: folds ? (text.match(wideRange)?.length ?? 0) : 0,
      }
    : { part };
}

/** The size of what RE2 would build, with repeats written out, or the first form the two engines read differently. */
function readPattern(pattern: string): PatternSize | PatternRefusal {
  if (pattern.length > tokensMax) {
    return { part: undefined };
  }
  const folds = ignoresCase.test(pattern);
  let tokens = 0;
  let repeated = 0;
  let wideRanges = 0;
  const groups: number[] = [];
  for (const [text, refused, , least, most] of pattern.matchAll(token)) {
    if (refused !== undefined) {
      return { part: refused.startsWith("(") ? `${refused}…)` : refused };
    }
    if (least !== undefined) {
      tokens += repeated * Math.max(0, Number(most || least) - 1);
      continue;
    }
    repeated = 1;
    if (text.startsWith("[")) {
      const read = readClass(text, folds);
      if ("part" in read) {
        return read;
      }
      repeated = read.tokens;
      wideRanges += read.wideRanges;
    }
    tokens += repeated;
    if (text.startsWith("(")) {
      groups.push(tokens - 1);
    } else if (text === ")") {
      repeated = tokens - (groups.pop() ?? 0);
    }
  }
  return { tokens, wideRanges };
}

/** The pattern with its groups unnamed: a name changes no match, and RE2 refuses one used twice or not in ASCII. */
const unnamed = (pattern: string) =>
  pattern.replace(token, (text: string, _: unknown, named?: string) =>
    named === undefined ? text : "(?:"
  );

export interface Patterns {
  /** What runs each pattern, or why it does not run, in the order given; nothing after the first that does not. */
  readonly each: readonly (Matcher | PatternRefusal)[];
  /** The longest text they are matched against. */
  readonly textMax: number;
}

/** Compiles one monitor's patterns, which share one size. */
export function compilePatterns(patterns: readonly string[]): Patterns {
  const each: (Matcher | PatternRefusal)[] = [];
  let tokens = 0;
  let wideRanges = 0;
  let program = 0;
  const compile = (pattern: string): Matcher | PatternRefusal => {
    const size = readPattern(pattern);
    if ("part" in size) {
      return size;
    }
    tokens += size.tokens;
    wideRanges += size.wideRanges;
    if (tokens > tokensMax || wideRanges > wideRangesMax) {
      return { part: undefined };
    }
    try {
      const set = new RE2Set(RE2Set.UNANCHORED, 0, statesMemory);
      // Read as JavaScript first, so `.` and `\s` keep the meaning they had.
      set.add(RE2JS.translateRegExp(new RegExp(unnamed(pattern))));
      set.compile();
      const built = set.prog.numInst();
      if (program + built > programMax) {
        return { part: undefined };
      }
      program += built;
      return (text) => set.match(text).length > 0;
    } catch (error) {
      const part =
        error instanceof RE2JSSyntaxException ? error.getPattern() : pattern;
      return {
        part: size.tokens > copiesMax ? undefined : (part ?? pattern),
      };
    }
  };
  for (const pattern of patterns) {
    const compiled = compile(pattern);
    each.push(compiled);
    if (typeof compiled !== "function") {
      break;
    }
  }
  return {
    each,
    textMax: Math.min(textMax, Math.floor(workMax / Math.max(program, 1))),
  };
}

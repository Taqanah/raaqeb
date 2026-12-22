/**
 * Refuses a comment too long to read and a test title that cannot be read
 * alone. `comments-and-titles.frozen.txt` holds the hash of each one that was
 * there first; `--shrink`, which `bun run fix` runs, drops those now gone.
 */
import { $ } from "bun";

const maxLines = 3;
const columns = 100;
const maxTitle = 100;

const checked = /^(?:src|scripts|bench|e2e|website)\/.*\.(?:tsx?|css)$/;
const generated = /\.gen\.ts$/;
const testFile = /\.(?:test|spec)\.tsx?$/;
/** A block comment, or the line comments that follow one another; a lint or type directive is neither. */
const comment =
  /^[ \t]*(?:\{?\/\*[\s\S]*?\*\/|\/\/(?! ?(?:biome-|@ts-)).*(?:\n[ \t]*\/\/(?! ?(?:biome-|@ts-)).*)*)/gm;
const marks = /^\s*(?:\{?\/\*+|\/\/+|\*(?!\/))\s?|\s*\*+\/$/g;
const titled =
  /(?:\b(?:test|it)(?:\.(?!describe|step)\w+)*|\))\(\s*(["'`])((?:\\.|(?!\1)[\s\S])*?)\1\s*,/g;
const noSubject = /^(?:is|are|was|were|it|its|that|which|they|and|or|but)\b/i;

export interface Offence {
  readonly line: number;
  readonly text: string;
  readonly why: string;
}

const lineAt = (source: string, index: number) =>
  source.slice(0, index).split("\n").length;

function titleFault(title: string): string | undefined {
  if (title.length > maxTitle) {
    return `a title of ${title.length} characters: name one behaviour in ${maxTitle} or fewer`;
  }
  if (title.includes("; ")) {
    return "a title with a semicolon: split it into one test per behaviour";
  }
  if (noSubject.test(title)) {
    return "a title with no subject: open it with its own noun, as <situation>: <outcome>";
  }
}

/** What the rules refuse in one file, in the order of its lines within each rule. */
export function offences(file: string, source: string): Offence[] {
  const found: Offence[] = [];
  for (const match of source.matchAll(comment)) {
    const lines = match[0]
      .split("\n")
      .map((line) => line.replace(marks, ""))
      .filter(Boolean);
    const text = lines.join(" ");
    const size = Math.max(lines.length, Math.ceil(text.length / columns));
    if (size > maxLines) {
      found.push({
        line: lineAt(source, match.index),
        text,
        why: `a comment of ${size} lines of ${columns} columns: delete it, or keep the one reason in ${maxLines} or fewer`,
      });
    }
  }
  if (testFile.test(file)) {
    for (const match of source.matchAll(titled)) {
      const text = match[2] ?? "";
      const why = titleFault(text);
      if (why) {
        found.push({ line: lineAt(source, match.index), text, why });
      }
    }
  }
  return found;
}

export const hashOf = (text: string) =>
  new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 12);

if (import.meta.main) {
  const root = `${(await $`git rev-parse --show-toplevel`.text()).trim()}/`;
  const list = Bun.file(`${root}scripts/comments-and-titles.frozen.txt`);
  const frozen = (await list.text()).split("\n").filter(Boolean);
  const listing =
    await $`git -C ${root} ls-files -co --exclude-standard`.text();
  const files = listing
    .split("\n")
    .filter((file) => checked.test(file) && !generated.test(file));
  const present = new Set<string>();
  const fresh: string[] = [];
  await Promise.all(
    files.map(async (file) => {
      const source = Bun.file(`${root}${file}`);
      if (!(await source.exists())) {
        return; // deleted, and not yet committed
      }
      const found = offences(file, await source.text());
      for (const { line, text, why } of found) {
        const hash = hashOf(text);
        present.add(hash);
        if (!frozen.includes(hash)) {
          fresh.push(`${file}:${line}  ${why}`);
        }
      }
    })
  );
  if (Bun.argv.includes("--shrink")) {
    const kept = frozen.filter((hash) => present.has(hash));
    if (kept.length < frozen.length) {
      await Bun.write(list, `${kept.join("\n")}\n`);
    }
  } else if (fresh.length > 0) {
    console.error(fresh.toSorted((a, b) => a.localeCompare(b)).join("\n"));
    process.exit(1);
  }
}

import { describe, expect, test } from "bun:test";
import { $ } from "bun";
import { hashOf, offences } from "./comments-and-titles.ts";

const whys = (file: string, source: string) =>
  offences(file, source).map(({ line, why }) => `${line} ${why.split(":")[0]}`);
const titleWhys = (title: string) =>
  whys("src/a.test.ts", `test(${JSON.stringify(title)}, () => {});`);

describe("a comment", () => {
  test("a comment of three lines passes, a fourth line is refused at its first line", () => {
    expect(whys("src/a.ts", "// a\n// b\n// c\nrun();")).toEqual([]);
    expect(whys("src/a.ts", "run();\n// a\n// b\n// c\n// d")).toEqual([
      "2 a comment of 4 lines of 100 columns",
    ]);
  });

  test("a block comment is measured without its marks", () => {
    expect(whys("src/a.ts", "/**\n * a\n * b\n * c\n */")).toEqual([]);
    expect(whys("src/a.tsx", "{/* a\n b\n c\n d */}")).toHaveLength(1);
  });

  test("one long line counts as the lines it wraps to", () => {
    expect(whys("src/a.ts", `// ${"x".repeat(300)}`)).toEqual([]);
    expect(whys("src/a.ts", `// ${"x".repeat(301)}`)).toEqual([
      "1 a comment of 4 lines of 100 columns",
    ]);
  });

  test("two comments with code or a lint directive between them are measured apart", () => {
    const three = "// a\n// b\n// c";
    expect(whys("src/a.ts", `${three}\nrun();\n${three}`)).toEqual([]);
    expect(whys("src/a.ts", `${three}\n// biome-ignore x: y\n// d`)).toEqual(
      []
    );
  });
});

describe("a test title", () => {
  test("a title of 100 characters passes, one more is refused", () => {
    expect(titleWhys("x".repeat(100))).toEqual([]);
    expect(titleWhys("x".repeat(101))).toEqual(["1 a title of 101 characters"]);
  });

  test("a title that opens without a subject or holds two sentences is refused", () => {
    expect(titleWhys("is the page's own when it has one")).toEqual([
      "1 a title with no subject",
    ]);
    expect(titleWhys("a held one waits; a free one runs")).toEqual([
      "1 a title with a semicolon",
    ]);
    expect(titleWhys("issued tokens: expire after an hour")).toEqual([]);
  });

  test("a title after a table of cases is read, a describe's and other code's are not", () => {
    const call = `(${JSON.stringify("is x")}, () => {});`;
    expect(whys("src/a.test.ts", `test.each([1])${call}`)).toHaveLength(1);
    expect(whys("e2e/a.spec.ts", `test.describe${call}`)).toEqual([]);
    expect(whys("src/a.ts", `test${call}`)).toEqual([]);
  });
});

test("a frozen offence passes the command, a new one fails it, and --shrink only removes", async () => {
  const root = (await $`mktemp -d`.text()).trim();
  const list = `${root}/scripts/comments-and-titles.frozen.txt`;
  const run = (...args: string[]) =>
    Bun.spawnSync(
      ["bun", `${import.meta.dir}/comments-and-titles.ts`, ...args],
      { cwd: root }
    );
  try {
    await $`git init -q ${root}`;
    await Bun.write(`${root}/src/a.ts`, "// a\n// b\n// c\n// d\n");
    await Bun.write(list, `${hashOf("a b c d")}\n${hashOf("gone")}\n`);
    expect(run().exitCode).toBe(0);

    await Bun.write(`${root}/src/b.ts`, "// e\n// f\n// g\n// h\n");
    const refused = run();
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr.toString()).toStartWith("src/b.ts:1  a comment of 4");

    expect(run("--shrink").exitCode).toBe(0);
    expect(await Bun.file(list).text()).toBe(`${hashOf("a b c d")}\n`);
  } finally {
    await $`rm -rf ${root}`;
  }
});

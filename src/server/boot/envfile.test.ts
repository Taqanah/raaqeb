import { expect, test } from "bun:test";
import { envFileValues } from "./envfile.ts";

const file = [
  "# boot settings",
  "PLAIN=/var/lib/raaqeb",
  "PASSWORD=postgres://raaqeb:ab\\$cd@db.test/raaqeb",
  'QUOTED="two words" # why',
  "SINGLE='a # b'",
  "export EXPORTED=1",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the file's own syntax
  "BRACED=${PLAIN}/data",
  "BARE=$PLAIN",
  "FROM_SHELL=$SHELL_ONE/x",
  // biome-ignore lint/suspicious/noTemplateCurlyInString: the file's own syntax
  "MISSING=a${NOWHERE}b",
  "HELD=file",
  "EMPTY=",
  "EQUALS=a=b=c",
  "SPACED = 1",
].join("\n");
const shell = { HELD: "shell", SHELL_ONE: "/bin/one" };

test.each([
  ["lines ended as Linux does", file],
  ["lines ended as Windows does", file.replaceAll("\n", "\r\n")],
])(
  "a .env file with %s: every value reads as Bun's own loading gives it",
  async (_, text) => {
    const dir = (await Bun.$`mktemp -d`.text()).trim();
    await Bun.write(`${dir}/.env`, text);
    const code = "process.stdout.write(JSON.stringify(process.env))";
    const loaded: Record<string, string> =
      await Bun.$`${process.execPath} -e ${code}`
        .cwd(dir)
        .env({ ...shell, PATH: Bun.env.PATH ?? "" })
        .json();
    await Bun.$`rm -rf ${dir}`;
    const ours: Record<string, string> = {
      ...shell,
      ...envFileValues(text, shell),
    };
    expect(ours.PASSWORD).toBe("postgres://raaqeb:ab$cd@db.test/raaqeb");
    for (const [name, value] of Object.entries(ours)) {
      expect(`${name}=${loaded[name]}`).toBe(`${name}=${value}`);
    }
    expect(Object.keys(ours)).toHaveLength(14);
  }
);

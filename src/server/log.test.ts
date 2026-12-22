import { describe, expect, test } from "bun:test";
import { loggedPath, reasonOf } from "./log.ts";

/** Runs a snippet against the log module in a child so both streams can be read whole. */
async function run(
  snippet: string
): Promise<{ stdout: string; stderr: string }> {
  const child = Bun.spawn(
    [
      "bun",
      "-e",
      `import { info, error } from "./src/server/log.ts"; ${snippet}`,
    ],
    { cwd: `${import.meta.dir}/../..`, stderr: "pipe", stdout: "pipe" }
  );
  const [stdout, stderr] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  await child.exited;
  return { stderr, stdout };
}

describe("the logging convention", () => {
  test("an event is one plain line on standard output and an error one on standard error, each named by the program", async () => {
    expect(
      await run('info("listening"); error("no server build found")')
    ).toEqual({
      stderr: "raaqeb: no server build found\n",
      stdout: "raaqeb: listening\n",
    });
  });

  test("a line holding line breaks, as an error's message may, is still one line", async () => {
    expect(await run('info("a\\n  b"); error("c\\r\\n\\nd")')).toEqual({
      stderr: "raaqeb: c d\n",
      stdout: "raaqeb: a b\n",
    });
  });

  test("a control character, an ANSI escape or a Unicode line separator in a line cannot rewrite the terminal or split the line", async () => {
    expect(
      await run(
        'error("a\\u001b[2Jb\\u0007c\\u0000d\\u007fe\\u0085f"); info("g\\u2028h\\u2029i\\tj")'
      )
    ).toEqual({
      stderr: "raaqeb: a[2Jbcdef\n",
      stdout: "raaqeb: g h ij\n",
    });
  });

  test("a line holding a long run of blanks is written in one pass", () => {
    const child = Bun.spawnSync(
      [
        "bun",
        "-e",
        'import { error } from "./src/server/log.ts"; error("a" + " ".repeat(65536) + "b\\n  c")',
      ],
      { cwd: `${import.meta.dir}/../..` }
    );
    expect(child.stderr.toString()).toBe(`raaqeb: a${" ".repeat(65_536)}b c\n`);
    // Microseconds of the child's own processor time.
    expect(child.resourceUsage.cpuTime.total).toBeLessThan(1_000_000);
  });

  test("lines keep their order within a stream", async () => {
    expect((await run('info("a"); info("b")')).stdout).toBe(
      "raaqeb: a\nraaqeb: b\n"
    );
  });
});

describe("a request's path in a line", () => {
  test("a heartbeat token, the only key to its monitor, is masked", () => {
    expect(
      loggedPath("http://127.0.0.1:3000/api/heartbeat/hb_live_secret?x=1")
    ).toBe("/api/heartbeat/<token>");
  });

  test("an external alert monitor's token is masked as a heartbeat's is", () => {
    expect(loggedPath("http://127.0.0.1:3000/api/webhook/wh_live_secret")).toBe(
      "/api/webhook/<token>"
    );
  });

  test("a failing heartbeat's address is masked the same, its message in the query never logged", () => {
    expect(
      loggedPath(
        "http://127.0.0.1:3000/api/heartbeat/hb_live_secret/fail?message=boom"
      )
    ).toBe("/api/heartbeat/<token>/fail");
  });

  test("a subscription's token is masked on its page, confirm and unsubscribe", () => {
    expect(loggedPath("http://h/subscriptions/sub_secret")).toBe(
      "/subscriptions/<token>"
    );
    expect(loggedPath("http://h/subscriptions/sub_secret/confirm")).toBe(
      "/subscriptions/<token>/confirm"
    );
    expect(loggedPath("http://h/subscriptions/sub_secret/unsubscribe")).toBe(
      "/subscriptions/<token>/unsubscribe"
    );
  });

  test("a password reset token in Better Auth's callback path is masked", () => {
    expect(loggedPath("http://h/api/auth/reset-password/reset_secret")).toBe(
      "/api/auth/reset-password/<token>"
    );
  });

  test("a token is masked whatever the case of the path or the count of its slashes", () => {
    expect(loggedPath("http://h/Api/Heartbeat/hb_secret")).toBe(
      "/Api/Heartbeat/<token>"
    );
    expect(loggedPath("http://h/API/HEARTBEAT/hb_secret")).toBe(
      "/API/HEARTBEAT/<token>"
    );
    expect(loggedPath("http://h//api//heartbeat//hb_secret")).toBe(
      "//api//heartbeat/<token>"
    );
    expect(loggedPath("http://h/Subscriptions/sub_secret/confirm")).toBe(
      "/Subscriptions/<token>/confirm"
    );
    expect(loggedPath("http://h/api/Auth/Reset-Password/reset_secret")).toBe(
      "/api/Auth/Reset-Password/<token>"
    );
  });

  test("a token is masked however the path's words or slashes are escaped", () => {
    expect(loggedPath("http://h/api/%68eartbeat/hb_secret")).toBe(
      "/api/heartbeat/<token>"
    );
    expect(loggedPath("http://h/api/heartbeat%2Fhb_secret/fail")).toBe(
      "/api/heartbeat/<token>/fail"
    );
    expect(loggedPath("http://h/%73ubscriptions/sub_secret/confirm")).toBe(
      "/subscriptions/<token>/confirm"
    );
    expect(loggedPath("http://h/api/auth/%72eset-password/reset_secret")).toBe(
      "/api/auth/reset-password/<token>"
    );
    expect(
      loggedPath("http://h/api%2fAuth%2F%52eset-Password/reset_secret")
    ).toBe("/api/Auth/Reset-Password/<token>");
  });

  test("a path with an escape and no token is kept as it came", () => {
    expect(loggedPath("http://h/status/%D8%AD/history")).toBe(
      "/status/%D8%AD/history"
    );
  });

  test("any other path is kept whole, without its query", () => {
    expect(loggedPath("http://h/_serverFn/abc?token=secret")).toBe(
      "/_serverFn/abc"
    );
    expect(loggedPath("http://h/api/heartbeat")).toBe("/api/heartbeat");
    expect(loggedPath("http://h/status/main/subscriptions")).toBe(
      "/status/main/subscriptions"
    );
  });
});

describe("an error's reason in a line", () => {
  test("a refused query is its driver's reason, never the values it was bound to", () => {
    const refused = new Error(
      "Failed query: INSERT INTO captures VALUES (?)\nparams: s3cret-token",
      { cause: new Error("FOREIGN KEY constraint failed") }
    );
    expect(reasonOf(refused)).toBe("FOREIGN KEY constraint failed");
  });

  test("a refused query without a driver reason is named by its class, still without the values", () => {
    const refused = new Error("Failed query: SELECT 1\nparams: s3cret-token");
    refused.name = "DrizzleQueryError";
    expect(reasonOf(refused)).toBe("DrizzleQueryError");
  });

  test("any other error keeps its message", () => {
    expect(reasonOf(new Error("database gone"))).toBe("database gone");
    expect(reasonOf("text")).toBe("an error that is not an Error");
  });
});

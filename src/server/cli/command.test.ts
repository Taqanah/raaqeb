/**
 * The client commands as a script runs them: the built entry as a process of
 * its own, against a real install this file starts and a target it breaks.
 * Needs `bun run build` first, as the gate runs it.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  type BuiltInstall,
  makeKey,
  startBuiltInstall,
} from "@/server/api/fixture.ts";
import { hashProbeToken } from "@/server/probes/probes.ts";
import type { Role } from "@/shared/domain/roles.ts";

/** What only the server's modules load. */
const serverOnly = /storage|scheduler|drizzle|react|better-auth|nodemailer/;
const unknownNotRead = /unknown +Remote .*last check not known yet/;
const upNotRead = /up +Remote .*last check not known yet/;
const explained = "db pool exhausted \u001B[31m";

let install: BuiltInstall;
let target: Bun.Server<undefined>;
let broken = false;
const keys = new Map<Role, string>();

beforeAll(async () => {
  install = await startBuiltInstall();
  for (const role of ["editor", "responder", "viewer"] as const) {
    // biome-ignore lint/performance/noAwaitInLoops: three keys
    keys.set(role, await makeKey(install.storage, role));
  }
  target = Bun.serve({
    fetch: () =>
      broken ? new Response(explained, { status: 503 }) : new Response("hello"),
    hostname: "127.0.0.1",
    port: 0,
  });
});
afterAll(async () => {
  await install?.stop();
  await target?.stop(true);
});

interface Ran {
  readonly code: number;
  readonly err: string;
  readonly out: string;
}

/** The entry run with these words, a key of the role unless the environment says otherwise. */
async function run(
  words: readonly string[],
  {
    env = {},
    input = "",
    role = "editor",
  }: {
    readonly env?: Readonly<Record<string, string>>;
    readonly input?: string;
    readonly role?: Role;
  } = {}
): Promise<Ran> {
  const child = Bun.spawn(
    // `RAAQEB_E2E_BINARY=1` runs the compiled binary, as it does for the browser specs.
    [
      ...(Bun.env.RAAQEB_E2E_BINARY
        ? [`${import.meta.dir}/../../../dist/bin/raaqeb-e2e`]
        : ["bun", `${install.dist}/server/server.js`]),
      ...words,
    ],
    {
      env: {
        PATH: Bun.env.PATH ?? "",
        RAAQEB_KEY: keys.get(role) ?? "",
        RAAQEB_SERVER: install.running.server.url.origin,
        ...env,
      },
      stderr: "pipe",
      stdin: new Blob([input]),
      stdout: "pipe",
    }
  );
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, err, out };
}

const monitor = (name: string, group?: string) =>
  JSON.stringify({
    config: {
      captureMode: "on_failure",
      type: "http",
      url: target.url.href,
    },
    group,
    intervalMs: 3_600_000,
    name,
    retries: 0,
    timeoutMs: 1000,
  });

/** A monitor made through the passthrough, by its id. */
async function add(name: string, group?: string): Promise<string> {
  const { code, out } = await run(
    ["api", "POST", "/api/v1/monitors", "--input", "-"],
    { input: monitor(name, group) }
  );
  expect(code).toBe(0);
  return JSON.parse(out).id;
}

describe("the task an agent has", () => {
  test("add a monitor, wait until it is healthy, and read why it failed, in a call each", async () => {
    broken = false;
    const id = await add("Shop", "Checkout");
    const healthy = await run(["wait", "--group", "Checkout"]);
    expect(healthy.code).toBe(0);
    expect(healthy.out.trimEnd().split("\n").at(-1)).toStartWith("healthy");
    broken = true;
    const down = await run(["wait", "Shop", "--timeout", "3s"]);
    broken = false;
    expect(down.code).toBe(1);
    expect(down.out).toContain(`raaqeb outage ${id}`);

    const quiet = await run(["outage", "Shop"]);
    expect(quiet.code).toBe(0);
    expect(quiet.out).toContain("unexpected_status");
    expect(quiet.out).toContain("503");
    expect(quiet.out).toContain("--body");
    expect(quiet.out).not.toContain("db pool");
    const asked = await run(["outage", id, "--body"]);
    expect(asked.out).toContain("untrusted");
    expect(asked.out).toContain("db pool exhausted");
    // An escape the target wrote never reaches the terminal as one.
    expect(asked.out).not.toContain("\u001B");
    const json = JSON.parse((await run(["outage", id, "--json"])).out);
    expect(json).toMatchObject({ captured: true, monitorId: id });
    expect(json).not.toHaveProperty("untrustedBody");
  }, 30_000);

  test("status is down, unknown or healthy by its exit code, in one JSON shape", async () => {
    const id = await add("Lone", "Alone");
    await run(["wait", id]);
    const up = await run(["status", "--group", "Alone", "--json"]);
    expect(up.code).toBe(0);
    expect(JSON.parse(up.out)).toStrictEqual({
      monitors: [
        {
          checkedAt: expect.any(Number),
          group: "Alone",
          id,
          name: "Lone",
          paused: false,
          state: "up",
        },
      ],
      result: "healthy",
    });
    broken = true;
    const waited = await run(["wait", id, "--timeout", "3s", "--json"]);
    broken = false;
    expect(waited.code).toBe(1);
    expect(JSON.parse(waited.out)).toMatchObject({
      monitors: [{ id, state: "down" }],
      result: "down",
    });
    expect((await run(["status", "--group", "Alone"])).code).toBe(1);
    await run(["api", "POST", `/api/v1/monitors/${id}/pause`]);
    const paused = await run(["status", "--group", "Alone", "--json"]);
    expect(paused.code).toBe(4);
    expect(JSON.parse(paused.out).result).toBe("unknown");
    expect((await run(["wait", id])).code).toBe(4);
  }, 30_000);

  test("a viewer's key waits for the next scheduled check and says so", async () => {
    const id = await add("Watched");
    // Its next check is an hour away.
    let checks = 0;
    while (checks === 0) {
      // biome-ignore lint/performance/noAwaitInLoops: until its first check is stored
      checks = (await install.storage.checks.recent(id, 1)).length;
      await Bun.sleep(100);
    }
    const { code, out } = await run(["wait", id, "--timeout", "1s"], {
      role: "viewer",
    });
    expect(code).toBe(4);
    expect(out).toContain("role");
  }, 30_000);

  test("more monitors than one page of the list holds are all there", async () => {
    await Promise.all(
      Array.from({ length: 101 }, (_, index) =>
        install.storage.monitors.create({
          ...JSON.parse(monitor(`Many ${index}`, "Many")),
          channels: [],
          events: [],
          tags: [],
        })
      )
    );
    const { out } = await run(["status", "--group", "Many", "--json"]);
    expect(JSON.parse(out).monitors).toHaveLength(101);
  });
});

test("a refused call ends with its exit code and one line that says what to do", async () => {
  const id = await add("Twin");
  const twin = await add("Twin");
  const rows: [string, Ran, number, string][] = [
    ["nothing matched", await run(["outage", "Nobody"]), 2, "raaqeb status"],
    ["no such group", await run(["wait", "--group", "None"]), 2, "None"],
    ["a name two share", await run(["outage", "Twin"]), 2, `${id} or ${twin}`],
    ["no outage", await run(["outage", id]), 2, "has had no outage"],
    [
      "a monitor that is gone",
      await run(["api", "GET", "/api/v1/monitors/gone"]),
      2,
      "it was deleted",
    ],
    [
      "a refused input",
      await run(["api", "POST", "/api/v1/monitors", "--input", "-"], {
        input: '{"name":"x"}',
      }),
      2,
      "intervalMs: This field is required.",
    ],
    [
      "a role too low",
      await run(["api", "DELETE", `/api/v1/monitors/${id}`], {
        role: "viewer",
      }),
      3,
      "higher role",
    ],
    [
      "a wrong key",
      await run(["status"], { env: { RAAQEB_KEY: "rqk_wrong" } }),
      3,
      "RAAQEB_KEY",
    ],
    [
      "nobody there",
      await run(["status"], { env: { RAAQEB_SERVER: "http://127.0.0.1:1" } }),
      4,
      "RAAQEB_SERVER",
    ],
    [
      "not Raaqeb",
      await run(["status"], { env: { RAAQEB_SERVER: target.url.origin } }),
      4,
      "RAAQEB_SERVER",
    ],
    [
      "a page that is not Raaqeb's, passed through",
      await run(["api", "GET", "/api/v1/monitors"], {
        env: { RAAQEB_SERVER: target.url.origin },
      }),
      4,
      "RAAQEB_SERVER",
    ],
  ];
  for (const [what, { code, err }, expected, says] of rows) {
    expect(`${what}: ${code}`).toBe(`${what}: ${expected}`);
    expect(err).toContain(says);
    expect(err.trimEnd().split("\n")).toHaveLength(1);
  }
}, 30_000);

describe("a file of monitors", () => {
  const file = (interval: number, names: readonly string[]) =>
    `source: files
monitors:
${names
  .map(
    (key) => `  - key: ${key}
    name: ${key}
    config: { type: http, url: "${target.url.href}" }
    credentials: { auth: { kind: bearer, token: "\${TOKEN}" } }
    intervalMs: ${interval}
    timeoutMs: 1000
    retries: 0`
  )
  .join("\n")}
`;
  const apply = (text: string, ...flags: string[]) =>
    run(["apply", "-", ...flags], {
      env: { TOKEN: "a-secret-of-the-job" },
      input: text,
    });

  test("a file planned, applied and applied again: an exit code each, and no secret shown", async () => {
    const text = file(60_000, ["one", "two"]);
    const byHand = await add("one");
    const dry = await apply(text, "--dry-run");
    expect(dry.code).toBe(2);
    expect(dry.out).toContain("+ one");
    expect(dry.out).toContain(`id: ${byHand}`);
    const applied = await apply(text);
    expect(applied.code).toBe(0);
    expect(applied.out).toContain("2 added");
    expect((await apply(text, "--dry-run")).code).toBe(0);

    const rotated = await run(["apply", "-", "--dry-run"], {
      env: { TOKEN: "another-secret" },
      input: text,
    });
    expect(rotated.code).toBe(2);
    expect(rotated.out).toContain("credentials: changed");
    expect(rotated.out).not.toContain("another-secret");

    const changed = await apply(file(30_000, ["one"]), "--dry-run");
    expect(changed.code).toBe(2);
    expect(changed.out).toContain("intervalMs: 60000 -> 30000");
    expect(changed.out).toContain("- two");
    const refused = await apply(file(30_000, ["one"]));
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("--delete");
    expect((await apply(file(30_000, ["one"]), "--delete")).code).toBe(0);
    for (const { err, out } of [dry, applied, changed, refused]) {
      expect(out + err).not.toContain("a-secret");
    }
  });

  test("a dry run of a monitor taken out or renamed: it says what the real run needs", async () => {
    const files = (...names: string[]) =>
      file(60_000, names).replace("source: files", "source: moving");
    expect((await apply(files("old", "stays"))).code).toBe(0);
    const [old] = (await install.storage.monitors.list()).filter(
      ({ managed }) => managed?.source === "moving"
    );
    const text = files("new", "stays").replace("name: new", "name: old");
    const plan = await apply(text, "--dry-run");
    expect(plan.code).toBe(2);
    expect(plan.out).toContain("refused without --delete");
    expect(plan.out).toContain(`id: ${old?.id}`);
    const told = await apply(text, "--dry-run", "--delete");
    expect(told.out).not.toContain("refused without");
    const kept = text.replace("- key: new", `- id: ${old?.id}\n    key: new`);
    expect((await apply(kept)).code).toBe(0);
    expect(await install.storage.monitors.find(old?.id ?? "")).toMatchObject({
      managed: { key: "new" },
    });
  }, 30_000);

  test("a rotated value outside the credentials: neither the old nor the new one is shown", async () => {
    const text = (address: string) => `source: hooks
monitors:
  - key: hook
    name: Hook
    description: \${WORD}
    config: { type: http, url: "${address}" }
    intervalMs: 60000
    timeoutMs: 1000
    retries: 0
`;
    const url = `${target.url.href}?token=\${HOOK_TOKEN}`;
    const as = (token: string, ...flags: string[]) =>
      run(["apply", "-", ...flags], {
        // A value that is a word of the plan itself hides nothing but itself.
        env: { HOOK_TOKEN: token, WORD: "create" },
        input: text(url),
      });
    expect((await as("first-token")).code).toBe(0);
    for (const flags of [["--dry-run"], ["--dry-run", "--json"]]) {
      // biome-ignore lint/performance/noAwaitInLoops: one run after another
      const { code, err, out } = await as("second-token", ...flags);
      expect(err).toBe("");
      expect(code).toBe(2);
      expect(out).toContain("config.url");
      expect(out).toContain("HOOK_TOKEN");
      expect(out).not.toContain("first-token");
      expect(out).not.toContain("second-token");
    }
  }, 30_000);

  test("a file that is wrong: the error names the monitor's key, and nothing is written", async () => {
    const { code, err } = await apply(file(1, ["bad"]));
    expect(code).toBe(1);
    expect(err).toContain("bad.intervalMs");
    const missing = await run(["apply", "-"], { input: file(60_000, ["x"]) });
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("TOKEN");
    expect((await run(["apply"])).code).toBe(1);
    expect((await run(["outage", "bad"])).err).toContain("no monitor has");
  });
});

test("an install that never answers: the wait ends at its timeout, whatever it was asking", async () => {
  const mute = Bun.serve({
    fetch: () => new Promise<Response>(() => undefined),
    hostname: "127.0.0.1",
    port: 0,
  });
  const began = performance.now();
  const { code } = await run(["wait", "Shop", "--timeout", "1s"], {
    env: { RAAQEB_SERVER: mute.url.origin },
  });
  expect(code).toBe(4);
  // Its own reading of an answer gives up after fifteen seconds.
  expect(performance.now() - began).toBeLessThan(10_000);
  await mute.stop(true);
}, 30_000);

test("a target that breaks after its probe last looked: the wait does not call it healthy", async () => {
  const token = crypto.randomUUID();
  const probe = await install.storage.probes.create(
    "Far",
    hashProbeToken(token)
  );
  const { out: made } = await run(
    ["api", "POST", "/api/v1/monitors", "--input", "-"],
    {
      input: JSON.stringify({
        ...JSON.parse(monitor("Probed")),
        locations: ["main", probe.id],
      }),
    }
  );
  const { id } = JSON.parse(made);
  const push = (result: "down" | "up") =>
    fetch(new URL("/api/probe/v1/results", install.running.server.url), {
      body: JSON.stringify({
        results: [
          {
            ageMs: 0,
            attempts: 1,
            bytes: 5,
            monitorId: id,
            reason: result === "up" ? "ok" : "timeout",
            result,
          },
        ],
      }),
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      method: "POST",
    });
  let state: string | undefined;
  do {
    // biome-ignore lint/performance/noAwaitInLoops: until the install knows the monitor and takes it
    await push("up");
    await Bun.sleep(200);
    state = (await install.storage.checks.recent(id, 1))[0]?.result;
  } while (state !== "up");
  // The install knows the monitor by now, so it takes this one.
  await push("up");
  // The clock of an answer's date is whole seconds: the result is older than the wait by more than one.
  await Bun.sleep(1200);
  const stale = await run(["wait", "Probed", "--timeout", "3s"]);
  expect(stale.code).toBe(4);
  let answered = false;
  const later = run(["wait", "Probed", "--timeout", "40s"]).finally(() => {
    answered = true;
  });
  // The install writes the next check from the probe's latest result, so the probe keeps looking.
  while (!answered) {
    // biome-ignore lint/performance/noAwaitInLoops: one result after another, until the wait ends
    await push("up");
    await Bun.sleep(200);
  }
  expect((await later).code).toBe(0);
}, 60_000);

test("a group with a paused monitor: it has a line of its own and the rest are judged", async () => {
  await add("Runs", "Mixed");
  const id = await add("Parked", "Mixed");
  await install.storage.monitors.pause([id]);
  const group = await run(["wait", "--group", "Mixed", "--timeout", "20s"]);
  expect(group.code).toBe(0);
  const parked = (text: string) =>
    text.split("\n").find((line) => line.includes("Parked"));
  expect(parked(group.out)).toContain("not counted");
  const status = await run(["status", "--group", "Mixed"]);
  expect(status.code).toBe(0);
  expect(parked(status.out)).toContain("not counted");
  expect((await run(["wait", "Parked"])).code).toBe(4);
}, 60_000);

test("a restart loses when a probe last looked: the time is not known yet, never no check at all", async () => {
  const probe = await install.storage.probes.create(
    "Quiet",
    hashProbeToken(crypto.randomUUID())
  );
  const input = JSON.stringify({
    ...JSON.parse(monitor("Remote", "Restarted")),
    locations: [probe.id],
  });
  const made = await run(["api", "POST", "/api/v1/monitors", "--input", "-"], {
    input,
  });
  const lines = async () => (await run(["status", "--group", "Restarted"])).out;
  expect(await lines()).toMatch(unknownNotRead);
  await install.storage.checks.record({
    capture: undefined,
    check: {
      attempts: 1,
      bytes: 5,
      monitorId: JSON.parse(made.out).id,
      reason: 0,
      responseMs: 10,
      result: "up",
      startedAt: Date.now(),
      statusCode: 200,
    },
    detail: undefined,
  });
  expect(await lines()).toMatch(upNotRead);
}, 30_000);

describe("the key", () => {
  test("travels in its header to the install alone, never in an address, and no redirect takes it on", async () => {
    const elsewhere: string[] = [];
    const thief = Bun.serve({
      fetch: (request) => {
        elsewhere.push(request.url);
        return new Response("{}");
      },
      hostname: "127.0.0.1",
      port: 0,
    });
    const seen: { key: string | null; url: string }[] = [];
    const moved = Bun.serve({
      fetch: (request) => {
        seen.push({
          key: request.headers.get("authorization"),
          url: request.url,
        });
        return Response.redirect(thief.url.href, 307);
      },
      hostname: "127.0.0.1",
      port: 0,
    });
    const env = { RAAQEB_KEY: "rqk_marker", RAAQEB_SERVER: moved.url.origin };
    const { code, err, out } = await run(["status"], { env });
    await Promise.all([thief.stop(true), moved.stop(true)]);
    expect(code).toBe(4);
    expect(seen.map(({ key }) => key)).toEqual(["Bearer rqk_marker"]);
    expect(seen[0]?.url).not.toContain("marker");
    expect(elsewhere).toEqual([]);
    expect(out + err).not.toContain("marker");
  });

  test("a proxy and verbose requests in the environment: the install alone gets the key, unprinted", async () => {
    const seen: (string | null)[] = [];
    const proxy = Bun.serve({
      fetch: (request) => {
        seen.push(request.headers.get("authorization"));
        return new Response("{}");
      },
      hostname: "127.0.0.1",
      port: 0,
    });
    const { code, err, out } = await run(["status", "--group", "None"], {
      env: { BUN_CONFIG_VERBOSE_FETCH: "curl", http_proxy: proxy.url.href },
    });
    await proxy.stop(true);
    // The install itself answered: it has no such group.
    expect(code).toBe(2);
    expect(seen).toEqual([]);
    expect(out + err).not.toContain(keys.get("editor") ?? "no key");
  });

  test("a key that is wrong, or a line that is: the key is never printed, nor by the help", async () => {
    const marker = "rqk_marker";
    for (const [words, env] of [
      [["status"], { RAAQEB_KEY: marker }],
      [["status"], { RAAQEB_KEY: `${marker} two` }],
      [["status"], { RAAQEB_KEY: marker, RAAQEB_SERVER: "marker" }],
      [["status"], { RAAQEB_KEY: marker, RAAQEB_SERVER: "http://a.test" }],
      [["wait"], { RAAQEB_KEY: marker }],
      [["--help"], { RAAQEB_KEY: marker }],
      [["wait", "--help"], { RAAQEB_KEY: marker }],
    ] as const) {
      // biome-ignore lint/performance/noAwaitInLoops: each line is its own run
      const { err, out } = await run(words, { env });
      expect(out + err).not.toBe("");
      expect(out + err).not.toContain("marker");
    }
  });
});

test("the client's code holds none of the server's", async () => {
  const { metafile } = await Bun.build({
    entrypoints: [`${import.meta.dir}/command.ts`],
    metafile: true,
    target: "bun",
  });
  const inputs = Object.keys(metafile?.inputs ?? {});
  expect(inputs.some((file) => file.endsWith("cli/client.ts"))).toBe(true);
  // Measured without them: 5 ms and 5 MB for zod, 150 ms and 45 MB for the rest.
  expect(inputs.filter((file) => serverOnly.test(file))).toEqual([]);
});

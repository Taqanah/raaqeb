/**
 * `bun run proxy:check`: the reverse proxy page's Caddy and Nginx configurations, as written, each
 * in a container in front of the built install, with each limit the page claims shown. A handful of
 * requests each, never a flood. Needs Docker, `curl`, `bash` and `ss`, so it stays out of the gate.
 */
// The Compose claim runs the image `bun run image` loaded.
import { requestLogEnabled } from "@/server/settings/request-log.ts";
import { openStorage } from "@/server/storage/storage.ts";
import { monitorEventKinds } from "@/shared/schemas/monitor.ts";
import { buildDir, builtMain } from "../e2e/support/built.ts";
import { seedExampleInstall } from "../e2e/support/serve-en.ts";
import { freePort, imageToTest, must, run, until } from "./containers.ts";

const repo = `${import.meta.dir}/..`;
const page = `${repo}/website/content/docs/operate/reverse-proxy.en.mdx`;
const scratch = `${repo}/test-results/proxy-check`;

export type ProxyKind = "caddy" | "nginx";

/** The images the configurations are run on. */
export const proxyImages: Readonly<Record<ProxyKind, string>> = {
  caddy: "caddy:2.11.9-alpine",
  nginx: "nginx:1.30.9-alpine",
};

const fenceTitle: Readonly<Record<ProxyKind, string>> = {
  caddy: "Caddyfile",
  nginx: "/etc/nginx/conf.d/raaqeb.conf",
};

/** The configuration the reverse proxy page shows for a proxy, as written there. */
export async function documentedConfig(kind: ProxyKind): Promise<string> {
  const text = await Bun.file(page).text();
  const opening = `title="${fenceTitle[kind]}"\n`;
  const start = text.indexOf(opening);
  const end = text.indexOf("\n```", start);
  if (start < 0 || end < 0) {
    throw new Error(`the page shows no ${fenceTitle[kind]}`);
  }
  return `${text.slice(start + opening.length, end)}\n`;
}

/** The page's configuration on loopback ports of this run: plain HTTP on `port`, Raaqeb at `upstream`. */
export function onLoopback(
  kind: ProxyKind,
  config: string,
  port: number,
  upstream: number
): string {
  const local = config.replaceAll("127.0.0.1:3000", `127.0.0.1:${upstream}`);
  return kind === "caddy"
    ? local
        .replace("{\n", "{\n\tadmin off\n\tauto_https off\n")
        .replace("raaqeb.example.com {", `http://127.0.0.1:${port} {`)
    : local.replace("listen 443 ssl;", `listen 127.0.0.1:${port};`);
}

let failed = false;

function say(line: string): void {
  process.stderr.write(`proxy:check: ${line}\n`);
}

/** One claim's outcome, one line. */
function claim(kind: string, what: string, held: boolean, seen: string) {
  failed ||= !held;
  say(`${kind}: ${held ? "ok    " : "FAILED"} ${what} (${seen})`);
}

// Raaqeb runs in this process: its request log lines are kept here instead of printed.
const logged: string[] = [];

function keepRaaqebLines(): void {
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (chunk: string | Uint8Array): boolean => {
    const text =
      typeof chunk === "string" ? chunk : Buffer.from(chunk).toString();
    if (text.startsWith("raaqeb: ")) {
      logged.push(text);
      return true;
    }
    return write(chunk);
  };
}

/** How many requests at this path Raaqeb answered. */
function reached(path: string): number {
  return logged.filter((line) => line.includes(` path=${path} `)).length;
}

/** `curl` with these arguments: the status, or `000` with curl's exit code when no answer came. */
async function curl(args: string[]): Promise<string> {
  const { code, output } = await run([
    "curl",
    "-s",
    "-o",
    "/dev/null",
    "-w",
    "%{http_code}",
    "--max-time",
    "60",
    ...args,
  ]);
  return code === 0 ? output.trim() : `${output.trim()} (curl exit ${code})`;
}

const spaces = /\s+/;

/** The bytes Raaqeb has still to send on its established connections, as `ss` reads their send queues. */
async function unsentBy(raaqeb: number): Promise<number> {
  const listed = await must(["ss", "-tnH", `( sport = :${raaqeb} )`]);
  return listed
    .split("\n")
    .map((line) => line.trim().split(spaces))
    .filter(([state]) => state === "ESTAB")
    .reduce((sum, [, , sendQueue]) => sum + Number(sendQueue), 0);
}

const localPort = /:(\d+)\s+\S+\s+users:/;

/** Whether the proxy still holds the connection a process opened to it. A proxy that closed it leaves the client's own end established while unread bytes wait, so the proxy's end is the one read. */
async function connected(pid: number, port: number): Promise<boolean> {
  const own = (await must(["ss", "-tnpH", `( dport = :${port} )`]))
    .split("\n")
    .find((line) => line.includes(`pid=${pid},`));
  const from = localPort.exec(own ?? "")?.[1];
  if (from === undefined) {
    return false;
  }
  const held = await must([
    "ss",
    "-tnH",
    `( sport = :${port} and dport = :${from} )`,
  ]);
  return held.startsWith("ESTAB");
}

/** A raw request written to the proxy in parts: what came back, and whether the proxy closed the connection. */
function rawRequest(
  port: number,
  parts: (write: (text: string) => void) => Promise<void>
) {
  return new Promise<{ closedAfterMs: number | undefined; text: string }>(
    (resolve) => {
      const started = performance.now();
      let text = "";
      let closedAfterMs: number | undefined;
      Bun.connect({
        hostname: "127.0.0.1",
        port,
        socket: {
          close: () => {
            closedAfterMs ??= performance.now() - started;
          },
          data: (_socket, chunk) => {
            text += chunk.toString();
          },
          open: async (socket) => {
            await parts((part) => socket.write(part));
            socket.end();
            resolve({ closedAfterMs, text });
          },
        },
      });
    }
  );
}

const statusLine = /^HTTP\/1\.1 (\d{3})/;
const clientOf = / ip=(\S+) /;

async function check(
  kind: ProxyKind,
  raaqeb: number,
  tokens: readonly string[],
  asset: string
) {
  const [token = ""] = tokens;
  // Each proxy's claims count only its own requests.
  logged.length = 0;
  const port = freePort();
  const name = `raaqeb-proxy-check-${kind}-${process.pid}`;
  const folder = `${scratch}/${kind}`;
  await Bun.$`rm -rf ${folder} && mkdir -p ${folder}/conf.d`.quiet();
  const config = onLoopback(kind, await documentedConfig(kind), port, raaqeb);
  const mount =
    kind === "caddy"
      ? `${folder}/Caddyfile:/etc/caddy/Caddyfile:ro`
      : `${folder}/conf.d:/etc/nginx/conf.d:ro`;
  await Bun.write(
    kind === "caddy" ? `${folder}/Caddyfile` : `${folder}/conf.d/raaqeb.conf`,
    config
  );
  const at = (path: string) => `http://127.0.0.1:${port}${path}`;
  await must([
    "docker",
    "run",
    "-d",
    "--name",
    name,
    "--network",
    "host",
    "-v",
    mount,
    proxyImages[kind],
  ]);
  try {
    await until(
      `${kind} to pass /health`,
      async () => (await fetch(at("/health"))).ok
    );
    say(`${kind}: ${proxyImages[kind]} in front of the built install`);

    await reuses(kind, port, raaqeb);
    const signIn = await curl([at("/sign-in")]);
    claim(
      kind,
      "a page passes",
      signIn === "200" && reached("/sign-in") > 0,
      `GET /sign-in ${signIn}`
    );

    // From another loopback address, with a forged forward: Raaqeb must count the address the proxy saw.
    const forged = await curl([
      "--interface",
      "127.0.0.2",
      "-H",
      "x-forwarded-for: 203.0.113.9",
      at("/forgot-password"),
    ]);
    const seenFrom = logged
      .find((line) => line.includes(" path=/forgot-password "))
      ?.match(clientOf)?.[1];
    claim(
      kind,
      "the client's own address reaches Raaqeb, whatever forward it sent",
      forged === "200" && seenFrom === "127.0.0.2",
      `sent from 127.0.0.2 claiming 203.0.113.9, Raaqeb logged ip=${seenFrom}`
    );

    const large = `${scratch}/nine-mebibytes`;
    const oversized = await curl([
      "--data-binary",
      `@${large}`,
      at("/_serverFn/oversized"),
    ]);
    claim(
      kind,
      "a 9 MiB body is refused at the proxy and never reaches Raaqeb",
      oversized === "413" && reached("/_serverFn/oversized") === 0,
      `POST 9 MiB ${oversized}, reached Raaqeb ${reached("/_serverFn/oversized")} times`
    );

    const upload = await curl([
      "--data-binary",
      `@${large}`,
      at("/admin/import"),
    ]);
    claim(
      kind,
      "an import's upload past the cap reaches Raaqeb",
      reached("/admin/import") === 1,
      `POST 9 MiB /admin/import ${upload}, reached Raaqeb ${reached("/admin/import")} times`
    );

    const heartbeat = await run([
      "bash",
      "-c",
      `printf 'backup failed: disk full' | curl -s -o /dev/null -w '%{http_code}' --max-time 20 -T - -X POST '${at(`/api/heartbeat/${token}/fail`)}'`,
    ]);
    claim(
      kind,
      "a heartbeat streamed with no length is accepted",
      heartbeat.output.trim() === "200",
      `curl -T - ${heartbeat.output.trim()}`
    );

    // Raaqeb's own refusal of a stranger's body over 64 KiB, as a client behind the proxy meets it.
    const own = await curl([
      "--data-binary",
      `@${scratch}/hundred-kibibytes`,
      at("/_serverFn/own-limit"),
    ]);
    say(
      `${kind}: note   Raaqeb's own 413 for a stranger's 100 KiB body reaches the client as ${own}`
    );

    const head = (path: string, length: number) =>
      `POST ${path} HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\ncontent-length: ${length}\r\n\r\n`;
    const [stalled, reader, headers] = await Promise.all([
      // Ten bytes of a thousand, then nothing.
      rawRequest(port, async (send) => {
        send(`${head("/_serverFn/stalled", 1000)}0123456789`);
        await Bun.sleep(40_000);
      }),
      nonReader(kind, port, raaqeb, asset),
      // A request line and one header, never the blank line that ends them.
      rawRequest(port, async (send) => {
        send(`GET /sign-in HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\n`);
        await Bun.sleep(20_000);
      }),
      // A byte a second for twelve seconds, then the rest at once.
      rawRequest(port, async (send) => {
        send(head("/_serverFn/trickled", 200));
        for (let sent = 0; sent < 12; sent += 1) {
          // biome-ignore lint/performance/noAwaitInLoops: a byte a second, as a slow sender does
          await Bun.sleep(1000);
          send("x");
        }
        const midway = reached("/_serverFn/trickled");
        send("x".repeat(188));
        await Bun.sleep(3000);
        claim(
          kind,
          "a body sent a byte a second reaches Raaqeb only once it is whole",
          midway === 0 && reached("/_serverFn/trickled") === 1,
          `reached Raaqeb ${midway} times after 12 s of trickle, ${reached("/_serverFn/trickled")} once whole`
        );
      }),
    ]);
    claim(
      kind,
      "a body that stalls is closed at the proxy and never reaches Raaqeb",
      stalled.closedAfterMs !== undefined &&
        reached("/_serverFn/stalled") === 0,
      `${statusLine.exec(stalled.text)?.[1] ?? "no answer"}, closed after ${Math.round((stalled.closedAfterMs ?? 0) / 1000)} s, reached Raaqeb ${reached("/_serverFn/stalled")} times`
    );
    claim(
      kind,
      "a client that reads nothing holds nothing of Raaqeb's and is closed",
      reader.held,
      reader.seen
    );
    claim(
      kind,
      "headers that never end are closed at the proxy",
      headers.closedAfterMs !== undefined,
      headers.closedAfterMs === undefined
        ? "still open after 20 s"
        : `closed after ${Math.round(headers.closedAfterMs / 1000)} s`
    );

    await burst(kind, port);
    await machines(kind, port, tokens);
    await loads(kind, port, token);
    if (kind === "nginx") {
      await crowd(port);
    } else {
      await inFlight(port, raaqeb, {
        cap: 64,
        curl: "-d '{}'",
        path: "/_serverFn/in-flight",
        what: "posts",
      });
      await inFlight(port, raaqeb, {
        cap: 16,
        curl: "",
        path: asset,
        what: "loads of the largest script",
      });
    }
  } finally {
    const logs = await run(["docker", "logs", "--tail", "5", name]);
    if (failed) {
      say(`${kind}: its last lines: ${logs.output.trim()}`);
    }
    await run(["docker", "rm", "-f", name]);
  }
}

/** A client that asks for the largest asset thirty times on one connection and reads nothing: what Raaqeb still holds for the proxy ten seconds in, and when the proxy closes the client. */
async function nonReader(
  kind: ProxyKind,
  port: number,
  raaqeb: number,
  asset: string
) {
  const request = `GET ${asset} HTTP/1.1\\r\\nhost: 127.0.0.1:${port}\\r\\n\\r\\n`;
  const client = Bun.spawn([
    "bash",
    "-c",
    `exec 3<>/dev/tcp/127.0.0.1/${port}; for i in $(seq 30); do printf '${request}' >&3; done; sleep 60`,
  ]);
  try {
    const started = performance.now();
    await Bun.sleep(10_000);
    const open = await connected(client.pid, port);
    const unsent = await unsentBy(raaqeb);
    await until(
      `${kind} to close a client that reads nothing`,
      async () => !(await connected(client.pid, port)),
      50_000
    ).catch(() => undefined);
    const closed = !(await connected(client.pid, port));
    return {
      held: open && unsent === 0 && closed,
      seen: `10 s in: the client is ${open ? "still connected" : "gone"} and Raaqeb's sockets hold ${unsent} unsent bytes; ${closed ? `closed by the proxy after ${Math.round((performance.now() - started) / 1000)} s` : "still open after 60 s"}`,
    };
  } finally {
    client.kill();
  }
}

/** Sixty posts at once from one address: how many the proxy let through, and whether Raaqeb saw exactly those. */
async function burst(kind: ProxyKind, port: number) {
  const before = reached("/_serverFn/burst");
  const statuses = await Promise.all(
    Array.from({ length: 60 }, () =>
      fetch(`http://127.0.0.1:${port}/_serverFn/burst`, {
        body: "{}",
        method: "POST",
      }).then((answer) => answer.status)
    )
  );
  const refused = statuses.filter((status) => status === 429).length;
  const through = reached("/_serverFn/burst") - before;
  if (kind === "caddy") {
    say(
      `caddy: note   sixty posts at once from one address: ${through} reached Raaqeb, ${refused} refused (stock Caddy has no rate limit)`
    );
    return;
  }
  claim(
    kind,
    "past forty posts at once from one address, the rest are refused at the proxy",
    refused >= 15 && through === 60 - refused,
    `${refused} of 60 answered 429, ${through} reached Raaqeb`
  );
}

/** Heartbeat calls as machines send them: a hundred monitors of one server reporting in the same instant, then sixty calls at one monitor's URL, then three hundred more from the same address. */
async function machines(
  kind: ProxyKind,
  port: number,
  tokens: readonly string[]
) {
  const call = (path: string, body?: string) =>
    fetch(`http://127.0.0.1:${port}/api/heartbeat/${path}`, {
      body,
      method: body === undefined ? "GET" : "POST",
    }).then((answer) => answer.status);
  const taken = (statuses: readonly number[]) =>
    statuses.filter((status) => status === 200).length;
  const started = performance.now();
  const together = await Promise.all(
    tokens.map((each) => call(`${each}/fail`, "backup failed: disk full"))
  );
  claim(
    kind,
    "a hundred monitors reporting at once from one address are all taken",
    taken(together) === tokens.length,
    `${taken(together)} of ${tokens.length} answered 200`
  );
  const [one = "", ...others] = tokens;
  const atOne = await Promise.all(
    Array.from({ length: 60 }, () => call(`${one}/fail`, "again"))
  );
  // Fifty at a time, so the count of requests in flight is not what refuses them.
  const fromOne: number[] = [];
  for (let wave = 0; wave < 6; wave += 1) {
    fromOne.push(
      // biome-ignore lint/performance/noAwaitInLoops: one wave after another
      ...(await Promise.all(
        Array.from({ length: 50 }, (_, each) =>
          call(others[(wave * 50 + each) % others.length] ?? "")
        )
      ))
    );
  }
  const seconds = (performance.now() - started) / 1000;
  const all = taken(together) + taken(atOne) + taken(fromOne);
  if (kind === "caddy") {
    say(
      `caddy: note   sixty calls at one monitor's URL and three hundred more from the address: ${taken(atOne)} and ${taken(fromOne)} taken (stock Caddy has no rate limit)`
    );
    return;
  }
  claim(
    kind,
    "past thirty calls at once to one monitor's URL, the rest are refused",
    taken(atOne) <= 31 && taken(atOne) + refusedOf(atOne) === 60,
    `${taken(atOne)} of 60 answered 200, ${refusedOf(atOne)} answered 429`
  );
  claim(
    kind,
    "past two hundred calls at once from one address, the rest are refused",
    refusedOf(fromOne) >= 50 && all <= 201 + Math.ceil(seconds * 20),
    `${all} of 460 calls taken in ${seconds.toFixed(1)} s, ${refusedOf(fromOne)} of the last 300 answered 429`
  );
}

function refusedOf(statuses: readonly number[]): number {
  return statuses.filter((status) => status === 429).length;
}

/** A hundred requests in flight from one address, each a body still arriving at the keyed API's address, which the post limit leaves alone: the next is refused at once. */
async function crowd(port: number) {
  const holding = Array.from({ length: 100 }, () =>
    rawRequest(port, async (send) => {
      send(
        `POST /api/v1/crowd HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\ncontent-length: 10\r\n\r\n`
      );
      await Bun.sleep(4000);
    })
  );
  await Bun.sleep(1500);
  const next = await fetch(`http://127.0.0.1:${port}/api/v1/crowd`, {
    body: "0123456789",
    method: "POST",
  });
  await Promise.all(holding);
  claim(
    "nginx",
    "past a hundred requests in flight from one address, the next is refused at the proxy",
    next.status === 429 && reached("/api/v1/crowd") === 0,
    `the 101st answered ${next.status}, reached Raaqeb ${reached("/api/v1/crowd")} times`
  );
}

/** The connections open to Raaqeb's port, which only the proxy makes. */
function openTo(raaqeb: number): number {
  return Bun.spawnSync(["ss", "-tnH", `( dport = :${raaqeb} )`])
    .stdout.toString()
    .split("\n")
    .filter((line) => line.startsWith("ESTAB")).length;
}

/** Twenty requests one after another, then a look at Raaqeb's port with none in flight. A proxy that opens a connection for every request leaves a Raaqeb that has fallen behind thousands of them to close, each holding kernel memory. */
async function reuses(kind: ProxyKind, port: number, raaqeb: number) {
  for (let sent = 0; sent < 20; sent += 1) {
    // biome-ignore lint/performance/noAwaitInLoops: one request after another
    const answer = await fetch(`http://127.0.0.1:${port}/health`);
    await answer.arrayBuffer();
  }
  await Bun.sleep(500);
  const kept = openTo(raaqeb);
  claim(
    kind,
    "the proxy keeps its connections to Raaqeb and uses them again",
    kept > 0,
    `${kept} open after twenty requests, none in flight`
  );
}

/** A hundred loads of a page rendered for each visitor, kept open from one address past the room Raaqeb's pace has: what another address is answered meanwhile. */
async function loads(kind: ProxyKind, port: number, token: string) {
  const at = (path: string) => `http://127.0.0.1:${port}${path}`;
  const others = ["/", `/api/heartbeat/${token}`, "/health"];
  const ask = () =>
    Promise.all(
      others.map((path) =>
        curl(["--interface", "127.0.0.2", "--max-time", "8", at(path)])
      )
    );
  const alone = await ask();
  const end = performance.now() + 16_000;
  const open = Array.from({ length: 100 }, async (_, each) => {
    while (performance.now() < end) {
      // biome-ignore lint/performance/noAwaitInLoops: each load asks again once it is answered
      const answer = await fetch(at(`/sign-in?x=${each}`)).catch(
        () => undefined
      );
      await answer?.arrayBuffer();
      if (answer?.status !== 200) {
        await Bun.sleep(100);
      }
    }
  });
  await Bun.sleep(8000);
  const beside = await ask();
  await Promise.all(open);
  claim(
    kind,
    "a hundred page loads kept open from one address leave another its page, heartbeat and health",
    beside.join() === alone.join() && alone.slice(1).join() === "200,200",
    `alone ${alone.join(", ")}; beside the loads ${beside.join(", ")}`
  );
}

/** Two hundred requests while Raaqeb, which runs in this process, is kept from answering: the connections Caddy opened to it, and how many were answered as one alone is once it answered again. */
async function inFlight(
  port: number,
  raaqeb: number,
  sent: { cap: number; curl: string; path: string; what: string }
) {
  const one = `curl -s -o /dev/null -w '%{http_code}\\n' --max-time 60 ${sent.curl} http://127.0.0.1:${port}${sent.path}`;
  const alone = (await must(["bash", "-c", one])).trim();
  const connections = () => openTo(raaqeb);
  // The connections Caddy keeps from earlier requests, a page load's among them, which have no cap.
  const kept = connections();
  const clients = Bun.spawn(
    ["bash", "-c", `for i in $(seq 200); do ${one} & done; wait`],
    { stdout: "pipe" }
  );
  Bun.sleepSync(5000);
  const added = connections() - kept;
  const answers = (await new Response(clients.stdout).text()).trim();
  const through = answers.split("\n").filter((status) => status === alone);
  claim(
    "caddy",
    `past ${sent.cap} ${sent.what} in flight the rest wait at the proxy, and all are answered in turn`,
    added > 0 && added <= sent.cap && through.length === 200,
    `${added} more connections to Raaqeb while it answered nothing, ${through.length} of 200 answered ${alone} after, as one alone is`
  );
}

/** The image under the shipped Compose file with a proxy on the host, as the page sets it up: the port on loopback, the file's gateway trusted. A fourth sign-in from one client is refused, and another client's first is not. */
async function compose() {
  const port = freePort();
  const dataDir = `${scratch}/compose-data`;
  await seedExampleInstall(dataDir);
  const { name: image } = await imageToTest(undefined, []);
  const override = `${scratch}/compose.override.yaml`;
  await Bun.write(
    override,
    `services:
  raaqeb:
    image: ${image}
    user: "${process.getuid?.()}:${process.getgid?.()}"
    ports: !override
      - "127.0.0.1:${port}:3000"
    environment:
      RAAQEB_TRUSTED_PROXIES: 172.31.253.1
    volumes: !override
      - ${dataDir}:/data
`
  );
  const docker = [
    "docker",
    "compose",
    "-p",
    `raaqeb-proxy-check-compose-${process.pid}`,
    "-f",
    `${repo}/deploy/compose.yaml`,
    "-f",
    override,
  ];
  await must([...docker, "up", "-d", "raaqeb"]);
  try {
    const origin = `http://127.0.0.1:${port}`;
    await until(
      "Raaqeb under Compose to pass /health",
      async () => (await fetch(`${origin}/health`)).ok
    );
    say(`compose: ${image} under deploy/compose.yaml, a proxy on the host`);
    const signIn = (client: string) =>
      fetch(`${origin}/api/auth/sign-in/email`, {
        body: JSON.stringify({
          email: "nobody@example.com",
          password: "a wrong password",
        }),
        headers: {
          "content-type": "application/json",
          origin,
          "x-forwarded-for": client,
        },
        method: "POST",
      }).then((answer) => answer.status);
    const one: number[] = [];
    for (let attempt = 0; attempt < 4; attempt += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: the limiter counts requests in order
      one.push(await signIn("203.0.113.1"));
    }
    const other = await signIn("203.0.113.2");
    claim(
      "compose",
      "two clients behind a proxy on the host are counted apart",
      one.at(-1) === 429 && one[2] !== 429 && other !== 429,
      `one client's four sign-ins answered ${one.join(", ")}; another's first ${other}`
    );
  } finally {
    await run([...docker, "down", "-v"]);
  }
}

if (import.meta.main) {
  keepRaaqebLines();
  const dataDir = `${scratch}/data`;
  await seedExampleInstall(dataDir);
  const opened = await openStorage({
    backend: "sqlite",
    file: `${dataDir}/raaqeb.sqlite`,
  });
  if (!opened.ok) {
    throw new Error(opened.message);
  }
  await opened.storage.settings.set(requestLogEnabled, true);
  const { storage } = opened;
  // A hundred heartbeat monitors, as one server's cron jobs have.
  const tokens = await Promise.all(
    Array.from({ length: 100 }, async (_, each) => {
      const { id } = await storage.monitors.create({
        channels: [],
        config: {
          schedule: { everyMs: 300_000, kind: "every" },
          type: "heartbeat",
        },
        events: [...monitorEventKinds],
        intervalMs: 60_000,
        name: `Job ${each + 1}`,
        retries: 2,
        tags: [],
        timeoutMs: 10_000,
      });
      return (await storage.monitors.heartbeatTokenOf(id)) ?? "";
    })
  );
  await opened.storage.close();
  await Bun.write(`${scratch}/nine-mebibytes`, new Uint8Array(9 * 1024 * 1024));
  await Bun.write(`${scratch}/hundred-kibibytes`, new Uint8Array(100 * 1024));
  const assets = await Array.fromAsync(
    new Bun.Glob("assets/*.js").scan({ cwd: `${buildDir}/client` })
  );
  const [largest] = assets.toSorted(
    (a, b) =>
      Bun.file(`${buildDir}/client/${b}`).size -
      Bun.file(`${buildDir}/client/${a}`).size
  );
  const raaqeb = freePort();
  const main = await builtMain();
  const running = await main(
    [
      "--port",
      String(raaqeb),
      "--host",
      "127.0.0.1",
      "--data-dir",
      dataDir,
      "--trusted-proxies",
      "127.0.0.1",
    ],
    {},
    buildDir
  );
  if (!running || typeof running === "number" || !largest) {
    throw new Error("the built install did not start: run bun run build first");
  }
  try {
    const asked = Bun.argv.slice(2);
    for (const kind of ["caddy", "nginx"] as const) {
      if (asked.length > 0 && !asked.includes(kind)) {
        continue;
      }
      // biome-ignore lint/performance/noAwaitInLoops: one proxy at a time, so each sees only its own requests
      await check(kind, raaqeb, tokens, `/${largest}`);
    }
    if (asked.length === 0 || asked.includes("compose")) {
      await compose();
    }
  } finally {
    await running.stop();
  }
  say(failed ? "a claim did not hold" : "every claim held");
  process.exit(failed ? 1 : 0);
}

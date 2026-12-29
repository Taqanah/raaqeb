/**
 * `bun bench/floor/compare.ts <fixed|throughput|capacity|day> <label>=<image>[@<checkout>]...`, then
 * `report`: several images in turn, on four cores. `@<checkout>` seeds an older release from its own
 * code. `--runs`, `--at-once`, `--stand-ins`, `--wiring`, and `--user=0:0` under rootless Podman.
 */

import { type CompareRow, compareReport } from "./compare-report.ts";
import { containerNames, partId } from "./container.ts";
import { sweepLengths, wiringPhaseSeconds } from "./flags.ts";
import { cgroupDirectory, cpuList, keyedValue, machineOf } from "./host.ts";
import type { Part } from "./phases.ts";
import { defaultRunFlags } from "./results.ts";

const bench = import.meta.dir;
const repo = Bun.fileURLToPath(new URL("../..", import.meta.url)).replace(
  /\/$/,
  ""
);
const rowsFolder = `${bench}/results/compare`;
const parts = ["fixed", "throughput", "capacity", "day"] as const;
type PartName = (typeof parts)[number];
const sideWord = /^([a-z0-9-]+)=([^@]+)(?:@(.+))?$/;

/** The CPU of each install and the list the stand-ins run on: the last whole cores, an efficiency core on a hybrid CPU, with each install's thread sibling left idle; nothing when no core would be left for the stand-ins. */
export function placed(
  siblings: readonly string[],
  atom: readonly number[],
  atOnce: number
): { installs: number[]; standIns: string } | undefined {
  const cores = [...new Set(siblings.map((group) => group.trim()))]
    .map(cpuList)
    .sort((a, b) => (a[0] ?? 0) - (b[0] ?? 0));
  const able = cores.filter(
    ([cpu]) => atom.length === 0 || (cpu !== undefined && atom.includes(cpu))
  );
  const taken = able.slice(-atOnce);
  const rest = cores.filter((core) => !taken.includes(core)).flat();
  if (taken.length < atOnce || rest.length === 0) {
    return undefined;
  }
  return {
    installs: taken.flatMap(([cpu]) => (cpu === undefined ? [] : [cpu])),
    standIns: rest.sort((a, b) => a - b).join(","),
  };
}

const args = Bun.argv.slice(2);
const flag = (name: string) =>
  args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);

async function load(): Promise<number[]> {
  const text = await Bun.file("/proc/loadavg").text();
  return text.split(" ").slice(0, 3).map(Number);
}

async function readPlacement(atOnce: number) {
  const cpu = "/sys/devices/system/cpu";
  const online = cpuList(await Bun.file(`${cpu}/online`).text());
  const siblings = await Promise.all(
    online.map((each) =>
      Bun.file(`${cpu}/cpu${each}/topology/thread_siblings_list`)
        .text()
        .catch(() => String(each))
    )
  );
  const atom = await Bun.file("/sys/devices/cpu_atom/cpus")
    .text()
    .catch(() => "");
  return placed(siblings, cpuList(atom), atOnce);
}

/** Reads the install's anonymous memory every second until `stop`: what it holds itself, without the page cache its cgroup is charged for. */
function sampleAnonymous(app: string) {
  const samples: { anon: number; at: number }[] = [];
  let running = true;
  let directory: string | undefined;
  const loop = (async () => {
    while (running) {
      // biome-ignore lint/performance/noAwaitInLoops: one reading a second, in order
      await Bun.sleep(1000);
      if (!directory) {
        const pid = Number(
          await Bun.$`docker inspect -f ${"{{.State.Pid}}"} ${app}`
            .nothrow()
            .quiet()
            .text()
        );
        directory = pid
          ? cgroupDirectory(
              await Bun.file(`/proc/${pid}/cgroup`)
                .text()
                .catch(() => "")
            )
          : undefined;
        continue;
      }
      const stat = await Bun.file(`${directory}/memory.stat`)
        .text()
        .catch(() => "");
      const anon = keyedValue(stat, "anon");
      if (anon !== undefined) {
        samples.push({ anon, at: Date.now() });
      }
    }
  })();
  return async () => {
    running = false;
    await loop;
    return samples;
  };
}

/** One part of one image on one CPU, as the row the report reads. */
async function measure(
  name: PartName,
  side: { checkout: string; image: string; label: string },
  run: number,
  cpu: number,
  standIns: string
): Promise<CompareRow> {
  const wiring = args.includes("--wiring");
  // The checkout's own harness, so its migrations and its fleet are the ones the image knows.
  const phases: typeof import("./phases.ts") = await import(
    `${side.checkout}/bench/floor/phases.ts`
  );
  const stamp = `cmp-${Date.now().toString(36)}-${cpu}`;
  const folder = `${bench}/results/compare/logs/${stamp}-${side.label}`;
  await Bun.$`mkdir -p ${folder}`;
  const flags = {
    ...defaultRunFlags,
    ...(wiring && {
      daySeconds: wiringPhaseSeconds.day,
      idleSeconds: wiringPhaseSeconds.idle,
      loadSeconds: wiringPhaseSeconds.load,
    }),
    image: side.image,
    passThrough: [],
    runs: 1,
    standIn: false,
    standIns,
    variants: ["sqlite" as const],
    wiring,
  };
  const part: Part = {
    cpu,
    folder,
    invocation: {
      bench: `${side.checkout}/bench/floor`,
      commit: "",
      cores: { kind: "uniform", measured: [cpu], standIns },
      dirty: false,
      fixtures: `${side.checkout}/src/server/checks/fixtures`,
      flags,
      images: { musl: undefined, postgres: undefined, sqlite: side.image },
      links: [],
      machine: machineOf({
        cores: navigator.hardwareConcurrency,
        cpuinfo: await Bun.file("/proc/cpuinfo").text(),
        kernel: await Bun.file("/proc/sys/kernel/osrelease").text(),
        meminfo: await Bun.file("/proc/meminfo").text(),
      }),
      previousFit: null,
      repo: side.checkout,
      stamp,
      sweeps: sweepLengths(wiring),
      user:
        flag("user") ?? `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
    },
    run,
    variant: "sqlite",
  };
  const row = {
    at: new Date().toISOString(),
    cpu,
    image: side.image,
    label: side.label,
    loadBefore: await load(),
    machine: part.invocation.machine.cpu,
    run,
    wiring,
  };
  if (name === "throughput") {
    const throughput = await phases.runThroughput(part);
    return { ...row, loadAfter: await load(), part: name, throughput };
  }
  if (name === "capacity") {
    const capacity = await phases.runCapacity(part);
    return { ...row, capacity, loadAfter: await load(), part: name };
  }
  if (name === "day") {
    const { samples: _, ...day } = await phases.runDay(part);
    return { ...row, day, loadAfter: await load(), part: name };
  }
  const anonymous = sampleAnonymous(
    containerNames(partId(stamp, run, "sqlite", "fixed")).app
  );
  const { fixed } = await phases.runFixed(part).finally(anonymous);
  const { lateness: _, samples, ...rest } = fixed;
  // The load phase ends with the last host sample, and the idle phase with the load's start.
  const end = samples.host.at(-1)?.at ?? 0;
  const loadFrom = end - flags.loadSeconds * 1000;
  const idleFrom = loadFrom - flags.idleSeconds * 1000;
  const anon = await anonymous();
  const between = (from: number, to: number) =>
    anon.filter(({ at }) => at >= from && at < to).map((each) => each.anon);
  return {
    ...row,
    anonymous: {
      idle: between(idleFrom, loadFrom),
      load: between(loadFrom, end),
    },
    fixed: rest,
    loadAfter: await load(),
    part: name,
  };
}

/** Every row under the folder, a file each command. */
async function readRows(): Promise<CompareRow[]> {
  const files = await Array.fromAsync(
    new Bun.Glob("*.jsonl").scan({ absolute: true, cwd: rowsFolder })
  ).catch(() => []);
  const texts = await Promise.all(
    files.sort().map((file) => Bun.file(file).text())
  );
  return texts
    .join("")
    .split("\n")
    .filter((line) => line !== "")
    .map((line): CompareRow => JSON.parse(line));
}

/** Runs the command line; answers the exit code: 0 done, 1 a part failed, 2 a refused command line. */
async function main(): Promise<number> {
  const [asked, ...named] = args.filter((arg) => !arg.startsWith("--"));
  if (asked === "report") {
    process.stdout.write(compareReport(await readRows()));
    return 0;
  }
  const name = parts.find((part) => part === asked);
  const sides = named.map((side) => {
    const [, label = "", image = "", checkout] = sideWord.exec(side) ?? [];
    return { checkout: checkout ?? repo, image, label };
  });
  const atOnce = Number(flag("at-once") ?? 1);
  const cores = await readPlacement(atOnce);
  if (!(name && cores) || sides.length === 0 || sides.some((s) => !s.label)) {
    process.stderr.write(
      `usage: bun bench/floor/compare.ts ${parts.join("|")}|report <label>=<image>[@<checkout>]... [--runs=3] [--at-once=1] [--user=0:0] [--stand-ins=0-5] [--wiring]\n`
    );
    return 2;
  }
  const written: CompareRow[] = [];
  const file = `${rowsFolder}/${Date.now()}-${process.pid}-${name}.jsonl`;
  let failed = 0;
  for (let run = 1; run <= Number(flag("runs") ?? 3); run += 1) {
    // Each run starts with another image, so none always takes the first place or the same core.
    const order = sides.map(
      (_, index) => sides[(index + run - 1) % sides.length] ?? sides[0]
    );
    for (let from = 0; from < order.length; from += atOnce) {
      const batch = order.slice(from, from + atOnce).flatMap((s) => s ?? []);
      // biome-ignore lint/performance/noAwaitInLoops: installs beyond --at-once wait, so none shares the machine
      const rows = await Promise.allSettled(
        batch.map((side, index) =>
          measure(
            name,
            side,
            run,
            cores.installs[index] ?? 0,
            flag("stand-ins") ?? cores.standIns
          )
        )
      );
      for (const [index, row] of rows.entries()) {
        const of = `${name} ${batch[index]?.label} run ${run}`;
        if (row.status === "rejected") {
          failed = 1;
          process.stderr.write(`${of} failed: ${row.reason}\n`);
        } else {
          written.push(row.value);
          process.stdout.write(`${of} written\n`);
        }
      }
      // After each batch, so an interrupted comparison keeps what it measured.
      await Bun.write(
        file,
        written.map((row) => `${JSON.stringify(row)}\n`).join("")
      );
    }
  }
  return failed;
}

if (import.meta.main) {
  process.exit(await main());
}

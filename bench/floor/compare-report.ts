/** The tables `compare.ts report` prints: one line an image, each figure the mean of its runs with the lowest and the highest. */
import type {
  CapacitySweep,
  DayRun,
  FixedRun,
  Throughput,
  ThroughputPath,
} from "./results.ts";

interface Common {
  readonly at: string;
  readonly cpu: number;
  readonly image: string;
  readonly label: string;
  /** The machine's load averages when the part ended. */
  readonly loadAfter: readonly number[];
  /** The machine's load averages when the part began. */
  readonly loadBefore: readonly number[];
  readonly machine: string;
  readonly run: number;
  readonly wiring: boolean;
}

/** One part of one image, as `compare.ts` writes it. */
export type CompareRow = Common &
  (
    | {
        /** The install's anonymous memory each second of the two phases, in bytes. */
        readonly anonymous: {
          readonly idle: readonly number[];
          readonly load: readonly number[];
        };
        readonly fixed: Omit<FixedRun, "lateness" | "samples">;
        readonly part: "fixed";
      }
    | { readonly part: "throughput"; readonly throughput: Throughput }
    | { readonly capacity: CapacitySweep; readonly part: "capacity" }
    | { readonly day: Omit<DayRun, "samples">; readonly part: "day" }
  );

type RowOf<P extends CompareRow["part"]> = Extract<CompareRow, { part: P }>;
type Column<R> = readonly [
  title: string,
  read: (row: R) => number | null | undefined,
  digits: number,
];

const megabyte = 1_048_576;
const mean = (values: readonly number[]) =>
  values.length === 0
    ? null
    : values.reduce((sum, value) => sum + value, 0) / values.length;
const mb = (bytes: number | null | undefined) =>
  typeof bytes === "number" ? bytes / megabyte : null;
const percent = (share: number | null | undefined) =>
  typeof share === "number" ? share * 100 : null;

/** The mean of the values there are, and their range when there is more than one; a dash for none. */
export function spread(
  values: readonly (number | null | undefined)[],
  digits: number
): string {
  const known = values.filter((value) => typeof value === "number");
  const middle = mean(known);
  if (middle === null) {
    return "-";
  }
  const missing =
    known.length < values.length ? `, ${known.length} of ${values.length}` : "";
  return known.length === 1
    ? `${middle.toFixed(digits)}${missing}`
    : `${middle.toFixed(digits)} (${Math.min(...known).toFixed(digits)} to ${Math.max(...known).toFixed(digits)}${missing})`;
}

const fixedColumns: readonly Column<RowOf<"fixed">>[] = [
  ["first healthy answer, ms", (row) => row.fixed.coldStartMs, 0],
  ["at rest: anonymous MB", (row) => mb(mean(row.anonymous.idle)), 1],
  ["RSS MB", (row) => mb(row.fixed.phases.idle.vmRss?.median), 1],
  ["CPU %", (row) => percent(row.fixed.phases.idle.cpuShare), 2],
  ["under load: anonymous MB", (row) => mb(mean(row.anonymous.load)), 1],
  ["highest", (row) => mb(Math.max(...row.anonymous.load)), 1],
  ["RSS MB", (row) => mb(row.fixed.phases.load.vmRss?.median), 1],
  ["CPU %", (row) => percent(row.fixed.phases.load.cpuShare), 2],
  ["p50 ms", (row) => row.fixed.load?.latencyMs?.p50, 2],
  ["p99 ms", (row) => row.fixed.load?.latencyMs?.p99, 2],
  ["peak with page cache MB", (row) => mb(row.fixed.memoryPeak), 1],
];

const path = (
  name: ThroughputPath,
  title: string
): Column<RowOf<"throughput">> => [
  `${title}, requests/s`,
  (row) => row.throughput.paths[name]?.requestsPerSecond,
  0,
];
const throughputColumns: readonly Column<RowOf<"throughput">>[] = [
  path("hit", "page from the memo"),
  path("notModified", "304"),
  path("perChange", "page while a monitor fails"),
  path("uncached", "page rendered each time"),
  ["peak MB", (row) => mb(row.throughput.memoryPeak), 1],
];

const capacityColumns: readonly Column<RowOf<"capacity">>[] = [
  ["monitors that fit, every 20 s", (row) => row.capacity.monitorsThatFit, 0],
];

const dayColumns: readonly Column<RowOf<"day">>[] = [
  ["CPU %", (row) => percent(row.day.phase.cpuShare), 2],
  ["RSS MB, first quarter", (row) => mb(row.day.quarters[0]), 1],
  ["last quarter", (row) => mb(row.day.quarters.at(-1)), 1],
  ["peak MB", (row) => mb(row.day.memoryPeak), 1],
];

function table<R extends CompareRow>(
  title: string,
  rows: readonly R[],
  columns: readonly Column<R>[]
): string {
  if (rows.length === 0) {
    return "";
  }
  const labels = [...new Set(rows.map((row) => row.label))];
  const lines = labels.map((label) => {
    const own = rows.filter((row) => row.label === label);
    return `| ${label} | ${own.length} | ${columns.map(([, read, digits]) => spread(own.map(read), digits)).join(" | ")} | ${spread(
      own.flatMap((row) => [row.loadBefore[0], row.loadAfter[0]]),
      1
    )} |`;
  });
  const heads = ["build", "runs", ...columns.map(([head]) => head), "load"];
  return `${title}\n\n| ${heads.join(" | ")} |\n|${heads.map(() => "---").join("|")}|\n${lines.join("\n")}\n\n`;
}

/** Every part's table, wiring runs left out; the installs that did not end cleanly are named under them. */
export function compareReport(all: readonly CompareRow[]): string {
  const rows = all.filter((row) => !row.wiring);
  const of = <P extends CompareRow["part"]>(part: P) =>
    rows.filter((row): row is RowOf<P> => row.part === part);
  const broken = of("fixed").filter(
    ({ fixed }) =>
      fixed.oom !== "none" ||
      fixed.exitCode !== 0 ||
      fixed.load === null ||
      fixed.load.serverErrors > 0 ||
      Object.keys(fixed.load.errors).length > 0
  );
  return [
    table(
      "## At rest and under 20 requests a second",
      of("fixed"),
      fixedColumns
    ),
    table("## Throughput", of("throughput"), throughputColumns),
    table("## Capacity", of("capacity"), capacityColumns),
    table("## The accelerated day", of("day"), dayColumns),
    ...broken.map(
      (row) =>
        `NOT CLEAN: ${row.label} run ${row.run}: oom ${row.fixed.oom}, exit ${row.fixed.exitCode}, load ${JSON.stringify(row.fixed.load)}\n`
    ),
  ].join("");
}

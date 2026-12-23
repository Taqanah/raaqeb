import { describe, expect, test } from "bun:test";
import { placed } from "./compare.ts";
import { type CompareRow, compareReport } from "./compare-report.ts";

const fourCores = ["0,4", "1,5", "2,6", "3,7", "0,4", "1,5", "2,6", "3,7"];

describe("where a comparison puts its containers", () => {
  test("an install takes the last whole core, and its thread sibling stays idle", () => {
    expect(placed(fourCores, [], 1)).toEqual({
      installs: [3],
      standIns: "0,1,2,4,5,6",
    });
  });

  test("a hybrid CPU's installs take efficiency cores, one each", () => {
    expect(placed(["0-1", "0-1", "2", "3", "4"], [2, 3, 4], 2)).toEqual({
      installs: [3, 4],
      standIns: "0,1,2",
    });
  });

  test("a machine with no core left for the stand-ins is refused", () => {
    expect(placed(fourCores, [], 3)?.standIns).toBe("0,4");
    expect(placed(fourCores, [], 4)).toBeUndefined();
  });
});

describe("the comparison's tables", () => {
  const capacity = (
    label: string,
    fits: number,
    wiring = false
  ): CompareRow => ({
    at: "2026-12-22T00:00:00.000Z",
    capacity: {
      atCeiling: false,
      intervalSeconds: 20,
      monitorsThatFit: fits,
      steps: [],
    },
    cpu: 3,
    image: "raaqeb",
    label,
    loadAfter: [2, 0, 0],
    loadBefore: [1, 0, 0],
    machine: "a CPU",
    part: "capacity",
    run: 1,
    wiring,
  });

  test("one line a build: the mean of its runs with their range, and the machine's load", () => {
    expect(
      compareReport([
        capacity("jit", 1600),
        capacity("aot", 3200),
        capacity("jit", 3200),
      ])
    ).toContain(
      "| jit | 2 | 2400 (1600 to 3200) | 1.5 (1.0 to 2.0) |\n| aot | 1 | 3200 | 1.5 (1.0 to 2.0) |"
    );
  });

  test("a run with short phases is left out", () => {
    expect(compareReport([capacity("jit", 1600)])).toContain("jit");
    expect(compareReport([capacity("jit", 1600, true)])).toBe("");
  });
});

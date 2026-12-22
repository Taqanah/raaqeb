/**
 * Which of the monitors a monitor depends on may hold its notifications (CONTEXT.md "Dependency"):
 * each one that exists, less every one on a cycle with it, since two monitors waiting for each
 * other would silence both. No I/O.
 */
import type { Monitor } from "@/shared/schemas/monitor.ts";

/** Each monitor's parents that may hold it, by its id; a monitor with none is absent. */
export function holdingParents(
  monitors: readonly Pick<Monitor, "dependsOn" | "id">[]
): Map<string, readonly string[]> {
  const named = new Map(
    monitors.map((monitor) => [monitor.id, monitor.dependsOn ?? []])
  );
  // ponytail: one walk up from each parent, a few steps where services stand behind one or two others; reachability worked out once per monitor if an install ever chains hundreds.
  /** Whether `from` depends on `to`, directly or through others. */
  const reaches = (from: string, to: string, seen: Set<string>): boolean => {
    if (from === to) {
      return true;
    }
    if (seen.has(from)) {
      return false;
    }
    seen.add(from);
    return (named.get(from) ?? []).some((next) => reaches(next, to, seen));
  };
  const holding = new Map<string, readonly string[]>();
  for (const [id, parents] of named) {
    const kept = parents.filter(
      (parent) => named.has(parent) && !reaches(parent, id, new Set())
    );
    if (kept.length > 0) {
      holding.set(id, kept);
    }
  }
  return holding;
}

/**
 * A window's reach (CONTEXT.md "Maintenance window") reads the links as they are now, since no link
 * history is kept, but on a sealed day, whose own observed time tells. Pure: every record and `now`
 * are parameters.
 */
import { utcDayStart } from "@/shared/domain/retention.ts";
import {
  byUtcDay,
  type ObservedHour,
  type Span,
} from "@/shared/domain/uptime.ts";
import type { Component } from "@/shared/schemas/component.ts";
import type {
  MaintenanceWindow,
  WindowCover,
} from "@/shared/schemas/maintenance.ts";
import type { StoredMonitor } from "@/shared/schemas/monitor.ts";
import { rollupSpanMs } from "@/shared/schemas/rollup.ts";
import { unionLength } from "./uptime.ts";

/** A window as its reach reads it. */
export type WindowReach = Pick<
  MaintenanceWindow,
  "componentIds" | "endsAt" | "id" | "stage" | "startsAt"
>;

/** A component's links as reach reads them. */
export type ComponentLinks = Pick<Component, "id" | "monitorIds">;

const inProgress = (window: WindowReach) => window.stage === "in_progress";

/** The components under maintenance now: every one a window in progress affects. */
export function underMaintenance(windows: readonly WindowReach[]): Set<string> {
  return new Set(
    windows.filter(inProgress).flatMap((each) => each.componentIds)
  );
}

/** The monitors covered now: every one linked to a component under maintenance. */
export function coveredMonitors(
  windows: readonly WindowReach[],
  components: readonly ComponentLinks[]
): Set<string> {
  const held = underMaintenance(windows);
  return new Set(
    components
      .filter((component) => held.has(component.id))
      .flatMap((component) => component.monitorIds)
  );
}

/** When the last window in progress that covers the monitor ends; nothing when none does. */
export function coveredUntil(
  windows: readonly WindowReach[],
  components: readonly ComponentLinks[],
  monitorId: string
): number | undefined {
  const ends = windows
    .filter((window) => coveredMonitors([window], components).has(monitorId))
    .map((window) => window.endsAt);
  return ends.length === 0 ? undefined : Math.max(...ends);
}

/** The spans each component spent under maintenance up to `now`, by component id: every started window's, from its start to its end or now. */
export function maintenanceSpans(
  windows: readonly WindowReach[],
  now: number
): Map<string, Span[]> {
  const spans = new Map<string, Span[]>();
  for (const window of windows) {
    const span = { from: window.startsAt, to: Math.min(window.endsAt, now) };
    if (window.stage === "scheduled" || span.from >= span.to) {
      continue;
    }
    for (const id of window.componentIds) {
      spans.set(id, [...(spans.get(id) ?? []), span]);
    }
  }
  return spans;
}

/** The spans each monitor was covered up to `now`, by monitor id, through the components linked to it now. */
export function coveredSpans(
  windows: readonly WindowReach[],
  components: readonly ComponentLinks[],
  now: number
): Map<string, Span[]> {
  const byComponent = maintenanceSpans(windows, now);
  const spans = new Map<string, Span[]>();
  for (const component of components) {
    const held = byComponent.get(component.id) ?? [];
    for (const id of held.length > 0 ? component.monitorIds : []) {
      spans.set(id, [...(spans.get(id) ?? []), ...held]);
    }
  }
  return spans;
}

/** The windows as they covered the monitors: what was kept of each, and for one that ran before Raaqeb kept any, the links as they are now. */
export interface MonitorReach {
  /** Whether the window covered the monitor. */
  readonly covered: (window: WindowReach, monitorId: string) => boolean;
  /** The spans kept of the monitor. */
  readonly kept: (monitorId: string) => readonly Span[];
  /** The spans of `unkept` on the components linked to the monitor now. */
  readonly linked: (monitorId: string) => readonly Span[];
  /** The windows nothing was kept of. */
  readonly unkept: readonly WindowReach[];
}

export function reachOf(
  {
    covers,
    links,
    windows,
  }: {
    readonly covers: readonly WindowCover[];
    readonly links: readonly ComponentLinks[];
    readonly windows: readonly WindowReach[];
  },
  now: number
): MonitorReach {
  const known = new Map<string, Set<string>>();
  const kept = new Map<string, Span[]>();
  for (const { spans, windowId } of covers) {
    known.set(windowId, new Set(spans.flatMap(({ monitorIds }) => monitorIds)));
    for (const { from, monitorIds, to } of spans) {
      for (const id of from < now ? monitorIds : []) {
        const own = kept.get(id) ?? [];
        own.push({ from, to: Math.min(to, now) });
        kept.set(id, own);
      }
    }
  }
  const unkept = windows.filter(({ id }) => !known.has(id));
  const linked = coveredSpans(unkept, links, now);
  const through = new Map<string, Set<string>>();
  for (const { id, monitorIds } of links) {
    for (const each of monitorIds) {
      through.set(each, (through.get(each) ?? new Set()).add(id));
    }
  }
  return {
    covered: (window, monitorId) =>
      known.get(window.id)?.has(monitorId) ??
      window.componentIds.some((id) => through.get(monitorId)?.has(id)),
    kept: (monitorId) => kept.get(monitorId) ?? [],
    linked: (monitorId) => linked.get(monitorId) ?? [],
    unkept,
  };
}

/** The time of a pause still running, which is no data however long a silence the monitor's schedule allows. */
export function runningPause(
  { pausedAt }: Pick<StoredMonitor, "pausedAt">,
  now: number
): Span[] {
  return pausedAt === undefined ? [] : [{ from: pausedAt, to: now }];
}

/** The parts of the spans inside one stretch. */
function within(spans: readonly Span[], { from, to }: Span): Span[] {
  return spans
    .filter((span) => span.from < to && span.to > from)
    .map((span) => ({
      from: Math.max(span.from, from),
      to: Math.min(span.to, to),
    }));
}

/**
 * The spans one monitor was covered: those kept of it, and for a window nothing was kept of, through
 * its links now, but on a sealed day as it was sealed: read from the time each hour, or the day once
 * its hours are deleted, was not observed for.
 */
export function coveredWhenSealed(input: {
  /** The monitor's sealed days, and the hours read of them. */
  readonly days: readonly ObservedHour[];
  readonly hours: readonly ObservedHour[];
  readonly monitorId: string;
  readonly now: number;
  readonly reach: MonitorReach;
}): Span[] {
  const { monitorId, now, reach } = input;
  const kept = byUtcDay(reach.kept(monitorId));
  const { unkept: windows } = reach;
  if (windows.length === 0) {
    return kept;
  }
  const linked = reach.linked(monitorId);
  const covered = (from: number, length: number, observedMs?: number) => {
    const stretch = { from, to: from + length };
    const byLinks = within(linked, stretch);
    if (observedMs === undefined) {
      return byLinks;
    }
    const missing = length - observedMs;
    const known = within(kept, stretch);
    const explains = (spans: readonly Span[]) =>
      unionLength([...known, ...spans]) === missing;
    // First, or a window as long on another component would hide real downtime.
    if (explains(byLinks)) {
      return byLinks;
    }
    const inside = windows.filter(
      ({ endsAt, startsAt }) => startsAt < stretch.to && endsAt > from
    );
    const others = new Map(
      [...maintenanceSpans(inside, now).values()]
        .map((spans) => within(spans, stretch))
        .filter(explains)
        .map((spans) => [JSON.stringify(spans), spans])
    );
    const [only] = others.values();
    // A window longer than what is missing did not cover it.
    return only && others.size === 1
      ? only
      : byLinks.filter((span) => span.to - span.from <= missing);
  };
  const { day, hour } = rollupSpanMs;
  const hours = new Map(input.hours.map((each) => [each.at, each.observedMs]));
  const read = new Set(input.hours.map(({ at }) => utcDayStart(at)));
  const sealed = new Set(input.days.map(({ at }) => at));
  return [
    ...kept,
    ...input.days.flatMap(({ at, observedMs }) =>
      read.has(at)
        ? Array.from({ length: day / hour }, (_, index) => {
            const from = at + index * hour;
            return covered(from, hour, hours.get(from));
          }).flat()
        : covered(at, day, observedMs)
    ),
    ...byUtcDay(linked).filter((span) => !sealed.has(utcDayStart(span.from))),
  ];
}

/** When the scheduler next moves a window: the soonest start of a scheduled one or end of one in progress; nothing when none is left to move. */
export function nextEdge(windows: readonly WindowReach[]): number | undefined {
  const edges = windows.flatMap((window) => {
    if (window.stage === "scheduled") {
      return [window.startsAt];
    }
    return window.stage === "in_progress" ? [window.endsAt] : [];
  });
  return edges.length === 0 ? undefined : Math.min(...edges);
}

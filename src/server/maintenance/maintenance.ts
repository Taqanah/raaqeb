/**
 * The maintenance module (CONTEXT.md "Maintenance window"): what
 * the admin's server functions call to list, read, schedule, edit, end and
 * cancel maintenance windows. What may change follows the stage the
 * scheduler moved the window to: everything while scheduled; the title,
 * the message and the end while in progress, where "end now" sets the end
 * to now and the scheduler completes it at its next tick; the title and
 * the message once completed. Only a scheduled window may be cancelled,
 * which deletes it. Scheduling, an edit that moves
 * the start or the end, and a cancel are subscriber events. A save
 * written from a read the scheduler overtook is refused as changed. Every
 * write moves the change
 * counter, since a window is public content. Every function
 * answers a result and never throws.
 */

import { type Announce, announceNothing } from "@/server/notify/subscribers.ts";
import {
  corruptRecord,
  readComponentStatuses,
} from "@/server/pages/components.ts";
import { languageRefusal } from "@/server/settings/language.ts";
import {
  NoWindowComponentError,
  type WindowEdit,
} from "@/server/storage/maintenance.ts";
import type { Storage } from "@/server/storage/storage.ts";
import {
  runningEnd,
  type TimesRefusal,
  windowTimes,
} from "@/shared/domain/maintenance.ts";
import { nextOccurrenceStart } from "@/shared/domain/series.ts";
import { type Content, hasAny } from "@/shared/schemas/content.ts";
import { type Invalid, invalidAt } from "@/shared/schemas/issue.ts";
import type {
  MaintenanceComponent,
  MaintenanceDeleteResult,
  MaintenanceEditInput,
  MaintenanceInput,
  MaintenanceListItem,
  MaintenanceListResult,
  MaintenancePageResult,
  MaintenanceSaveResult,
  MaintenanceSeriesItem,
  MaintenanceStage,
  MaintenanceWindow,
  NewMaintenanceResult,
} from "@/shared/schemas/maintenance.ts";

export type MaintenanceStorage = Pick<
  Storage,
  | "bump"
  | "checks"
  | "components"
  | "incidents"
  | "maintenance"
  | "monitors"
  | "outages"
  | "settings"
>;

const unavailable = { ok: false, reason: "unavailable" } as const;
const notFound = { ok: false, reason: "not_found" } as const;

/** A window or series that names no component that exists. */
export const noComponentNamed = invalidAt({
  code: "no_component",
  path: ["componentIds"],
});

/** The refusal naming the time a window's times were refused for. */
const invalidTimes = (code: TimesRefusal): Invalid =>
  invalidAt({ code, path: [code === "start_past" ? "startsAt" : "endsAt"] });
const changed = { ok: false, reason: "changed" } as const;

/** A failed read's result: the record this version cannot read, or unavailable. */
export function failedRead(
  error: unknown
):
  | { readonly ok: false; readonly reason: "unavailable" }
  | { readonly ok: false; readonly reason: "corrupt"; readonly id: string } {
  const id = corruptRecord(error);
  return id === undefined ? unavailable : { id, ok: false, reason: "corrupt" };
}

/** Every component with its status now, in creation order; throws what the storage throws. */
export async function componentsNow(
  storage: MaintenanceStorage
): Promise<MaintenanceComponent[]> {
  const { components, statuses } = await readComponentStatuses(storage);
  return components.map((component) => ({
    id: component.id,
    name: component.name,
    status: statuses.get(component.id) ?? component.status,
  }));
}

/** Where a window sits on the list: in progress, then scheduled, then completed. */
const stageOrder: Readonly<Record<MaintenanceStage, number>> = {
  completed: 2,
  in_progress: 0,
  scheduled: 1,
};

/** Within its stage: in progress ending soonest first, scheduled starting soonest first, completed newest first. */
function byStage(a: MaintenanceListItem, b: MaintenanceListItem): number {
  if (a.stage !== b.stage) {
    return stageOrder[a.stage] - stageOrder[b.stage];
  }
  if (a.stage === "in_progress") {
    return a.endsAt - b.endsAt;
  }
  return a.stage === "scheduled"
    ? a.startsAt - b.startsAt
    : b.endsAt - a.endsAt;
}

/** The affected components that still exist, with their names. */
function affectedOf(
  componentIds: readonly string[],
  names: ReadonlyMap<string, Content>
): MaintenanceListItem["components"] {
  return componentIds.flatMap((id) => {
    const name = names.get(id);
    return name === undefined ? [] : [{ id, name }];
  });
}

/** A window as the list shows it, by the names of the components that exist. */
export function listItemOf(
  window: MaintenanceWindow,
  names: ReadonlyMap<string, Content>
): MaintenanceListItem {
  return {
    components: affectedOf(window.componentIds, names),
    endsAt: window.endsAt,
    id: window.id,
    ...(window.seriesId === undefined ? {} : { seriesId: window.seriesId }),
    stage: window.stage,
    startsAt: window.startsAt,
    title: window.title,
  };
}

/** The list: in progress first, then scheduled ones soonest first, then completed ones newest first, with their affected components' names. */
export async function listWindows(
  storage: MaintenanceStorage,
  now: number
): Promise<MaintenanceListResult> {
  try {
    const [windows, series, components] = await Promise.all([
      storage.maintenance.list(),
      storage.maintenance.listSeries(),
      storage.components.list(),
    ]);
    const names = new Map(components.map((each) => [each.id, each.name]));
    const items = windows.map((window) => listItemOf(window, names));
    return {
      list: {
        anyComponent: components.length > 0,
        now,
        series: series.map((each): MaintenanceSeriesItem => {
          const scheduled = windows
            .filter(
              (window) =>
                window.seriesId === each.id && window.stage === "scheduled"
            )
            .map((window) => window.startsAt);
          return {
            components: affectedOf(each.componentIds, names),
            id: each.id,
            next:
              scheduled.length > 0
                ? Math.min(...scheduled)
                : nextOccurrenceStart(each.recurrence, each.scheduledUntil),
            recurrence: each.recurrence,
            title: each.title,
          };
        }),
        windows: items.toSorted(byStage),
      },
      ok: true,
    };
  } catch (error) {
    return failedRead(error);
  }
}

/** The new-window page's read: every component with its status now. */
export async function readNewWindow(
  storage: MaintenanceStorage,
  now: number
): Promise<NewMaintenanceResult> {
  try {
    return {
      form: { components: await componentsNow(storage), now },
      ok: true,
    };
  } catch (error) {
    return failedRead(error);
  }
}

/** A window's page: the window and every component with its status now. */
export async function readWindow(
  storage: MaintenanceStorage,
  id: string,
  now: number
): Promise<MaintenancePageResult> {
  try {
    const window = await storage.maintenance.find(id);
    if (!window) {
      return notFound;
    }
    const series =
      window.seriesId === undefined
        ? undefined
        : await storage.maintenance.findSeries(window.seriesId);
    return {
      ok: true,
      page: {
        components: await componentsNow(storage),
        now,
        ...(series ? { series: { id: series.id, title: series.title } } : {}),
        window,
      },
    };
  } catch (error) {
    return failedRead(error);
  }
}

/** Why a window's or a series' text is refused: a title without the install language's, or a message written only in another. */
export function textRefusal(
  storage: Pick<Storage, "settings">,
  { message, title }: Pick<MaintenanceInput, "message" | "title">
): Promise<Invalid | undefined> {
  return languageRefusal(storage, {
    message: hasAny(message) ? message : undefined,
    title,
  });
}

/** Schedules a window; times in the past, an end not after the start, or no component that exists are refused as invalid. Its subscribers hear "maintenance scheduled" through `announce`, unless it starts in the current minute. */
export async function createWindow(
  storage: MaintenanceStorage,
  input: MaintenanceInput,
  now: number,
  announce: Announce = announceNothing
): Promise<MaintenanceSaveResult> {
  const times = windowTimes(input.startsAt, input.endsAt, now);
  if (!times.ok) {
    return invalidTimes(times.refusal);
  }
  try {
    const wrong = await textRefusal(storage, input);
    if (wrong) {
      return wrong;
    }
    const window = await storage.maintenance.create({
      componentIds: input.componentIds,
      endsAt: times.endsAt,
      message: input.message,
      startsAt: times.startsAt,
      title: input.title,
    });
    await storage.bump();
    // A start in the current minute is stored as now and the maintenance pass announces it started, so "scheduled" would only arrive a second before it.
    if (times.startsAt !== now) {
      await announce({ type: "maintenance.scheduled", windowId: window.id });
    }
    return { ok: true, window };
  } catch (error) {
    return error instanceof NoWindowComponentError
      ? noComponentNamed
      : unavailable;
  }
}

/** Whether an edit changes the start or the components. Sent as the window has them, as in a record read and sent back, they change nothing. */
function movesStart(
  { componentIds, startsAt }: MaintenanceWindow,
  input: MaintenanceEditInput
): boolean {
  const sent = input.componentIds ?? componentIds;
  return (
    (input.startsAt ?? startsAt) !== startsAt ||
    sent.length !== componentIds.length ||
    sent.some((id) => !componentIds.includes(id))
  );
}

/**
 * What an edit may write to a window at its stage. A change to a part the stage has locked is refused,
 * never dropped, since the page read an earlier stage. A scheduled window's components, start and end
 * are sent together.
 */
function editOf(
  window: MaintenanceWindow,
  input: MaintenanceEditInput,
  now: number
): { readonly ok: true; readonly edit: WindowEdit } | typeof changed | Invalid {
  const text = { message: input.message, title: input.title };
  const { componentIds, endsAt, startsAt } = input;
  if (window.stage !== "scheduled") {
    const ends = (endsAt ?? window.endsAt) !== window.endsAt;
    if (movesStart(window, input) || (window.stage === "completed" && ends)) {
      return changed;
    }
    if (endsAt === undefined || !ends) {
      return { edit: text, ok: true };
    }
    const end = runningEnd(endsAt, now);
    return end.ok
      ? { edit: { ...text, endsAt: end.endsAt }, ok: true }
      : invalidTimes(end.refusal);
  }
  if (componentIds === undefined && startsAt === undefined) {
    return endsAt === undefined
      ? { edit: text, ok: true }
      : invalidAt({ code: "end_without_start", path: ["endsAt"] });
  }
  if (
    componentIds === undefined ||
    endsAt === undefined ||
    startsAt === undefined
  ) {
    const missing = Object.entries({ componentIds, endsAt, startsAt })
      .filter(([, value]) => value === undefined)
      .map(([name]) => ({ code: "required", path: [name] }) as const);
    return invalidAt(...missing);
  }
  const times = windowTimes(startsAt, endsAt, now);
  return times.ok
    ? {
        edit: {
          ...text,
          componentIds,
          endsAt: times.endsAt,
          startsAt: times.startsAt,
        },
        ok: true,
      }
    : invalidTimes(times.refusal);
}

/** Writes an edit guarded on the stage the window was read at, and moves the counter; a window that moved on meanwhile is changed, one that went is not found. */
async function written(
  storage: MaintenanceStorage,
  window: MaintenanceWindow,
  edit: WindowEdit
): Promise<MaintenanceSaveResult> {
  const edited = await storage.maintenance.edit(window.id, window.stage, edit);
  if (!edited) {
    return (await storage.maintenance.find(window.id)) ? changed : notFound;
  }
  await storage.bump();
  return { ok: true, window: edited };
}

/** Whether an edit moved the window's times for its subscribers: a start or end moved to now is left to the maintenance pass, whose started or completed follows within the minute. */
function rescheduled(
  before: MaintenanceWindow,
  after: MaintenanceWindow,
  now: number
): boolean {
  const moved =
    after.startsAt !== before.startsAt || after.endsAt !== before.endsAt;
  const atOnce =
    after.endsAt === now ||
    (after.stage === "scheduled" && after.startsAt === now);
  return moved && !atOnce;
}

/** Replaces what the window's stage lets change; an edit posted for an earlier stage than the window's is refused as changed. */
export async function editWindow(
  storage: MaintenanceStorage,
  id: string,
  input: MaintenanceEditInput,
  now: number,
  announce: Announce = announceNothing
): Promise<MaintenanceSaveResult> {
  try {
    const window = await storage.maintenance.find(id);
    if (!window) {
      return notFound;
    }
    const wrong = await textRefusal(storage, input);
    if (wrong) {
      return wrong;
    }
    const edit = editOf(window, input, now);
    if (!edit.ok) {
      return edit;
    }
    const result = await written(storage, window, edit.edit);
    if (result.ok && rescheduled(window, result.window, now)) {
      await announce({ type: "maintenance.rescheduled", windowId: id });
    }
    return result;
  } catch (error) {
    return error instanceof NoWindowComponentError
      ? noComponentNamed
      : unavailable;
  }
}

/** Sets a window in progress to end now; the scheduler completes it at its next tick. */
export async function endWindow(
  storage: MaintenanceStorage,
  id: string,
  now: number
): Promise<MaintenanceSaveResult> {
  try {
    const window = await storage.maintenance.find(id);
    if (!window) {
      return notFound;
    }
    if (window.stage !== "in_progress") {
      return changed;
    }
    return await written(storage, window, {
      endsAt: Math.min(window.endsAt, now),
      message: window.message,
      title: window.title,
    });
  } catch {
    return unavailable;
  }
}

/** Cancels a scheduled window, deleting it, and its subscribers hear "maintenance cancelled" through `announce`; one that started is refused as changed. */
export async function deleteWindow(
  storage: MaintenanceStorage,
  id: string,
  now: number,
  announce: Announce = announceNothing
): Promise<MaintenanceDeleteResult> {
  try {
    // Read before the delete: the event is built from the window once its row is gone.
    const window = await storage.maintenance.find(id);
    if (window && (await storage.maintenance.remove(id))) {
      await storage.bump();
      await announce({ at: now, type: "maintenance.cancelled", window });
      return { ok: true };
    }
    return (await storage.maintenance.find(id)) ? changed : notFound;
  } catch {
    return unavailable;
  }
}

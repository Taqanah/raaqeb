import type { z } from "zod";
import type { RequestContext } from "@/handler.ts";
import { agentRefusal } from "@/server/api/agent.ts";
import {
  matchOperation,
  pageOfList,
  refusal,
  unstorableIn,
} from "@/server/api/answer.ts";
import { callerOfRequest, permittedCaller } from "@/server/api/caller.ts";
import { codedIssues, wordedIssues } from "@/server/api/issues.ts";
import { sentBack, sentMonitor } from "@/server/api/sent.ts";
import { bodyItemsMax, jsonOf } from "@/server/body.ts";
import { requestOriginHeader } from "@/server/boot/proxies.ts";
import { probeGate } from "@/server/probes/api.ts";
import { readProbes } from "@/server/probes/probes.ts";
import {
  type ManagementOperation,
  type ManagementOperationName,
  managementOperations,
} from "@/shared/api/management.ts";
import {
  channelDetailSchema,
  issuesMax,
  maintenanceWindowRecordSchema,
  pageQuerySchema,
  statusPageDetailSchema,
} from "@/shared/api/records.ts";
import { fitsFilter } from "@/shared/domain/monitors.ts";
import { probeStateOf } from "@/shared/domain/probes.ts";
import type { RuleIssue } from "@/shared/schemas/broken-rule.ts";
import { channelInputSchema } from "@/shared/schemas/channel.ts";
import { type Issue, invalidAt } from "@/shared/schemas/issue.ts";
import { maintenanceEditInputSchema } from "@/shared/schemas/maintenance.ts";
import type { StoredMonitor } from "@/shared/schemas/monitor.ts";
import {
  applyOptionsSchema,
  type MonitorsFile,
} from "@/shared/schemas/monitors-file.ts";
import { pageInputSchema } from "@/shared/schemas/page.ts";
import { defaultUptimeTarget } from "@/shared/schemas/report.ts";
import {
  createChannelFn,
  deleteChannelFn,
  editChannelFn,
  readChannelFormFn,
  readChannelListFn,
  sendTestFn,
} from "./-channels.ts";
import {
  createIncidentFn,
  deleteIncidentFn,
  editIncidentFn,
  fixUpdateFn,
  postUpdateFn,
  readIncidentFn,
  readIncidentListFn,
} from "./-incidents.ts";
import {
  createMaintenanceFn,
  createSeriesFn,
  deleteMaintenanceFn,
  editMaintenanceFn,
  editSeriesFn,
  endMaintenanceFn,
  endSeriesFn,
  readMaintenanceFn,
  readMaintenanceListFn,
  readSeriesFn,
} from "./-maintenance.ts";
import {
  acknowledgeOutageFn,
  applyMonitorsFn,
  changeMonitorsFn,
  checkNowFn,
  closeAlertsFn,
  createMonitorFn,
  deleteMonitorsFn,
  editMonitorFn,
  pauseMonitorsFn,
  planMonitorsFn,
  readMonitorFormFn,
  readMonitorStatesFn,
  readOutageFn,
  readOutagesFn,
  resumeMonitorsFn,
  testMonitorFn,
  ungroupFn,
} from "./-monitors.ts";
import {
  createComponentFn,
  createPageFn,
  deleteComponentFn,
  deletePageFn,
  editComponentFn,
  readComponentFormFn,
  readComponentListFn,
  readPageEditorFn,
  readPageListFn,
  savePageFn,
} from "./-pages.ts";
import { readReportFn } from "./-reports.ts";

/** What an operation's call gets: its path's parameters and the request body as JSON. */
interface Input {
  readonly body: unknown;
  readonly context: RequestContext;
  readonly params: Readonly<Record<string, string>>;
  readonly request: Request;
}

/** An operation's answer: its record, a page of its list, or a refusal's reason. */
type Outcome =
  | { readonly body?: unknown; readonly ok: true }
  | { readonly ok: false; readonly error: Omit<Refused, "ok"> };

/** A server function's refusal, as every result type spells it; `invalid` may name the parts it refused. */
interface Refused {
  readonly id?: string;
  readonly issues?: readonly Issue[];
  /** Where a person does what an agent's key may not. */
  readonly link?: string;
  readonly ok: false;
  readonly reason: string;
}

function refused({ id, issues, reason }: Refused): Outcome {
  return { error: { id, issues, reason }, ok: false };
}

/** The answer to a refusal, each refused part of the input with its code and its words. */
async function refusedAnswer({
  id,
  issues,
  link,
  reason,
}: Omit<Refused, "ok">): Promise<Response> {
  return refusal({
    ...(id !== undefined && { id }),
    ...(issues && { issues: await wordedIssues(issues.slice(0, issuesMax)) }),
    ...(issues &&
      issues.length > issuesMax && {
        issuesOmitted: issues.length - issuesMax,
      }),
    ...(link !== undefined && { link }),
    reason,
  });
}

function isDone<R extends { readonly ok: boolean }>(
  result: R
): result is Extract<R, { readonly ok: true }> {
  return result.ok;
}

/** Every result type's refusal names its reason. */
function isRefused(result: { readonly ok: boolean }): result is Refused {
  return !result.ok;
}

/** A server function's result: what `pick` takes of a success, or its refusal. */
function answered<R extends { readonly ok: boolean }>(
  result: R,
  pick: (done: Extract<R, { readonly ok: true }>) => unknown
): Outcome {
  if (isDone(result)) {
    return { body: pick(result), ok: true };
  }
  return isRefused(result)
    ? refused(result)
    : { error: { reason: "unavailable" }, ok: false };
}

/**
 * The request body handed to a server function as its input. This is the
 * API's parse boundary: the server function's validator parses it there,
 * with the admin form's own schema.
 */
function unparsed<Parsed>(body: unknown): Parsed {
  return body as Parsed;
}

/** A removal's result: done, or gone already, which is the same to the caller. */
function gone(result: { readonly ok: true } | Refused): Outcome {
  return result.ok || result.reason === "not_found"
    ? { ok: true }
    : refused(result);
}

/** A pause or a resume of one monitor: done when it changed it or found it so already, not found when there is none. */
async function reached(
  result: { readonly count: number; readonly ok: true } | Refused,
  id: string
): Promise<Outcome> {
  if (!result.ok) {
    return refused(result);
  }
  if (result.count > 0) {
    return { ok: true };
  }
  // None changed: one already paused or running is done all the same, one that does not exist is not found.
  const read = await readMonitorFormFn({ data: { id } });
  return read.ok ? { ok: true } : refused(read);
}

/** A record, or not found when the read answered none. */
function found(record: unknown): Outcome {
  return record === undefined
    ? { error: { reason: "not_found" }, ok: false }
    : { body: record, ok: true };
}

/** A body's field, when the body is an object that has it. */
function field(body: unknown, name: string): unknown {
  return typeof body === "object" && body !== null && name in body
    ? Object.getOwnPropertyDescriptor(body, name)?.value
    : undefined;
}

const param = (input: Input, name: string): string => input.params[name] ?? "";
const ids = (input: Input, name: string) => [param(input, name)];

/** The request's query, handed to a server function whose validator parses it. */
const queryOf = (input: Input) =>
  Object.fromEntries(new URL(input.request.url).searchParams);

/** A monitor as the document names it: what Raaqeb keeps to judge its past checks by stays inside. */
function monitorRecord<Read extends StoredMonitor>({
  pastGapLimits: _,
  ...monitor
}: Read) {
  return monitor;
}

/** One monitor as its read answers it: the record with its state, the names of its stored credentials and, for a heartbeat monitor, its address. */
async function monitorRead(id: string): Promise<Outcome> {
  const [result, stated] = await Promise.all([
    readMonitorFormFn({ data: { id } }),
    readMonitorStatesFn({ data: { id } }),
  ]);
  if (!result.ok) {
    return refused(result);
  }
  if (!stated.ok) {
    return refused(stated);
  }
  const [monitor] = stated.monitors;
  return found(
    monitor && {
      ...monitorRecord(monitor),
      credentials: result.credentials,
      heartbeat: result.heartbeat,
    }
  );
}

/** Each operation's call of the admin's server function, and what of its result it answers. */
const calls: {
  readonly [Name in ManagementOperationName]: (
    input: Input
  ) => Promise<Outcome>;
} = {
  listMonitors: async (input) =>
    answered(await readMonitorStatesFn({ data: {} }), (done) =>
      done.monitors
        .filter((monitor) => fitsFilter(monitor, queryOf(input)))
        .map(monitorRecord)
    ),
  createMonitor: async ({ body }) =>
    answered(
      await createMonitorFn({ data: unparsed(body) }),
      (done) => done.monitor
    ),
  applyMonitors: async ({ body, request }) => {
    const file = unparsed<MonitorsFile>(body);
    const asked = Object.fromEntries(new URL(request.url).searchParams);
    const options = applyOptionsSchema.safeParse(asked);
    if (!options.success) {
      return refused({
        issues: codedIssues(options.error.issues, asked),
        ok: false,
        reason: "invalid",
      });
    }
    const planned = await planMonitorsFn({ data: file });
    // A file that changes nothing is not applied, so a job that runs it on every push leaves no audit entry each time.
    return answered(
      planned.ok && !options.data.dryRun && planned.plan.changes.length > 0
        ? await applyMonitorsFn({
            data: { ...file, delete: options.data.delete === "true" },
          })
        : planned,
      (done) => done.plan
    );
  },
  testMonitor: async ({ body }) =>
    answered(
      await testMonitorFn({ data: { input: unparsed(body) } }),
      (done) => done.test
    ),
  readMonitor: async (input) => monitorRead(param(input, "monitorId")),
  editMonitor: async (input) => {
    const result = await editMonitorFn({
      data: {
        id: param(input, "monitorId"),
        input: unparsed(sentMonitor(input.body)),
      },
    });
    // A change answers the monitor as its read does, so the saved credentials' names come back too.
    return result.ok ? monitorRead(result.monitor.id) : refused(result);
  },
  deleteMonitor: async (input) =>
    gone(await deleteMonitorsFn({ data: { ids: ids(input, "monitorId") } })),
  testStoredMonitor: async (input) =>
    answered(
      await testMonitorFn({
        data: {
          id: param(input, "monitorId"),
          input: unparsed(sentMonitor(input.body)),
        },
      }),
      (done) => done.test
    ),
  pauseMonitor: async (input) =>
    reached(
      await pauseMonitorsFn({
        data: {
          ids: ids(input, "monitorId"),
          input: unparsed(input.body),
        },
      }),
      param(input, "monitorId")
    ),
  resumeMonitor: async (input) =>
    reached(
      await resumeMonitorsFn({ data: { ids: ids(input, "monitorId") } }),
      param(input, "monitorId")
    ),
  checkMonitor: async (input) =>
    answered(
      await checkNowFn({ data: { id: param(input, "monitorId") } }),
      ({ answer, from }) => ({ answer, from })
    ),
  closeAlerts: async (input) => {
    const result = await closeAlertsFn({
      data: { id: param(input, "monitorId") },
    });
    // None open is done all the same to the caller; only a close that closed one is an audit entry.
    return !result.ok && result.reason === "no_alert"
      ? { ok: true }
      : answered(result, () => undefined);
  },
  listOutages: async (input) =>
    answered(
      await readOutagesFn({ data: unparsed(queryOf(input)) }),
      (done) => done.page
    ),
  readOutage: async (input) =>
    answered(
      await readOutageFn({
        data: {
          ...unparsed<object>(queryOf(input)),
          id: param(input, "monitorId"),
        },
      }),
      (done) => done.outage
    ),
  readUptime: async (input) => {
    const result = await readReportFn({
      data: {
        ...unparsed<{ from: string; to: string }>(queryOf(input)),
        id: param(input, "monitorId"),
        subject: "monitor",
        // The report judges against a target; the uptime alone is answered here.
        target: defaultUptimeTarget,
      },
    });
    return answered(result, ({ report: { from, subject, to } }) => ({
      downtimeMs: subject.figures.downtimeMs,
      from,
      maintenanceMs: subject.figures.maintenanceMs,
      noDataMs: subject.figures.noDataMs,
      observedMs: subject.figures.observedMs,
      outages: subject.figures.outages,
      to,
      uptime: subject.uptime,
    }));
  },
  acknowledgeOutage: async (input) => {
    const id = param(input, "monitorId");
    const result = await acknowledgeOutageFn({
      data: { ...unparsed<{ startedAt: number }>(input.body), id },
    });
    if (!result.ok && result.reason === "no_outage") {
      // A monitor that does not exist has no outage either; the caller is told which.
      const read = await readMonitorFormFn({ data: { id } });
      return refused(read.ok ? result : read);
    }
    return answered(result, ({ acknowledgedAt }) => ({ acknowledgedAt }));
  },
  listGroups: async () =>
    answered(await readMonitorStatesFn({ data: {} }), (done) => {
      const groups = new Map<string, string[]>();
      for (const monitor of done.monitors) {
        if (monitor.group !== undefined) {
          groups.set(monitor.group, [
            ...(groups.get(monitor.group) ?? []),
            monitor.id,
          ]);
        }
      }
      return [...groups]
        .toSorted(([a], [b]) => a.localeCompare(b))
        .map(([name, monitorIds]) => ({ monitorIds, name }));
    }),
  addToGroup: async (input) => {
    const result = await changeMonitorsFn({
      data: {
        change: {
          existing: true,
          group: param(input, "groupName"),
          kind: "set_group",
        },
        ids: unparsed(field(input.body, "monitorIds")),
      },
    });
    return result.ok ? { ok: true } : refused(result);
  },
  deleteGroup: async (input) => {
    const result = await ungroupFn({
      data: { group: param(input, "groupName") },
    });
    return result.ok ? { ok: true } : refused(result);
  },
  listPages: async () =>
    answered(await readPageListFn(), (done) =>
      done.pages.map((item) => ({
        ...item.page,
        components: item.components,
        level: item.level,
      }))
    ),
  createPage: async ({ body }) =>
    answered(await createPageFn({ data: unparsed(body) }), (done) => done.page),
  readPage: async (input) =>
    answered(
      await readPageEditorFn({ data: { id: param(input, "pageId") } }),
      ({ editor }) => ({
        ...editor.page,
        images: editor.images,
        layout: editor.layout,
      })
    ),
  editPage: async (input) =>
    answered(
      await savePageFn({
        data: {
          id: param(input, "pageId"),
          input: unparsed(
            sentBack(input.body, pageInputSchema, statusPageDetailSchema)
          ),
        },
      }),
      (done) => done.page
    ),
  deletePage: async (input) =>
    gone(await deletePageFn({ data: { id: param(input, "pageId") } })),
  listComponents: async () =>
    answered(await readComponentListFn(), (done) =>
      done.components.map((item) => ({
        ...item.component,
        currentStatus: item.status,
      }))
    ),
  createComponent: async ({ body }) =>
    answered(
      await createComponentFn({ data: unparsed(body) }),
      (done) => done.component
    ),
  readComponent: async (input) => {
    const result = await readComponentFormFn({
      data: { id: param(input, "componentId") },
    });
    if (!result.ok) {
      return refused(result);
    }
    const { component, status } = result.form;
    return found(component && { ...component, currentStatus: status });
  },
  editComponent: async (input) =>
    answered(
      await editComponentFn({
        data: { id: param(input, "componentId"), input: unparsed(input.body) },
      }),
      (done) => done.component
    ),
  deleteComponent: async (input) =>
    gone(
      await deleteComponentFn({ data: { id: param(input, "componentId") } })
    ),
  listIncidents: async () =>
    answered(await readIncidentListFn(), (done) => done.list.incidents),
  createIncident: async ({ body }) =>
    answered(
      await createIncidentFn({ data: unparsed(body) }),
      (done) => done.incident
    ),
  readIncident: async (input) =>
    answered(
      await readIncidentFn({ data: { id: param(input, "incidentId") } }),
      (done) => done.page.incident
    ),
  editIncident: async (input) =>
    answered(
      await editIncidentFn({
        data: { id: param(input, "incidentId"), input: unparsed(input.body) },
      }),
      (done) => done.incident
    ),
  deleteIncident: async (input) =>
    gone(await deleteIncidentFn({ data: { id: param(input, "incidentId") } })),
  postUpdate: async (input) =>
    answered(
      await postUpdateFn({
        data: { id: param(input, "incidentId"), input: unparsed(input.body) },
      }),
      (done) => done.incident
    ),
  fixUpdate: async (input) =>
    answered(
      await fixUpdateFn({
        data: {
          id: param(input, "incidentId"),
          message: unparsed(field(input.body, "message")),
          updateId: param(input, "updateId"),
        },
      }),
      (done) => done.incident
    ),
  listMaintenance: async () =>
    answered(await readMaintenanceListFn(), (done) => done.list.windows),
  createMaintenance: async ({ body }) =>
    answered(
      await createMaintenanceFn({ data: unparsed(body) }),
      (done) => done.window
    ),
  readMaintenance: async (input) =>
    answered(
      await readMaintenanceFn({ data: { id: param(input, "windowId") } }),
      (done) => done.page.window
    ),
  editMaintenance: async (input) =>
    answered(
      await editMaintenanceFn({
        data: {
          id: param(input, "windowId"),
          input: unparsed(
            sentBack(
              input.body,
              maintenanceEditInputSchema,
              maintenanceWindowRecordSchema
            )
          ),
        },
      }),
      (done) => done.window
    ),
  endMaintenance: async (input) =>
    answered(
      await endMaintenanceFn({ data: { id: param(input, "windowId") } }),
      (done) => done.window
    ),
  cancelMaintenance: async (input) =>
    gone(await deleteMaintenanceFn({ data: { id: param(input, "windowId") } })),
  listSeries: async () =>
    answered(await readMaintenanceListFn(), (done) => done.list.series),
  createSeries: async ({ body }) =>
    answered(
      await createSeriesFn({ data: unparsed(body) }),
      (done) => done.series
    ),
  readSeries: async (input) =>
    answered(
      await readSeriesFn({ data: { id: param(input, "seriesId") } }),
      ({ page }) => ({
        ...page.series,
        next: page.next,
        occurrences: page.occurrences,
      })
    ),
  editSeries: async (input) =>
    answered(
      await editSeriesFn({
        data: { id: param(input, "seriesId"), input: unparsed(input.body) },
      }),
      (done) => done.series
    ),
  endSeries: async (input) =>
    gone(await endSeriesFn({ data: { id: param(input, "seriesId") } })),
  // No admin page reads the probes under `read`, so this one has no server function: it asks the same permission check of the caller the route read.
  listProbes: async ({ context, request }) => {
    const permitted = await permittedCaller(
      request,
      context.storage,
      context.boot,
      "read"
    );
    if (permitted instanceof Response) {
      throw permitted;
    }
    if (!permitted) {
      return { error: { reason: "unavailable" }, ok: false };
    }
    return answered(
      await readProbes(permitted.storage, Date.now(), probeGate.refusedPush),
      ({ now, probes, refused: refusedIds }) =>
        probes.map((probe) => ({
          ...probe,
          state: probeStateOf(probe, now, refusedIds.includes(probe.id)),
        }))
    );
  },
  listChannels: async () =>
    answered(await readChannelListFn(), (done) =>
      done.channels.map((item) => ({ ...item.channel, summary: item.summary }))
    ),
  createChannel: async ({ body }) =>
    answered(
      await createChannelFn({ data: { input: unparsed(body) } }),
      (done) => done.channel
    ),
  readChannel: async (input) =>
    answered(
      await readChannelFormFn({ data: { id: param(input, "channelId") } }),
      // The form's read beside: the generated values, the preview and the recent sends stay the admin's.
      ({ form }) => ({
        ...form.channel,
        headers: form.headers,
        kept: form.kept,
        summary: form.summary,
      })
    ),
  editChannel: async (input) =>
    answered(
      await editChannelFn({
        data: {
          id: param(input, "channelId"),
          input: unparsed(
            sentBack(input.body, channelInputSchema, channelDetailSchema)
          ),
        },
      }),
      (done) => done.channel
    ),
  deleteChannel: async (input) =>
    gone(await deleteChannelFn({ data: { id: param(input, "channelId") } })),
  testChannel: async (input) =>
    answered(
      await sendTestFn({ data: { id: param(input, "channelId") } }),
      (done) => done.send
    ),
};

/** Where an operation's body sits in its server function's input, so an issue names its place in the body. */
const bodyAt: Partial<Record<ManagementOperationName, string>> = {
  createChannel: "input",
  editChannel: "input",
  editComponent: "input",
  editIncident: "input",
  editMaintenance: "input",
  editMonitor: "input",
  editPage: "input",
  editSeries: "input",
  pauseMonitor: "input",
  postUpdate: "input",
  testMonitor: "input",
  testStoredMonitor: "input",
};

/** A Zod issue read back from its JSON, whose path holds keys and indexes alone. */
interface ThrownIssue extends RuleIssue {
  readonly path: readonly (string | number)[];
}

function isIssue(value: unknown): value is ThrownIssue {
  const path = field(value, "path");
  return typeof field(value, "message") === "string" && Array.isArray(path);
}

/**
 * The issues a server function's validator refused its input with: Start
 * throws them as an Error whose message is their JSON
 * (start-client-core's `execValidator`); nothing for any other error.
 */
function issuesOf(
  thrown: unknown,
  name: ManagementOperationName
): ThrownIssue[] | undefined {
  if (!(thrown instanceof Error)) {
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(thrown.message);
  } catch {
    return;
  }
  if (!(Array.isArray(parsed) && parsed.every(isIssue))) {
    return;
  }
  const at = bodyAt[name];
  const operation = managementOperations[name];
  return parsed.map((issue) => {
    const { path } = issue;
    if (name === "addToGroup" && path[0] === "ids") {
      return { ...issue, path: ["monitorIds", ...path.slice(1)] };
    }
    if (path.at(-1) === "group" && operation.path.includes("{groupName}")) {
      return { ...issue, path: ["groupName"] };
    }
    return {
      ...issue,
      path: at !== undefined && path[0] === at ? path.slice(1) : path,
    };
  });
}

/** The request body as JSON, nothing for an operation that takes none; `malformed` when it is not JSON, too many items refused before it is parsed, and a text no database stores at its place. */
async function bodyOf(
  operation: ManagementOperation,
  request: Request
): Promise<{ readonly ok: true; readonly body: unknown } | Refused> {
  const text = operation.body ? await request.text() : "";
  if (text === "") {
    return { body: undefined, ok: true };
  }
  const max = operation.bodyItems ?? bodyItemsMax;
  const read = jsonOf(text, max);
  if (!read.ok) {
    return read.reason === "malformed"
      ? { ok: false, reason: read.reason }
      : invalidAt({
          code: read.reason,
          path: [],
          values: { max },
        });
  }
  const broken = unstorableIn(read.body);
  return broken ? invalidAt(broken) : read;
}

const json = (body: unknown, status: number) =>
  Response.json(body, {
    headers: {
      "cache-control": "no-store",
      // Bun's own is seconds old while the server is busy, and a client judges a check's age by it.
      date: new Date().toUTCString(),
    },
    status,
  });

/** The operation's call: its outcome, or the answer to what its server function threw. */
async function called(
  name: ManagementOperationName,
  input: Input
): Promise<Outcome | Response> {
  try {
    return await calls[name](input);
  } catch (thrown) {
    // The permission middleware refuses with the API's own answer.
    if (thrown instanceof Response) {
      return thrown;
    }
    const issues = issuesOf(thrown, name);
    if (issues) {
      const sent =
        "body" in managementOperations[name] ? input.body : queryOf(input);
      return {
        error: { issues: codedIssues(issues, sent), reason: "invalid" },
        ok: false,
      };
    }
    throw thrown;
  }
}

/** What each operation takes in its query, a list its page beside its filters; any other name is refused. */
const queries: Readonly<Partial<Record<string, z.ZodObject>>> =
  Object.fromEntries(
    Object.entries<ManagementOperation>(managementOperations).flatMap(
      ([name, { list, query }]) => {
        const taken = list ? pageQuerySchema.extend(query?.shape ?? {}) : query;
        return taken ? [[name, taken.strict()]] : [];
      }
    )
  );

/** The answer to a request under `/api/v1/`. */
export async function answerApi(
  context: RequestContext,
  request: Request
): Promise<Response> {
  const url = new URL(request.url);
  const match = matchOperation(request.method, url.pathname);
  if (!match.ok) {
    return match.reason === "method_not_allowed"
      ? refusal({ reason: match.reason }, { allow: match.allow.join(", ") })
      : refusal({ reason: match.reason });
  }
  // The key first, before anything is read or parsed: a call without a live key costs its one lookup.
  const caller = await callerOfRequest(context.storage, request, Date.now());
  if (!caller.ok) {
    return refusal(
      { reason: caller.reason },
      caller.retryAfterSeconds === undefined
        ? {}
        : { "retry-after": String(caller.retryAfterSeconds) }
    );
  }
  const operation = managementOperations[match.name];
  // A name sent twice is a list, which no parameter takes, so neither value is dropped unsaid.
  const asked = Object.fromEntries(
    [...url.searchParams.keys()].map((name) => {
      const [first, ...more] = url.searchParams.getAll(name);
      return [name, more.length > 0 ? [first, ...more] : first];
    })
  );
  const broken = unstorableIn(asked);
  if (broken) {
    return refusedAnswer(invalidAt(broken));
  }
  const query = queries[match.name]?.safeParse(asked);
  if (query && !query.success) {
    return refusedAnswer({
      issues: codedIssues(query.error.issues, asked),
      reason: "invalid",
    });
  }
  const read = await bodyOf(operation, request);
  if (!read.ok) {
    return refusedAnswer(read);
  }
  const { body } = read;
  if (caller.operator.apiKey?.agent) {
    const stopped = await agentRefusal({
      body,
      installKey: context.boot.installKey,
      name: match.name,
      origin: request.headers.get(requestOriginHeader) ?? url.origin,
      params: match.params,
      query: url.searchParams,
      storage: caller.storage,
    });
    if (stopped) {
      return refusedAnswer(stopped);
    }
  }
  const outcome = await called(match.name, {
    body,
    context,
    params: match.params,
    request,
  });
  if (outcome instanceof Response) {
    return outcome;
  }
  if (!outcome.ok) {
    return refusedAnswer(outcome.error);
  }
  if (operation.status === 204) {
    return new Response(null, { status: 204 });
  }
  if (query?.success && Array.isArray(outcome.body)) {
    return json(
      pageOfList(outcome.body, pageQuerySchema.parse(query.data)),
      operation.status
    );
  }
  return json(outcome.body, operation.status);
}

/**
 * The monitor server functions: create, edit, pause, resume
 * and delete, the selection bar's change of a channel, the group or a tag, ending a group, the list read, the form read, "test now", a Docker daemon's containers for the form, the detail read,
 * a zoomed span's next checks, one check's record, "check now", acknowledging an outage and dismissing the
 * getting-started checklist, each behind the
 * operator session check. Not a route file (the leading dash); the list
 * route and the form share them. A function parses with the Zod schema and
 * calls one module.
 */
import { createServerFn } from "@tanstack/react-start";
import { getRequestHeaders } from "@tanstack/react-start/server";
import { z } from "zod";
import { listsOf, missingFrom } from "@/server/api/missing.ts";
import { requestOriginHeader } from "@/server/boot/proxies.ts";
import {
  containerListTimeoutMs,
  listContainers,
} from "@/server/checks/docker.ts";
import { requestDocker } from "@/server/checks/docker-io.ts";
import { liveIo } from "@/server/checks/io.ts";
import { type ApplyResult, applyMonitors } from "@/server/monitors/apply.ts";
import {
  acknowledgeOutage,
  checkNow,
  readCheckRecord,
  readMonitorDetail,
  readSpanChecks,
} from "@/server/monitors/detail.ts";
import {
  changeMonitors,
  createMonitor,
  deleteMonitors,
  editMonitor,
  heartbeatFor,
  listMonitorChoices,
  listMonitors,
  type MonitorStatesResult,
  pauseMonitors,
  readMonitorForm,
  readMonitorStates,
  releaseMonitor,
  resumeMonitors,
  testMonitor,
  ungroupMonitors,
} from "@/server/monitors/monitors.ts";
import {
  listOutages,
  type OutageListResult,
  type OutageReadResult,
  readOutage,
} from "@/server/monitors/outages.ts";
import {
  type CloseAlertsResult,
  closeAlerts,
} from "@/server/monitors/webhook.ts";
import { dismissGettingStarted } from "@/server/settings/getting-started.ts";
import { readOperatorClock } from "@/server/settings/operator.ts";
import {
  outageQuerySchema,
  outageReadQuerySchema,
} from "@/shared/api/records.ts";
import { longestCheckMs } from "@/shared/domain/checks.ts";
import type { TimeOptions } from "@/shared/i18n/format.ts";
import {
  type AcknowledgeResult,
  acknowledgeSchema,
  type CheckNowResult,
  type CheckRecordResult,
  checkNowSchema,
  checkRecordReadSchema,
  type MonitorDetailResult,
  monitorDetailReadSchema,
  type SpanChecksResult,
  spanChecksReadSchema,
} from "@/shared/schemas/detail.ts";
import {
  type ContainerListResult,
  containerListSchema,
  groupNameSchema,
  type MonitorBulkResult,
  type MonitorChoicesResult,
  type MonitorFormResult,
  type MonitorListResult,
  type MonitorSaveResult,
  type MonitorTestResult,
  monitorChangeInputSchema,
  monitorEditSchema,
  monitorFormReadSchema,
  monitorIdsSchema,
  monitorInputSchema,
  monitorPauseInputSchema,
  monitorTestSchema,
  timeoutMaxMs,
} from "@/shared/schemas/monitor.ts";
import { monitorsFileSchema } from "@/shared/schemas/monitors-file.ts";
import type { SaveResult } from "@/shared/schemas/settings.ts";
import { permitted } from "./-admin.ts";

export const readMonitorList = createServerFn({ method: "GET" })
  .middleware([permitted("read")])
  .handler(
    ({ context }): Promise<MonitorListResult> =>
      listMonitors(context.storage, Date.now())
  );

/** The management API's read of every monitor, or of one, with its state: never the list's bars. */
export const readMonitorStatesFn = createServerFn({ method: "GET" })
  .middleware([permitted("read")])
  .validator(monitorFormReadSchema.pick({ id: true }))
  .handler(
    ({ context, data }): Promise<MonitorStatesResult> =>
      readMonitorStates(
        context.storage,
        Date.now(),
        data.id,
        context.scheduler?.measuredAt
      )
  );

/** The command palette's read: names and targets alone, never the list's bars. */
export const readMonitorChoicesFn = createServerFn({ method: "GET" })
  .middleware([permitted("read")])
  .handler(
    ({ context }): Promise<MonitorChoicesResult> =>
      listMonitorChoices(context.storage)
  );

export const createMonitorFn = createServerFn({ method: "POST" })
  .middleware([permitted("monitors")])
  .validator(monitorInputSchema)
  .handler(
    async ({ context, data }): Promise<MonitorSaveResult> =>
      (await missingFrom(context, listsOf.monitor, data)) ??
      createMonitor(context.storage, context.boot.installKey, data)
  );

export const editMonitorFn = createServerFn({ method: "POST" })
  .middleware([permitted("monitors")])
  .validator(monitorEditSchema)
  .handler(
    async ({ context, data }): Promise<MonitorSaveResult> =>
      (await missingFrom(context, listsOf.monitor, data.input)) ??
      editMonitor(
        context.storage,
        context.boot.installKey,
        data.id,
        data.input,
        { renewHeartbeatUrl: data.renewHeartbeatUrl }
      )
  );

export const pauseMonitorsFn = createServerFn({ method: "POST" })
  .middleware([permitted("monitors")])
  .validator(monitorPauseInputSchema)
  .handler(
    ({ context, data }): Promise<MonitorBulkResult> =>
      pauseMonitors(context.storage, data.ids, data.input?.durationMs)
  );

export const resumeMonitorsFn = createServerFn({ method: "POST" })
  .middleware([permitted("monitors")])
  .validator(monitorIdsSchema)
  .handler(
    ({ context, data }): Promise<MonitorBulkResult> =>
      resumeMonitors(context.storage, data.ids)
  );

/** One change to every selected monitor: a channel, the group or a tag. */
export const changeMonitorsFn = createServerFn({ method: "POST" })
  .middleware([permitted("monitors")])
  .validator(monitorChangeInputSchema)
  .handler(
    ({ context, data }): Promise<MonitorBulkResult> =>
      changeMonitors(context.storage, data.ids, data.change)
  );

/** Ends a group: its monitors leave it, as the selection bar's no group does. */
export const ungroupFn = createServerFn({ method: "POST" })
  .middleware([permitted("monitors")])
  .validator(groupNameSchema)
  .handler(
    ({ context, data }): Promise<MonitorBulkResult> =>
      ungroupMonitors(context.storage, data.group)
  );

export const deleteMonitorsFn = createServerFn({ method: "POST" })
  .middleware([permitted("monitors")])
  .validator(monitorIdsSchema)
  .handler(
    ({ context, data }): Promise<MonitorBulkResult> =>
      deleteMonitors(context.storage, data.ids)
  );

/** What applying a file of monitors would change; it writes nothing, so it leaves no audit entry. */
export const planMonitorsFn = createServerFn({ method: "POST" })
  .middleware([permitted("monitors")])
  .validator(monitorsFileSchema)
  .handler(
    ({ context, data }): Promise<ApplyResult> =>
      applyMonitors(context.storage, context.boot.installKey, data, {
        delete: false,
        dryRun: true,
      })
  );

/** Applies a file of monitors whole, or nothing of it. */
export const applyMonitorsFn = createServerFn({ method: "POST" })
  .middleware([permitted("monitors")])
  .validator(monitorsFileSchema.extend({ delete: z.boolean() }))
  .handler(
    ({ context, data: { delete: deletes, ...file } }): Promise<ApplyResult> =>
      applyMonitors(context.storage, context.boot.installKey, file, {
        delete: deletes,
        dryRun: false,
      })
  );

/** Lets a monitor go from the file that manages it, to be changed by hand. */
export const releaseMonitorFn = createServerFn({ method: "POST" })
  .middleware([permitted("monitors")])
  .validator(checkNowSchema)
  .handler(
    ({ context, data }): Promise<SaveResult> =>
      releaseMonitor(context.storage, data.id)
  );

export const readMonitorFormFn = createServerFn({ method: "GET" })
  .middleware([permitted("read")])
  .validator(monitorFormReadSchema)
  .handler(async ({ context, data }): Promise<MonitorFormResult> => {
    const result = await readMonitorForm(
      context.storage,
      context.boot.installKey,
      data.id,
      new Headers(getRequestHeaders()).get(requestOriginHeader) ?? undefined,
      data.copy
    );
    return result.ok
      ? {
          ...result,
          heartbeat: heartbeatFor(result.heartbeat, context.operator.role),
        }
      : result;
  });

/** The operator's time zone, clock and calendar, for the times and dates the page shows. */
export const readOperatorClockFn = createServerFn({ method: "GET" })
  .middleware([permitted("profile")])
  .handler(
    ({ context }): Promise<TimeOptions> =>
      readOperatorClock(context.storage, context.operator.preferences)
  );

/** A test is one attempt, so it waits on the network for up to the longest timeout, past Bun's ten idle seconds. */
const testHoldSeconds =
  longestCheckMs({ retries: 0, timeoutMs: timeoutMaxMs }) / 1000 + 10;

export const testMonitorFn = createServerFn({ method: "POST" })
  .middleware([permitted("monitors")])
  .validator(monitorTestSchema)
  .handler(async ({ context, data }): Promise<MonitorTestResult> => {
    context.holdOpen(testHoldSeconds);
    return (
      (await missingFrom(context, listsOf.monitor, data.input)) ??
      testMonitor(
        context.storage,
        context.boot.installKey,
        liveIo(),
        data.input,
        data.id
      )
    );
  });

/** The form's container list: the daemon at the endpoint the form holds, read-only, behind the session like every other function. */
export const listContainersFn = createServerFn({ method: "POST" })
  .middleware([permitted("monitors")])
  .validator(containerListSchema)
  .handler(
    ({ data }): Promise<ContainerListResult> =>
      listContainers(data.endpoint, requestDocker, containerListTimeoutMs)
  );

/** The detail page's read of one monitor, with the chart over the range asked for. */
export const readMonitorDetailFn = createServerFn({ method: "GET" })
  .middleware([permitted("read")])
  .validator(monitorDetailReadSchema)
  .handler(async ({ context, data }): Promise<MonitorDetailResult> => {
    const result = await readMonitorDetail(context.storage, data.id, {
      holdOf: context.scheduler?.holdOf,
      locations: context.scheduler?.locationStates,
      now: Date.now(),
      range: data.range,
      slowCount: context.scheduler?.slowCount,
      span: data.span,
      requestOrigin:
        new Headers(getRequestHeaders()).get(requestOriginHeader) ?? undefined,
    });
    return result.ok
      ? {
          ...result,
          detail: {
            ...result.detail,
            heartbeat: heartbeatFor(
              result.detail.heartbeat,
              context.operator.role
            ),
          },
        }
      : result;
  });

/** The next page of a zoomed span's checks, read when the operator asks for more. */
export const readSpanChecksFn = createServerFn({ method: "GET" })
  .middleware([permitted("read")])
  .validator(spanChecksReadSchema)
  .handler(
    ({ context, data }): Promise<SpanChecksResult> =>
      readSpanChecks(context.storage, data.id, data.span)
  );

/** One recent check's failure detail and capture, read when the operator opens it. */
export const readCheckRecordFn = createServerFn({ method: "GET" })
  .middleware([permitted("read")])
  .validator(checkRecordReadSchema)
  .handler(
    ({ context, data }): Promise<CheckRecordResult> =>
      readCheckRecord(context.storage, data.id, data.startedAt)
  );

/** "Check now": the scheduler runs the monitor's next check at its next tick. */
export const checkNowFn = createServerFn({ method: "POST" })
  .middleware([permitted("check_now")])
  .validator(checkNowSchema)
  .handler(
    ({ context, data }): Promise<CheckNowResult> =>
      checkNow(context.storage, context.scheduler, data.id)
  );

/** "Close open alerts": an external alert monitor's alerts whose closing call will never come; whoever edits monitors could close them by a call. */
export const closeAlertsFn = createServerFn({ method: "POST" })
  .middleware([permitted("monitors")])
  .validator(checkNowSchema)
  .handler(
    ({ context, data }): Promise<CloseAlertsResult> =>
      closeAlerts(context.storage, context.scheduler, data.id)
  );

/** Acknowledges the monitor's open outage, which stops its reminders. */
export const acknowledgeOutageFn = createServerFn({ method: "POST" })
  .middleware([permitted("acknowledge")])
  .validator(acknowledgeSchema)
  .handler(
    ({ context, data }): Promise<AcknowledgeResult> =>
      acknowledgeOutage(context.storage, context.scheduler, data, Date.now())
  );

/** One page of the outages across monitors, which the management API lists. */
export const readOutagesFn = createServerFn({ method: "GET" })
  .middleware([permitted("read")])
  .validator(outageQuerySchema)
  .handler(
    ({ context, data }): Promise<OutageListResult> =>
      listOutages(context.storage, data)
  );

/** One outage with why it opened, which the management API answers. */
export const readOutageFn = createServerFn({ method: "GET" })
  .middleware([permitted("read")])
  .validator(outageReadQuerySchema.extend(checkNowSchema.shape))
  .handler(
    ({ context, data: { id, ...query } }): Promise<OutageReadResult> =>
      readOutage(context.storage, id, query)
  );

/** Dismisses the getting-started checklist for good. */
export const dismissGettingStartedFn = createServerFn({ method: "POST" })
  .middleware([permitted("monitors")])
  .handler(
    ({ context }): Promise<SaveResult> => dismissGettingStarted(context.storage)
  );

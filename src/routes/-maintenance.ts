/**
 * The maintenance server functions: the list, the new-window
 * page's read, a window's page, schedule, edit, end now and cancel, and a
 * series' page, create, edit and end. Each
 * sits behind the operator session check. Not a route file (the leading
 * dash); the maintenance routes share them. A function parses with the Zod
 * schema and calls one module.
 */

import { createServerFn } from "@tanstack/react-start";
import { listsOf, missingFrom } from "@/server/api/missing.ts";
import {
  createWindow,
  deleteWindow,
  editWindow,
  endWindow,
  listWindows,
  readNewWindow,
  readWindow,
} from "@/server/maintenance/maintenance.ts";
import {
  createSeries,
  editSeries,
  endSeries,
  readSeries,
} from "@/server/maintenance/series.ts";
import { announceThrough } from "@/server/notify/subscribers.ts";
import {
  type MaintenanceDeleteResult,
  type MaintenanceListResult,
  type MaintenancePageResult,
  type MaintenanceSaveResult,
  type MaintenanceSeriesPageResult,
  type MaintenanceSeriesSaveResult,
  maintenanceEditSchema,
  maintenanceIdSchema,
  maintenanceInputSchema,
  type NewMaintenanceResult,
  seriesEditSchema,
  seriesInputSchema,
} from "@/shared/schemas/maintenance.ts";
import { permitted } from "./-admin.ts";

export const readMaintenanceListFn = createServerFn({ method: "GET" })
  .middleware([permitted("read")])
  .handler(
    ({ context }): Promise<MaintenanceListResult> =>
      listWindows(context.storage, Date.now())
  );

export const readNewMaintenanceFn = createServerFn({ method: "GET" })
  .middleware([permitted("maintenance")])
  .handler(
    ({ context }): Promise<NewMaintenanceResult> =>
      readNewWindow(context.storage, Date.now())
  );

export const readMaintenanceFn = createServerFn({ method: "GET" })
  .middleware([permitted("read")])
  .validator(maintenanceIdSchema)
  .handler(
    ({ context, data }): Promise<MaintenancePageResult> =>
      readWindow(context.storage, data.id, Date.now())
  );

export const createMaintenanceFn = createServerFn({ method: "POST" })
  .middleware([permitted("maintenance")])
  .validator(maintenanceInputSchema)
  .handler(
    async ({ context, data }): Promise<MaintenanceSaveResult> =>
      (await missingFrom(context, listsOf.notice, data)) ??
      createWindow(
        context.storage,
        data,
        Date.now(),
        announceThrough(context.scheduler?.subscribers)
      )
  );

export const editMaintenanceFn = createServerFn({ method: "POST" })
  .middleware([permitted("maintenance")])
  .validator(maintenanceEditSchema)
  .handler(
    async ({ context, data }): Promise<MaintenanceSaveResult> =>
      (await missingFrom(context, listsOf.notice, data.input)) ??
      editWindow(
        context.storage,
        data.id,
        data.input,
        Date.now(),
        announceThrough(context.scheduler?.subscribers)
      )
  );

export const endMaintenanceFn = createServerFn({ method: "POST" })
  .middleware([permitted("maintenance")])
  .validator(maintenanceIdSchema)
  .handler(
    ({ context, data }): Promise<MaintenanceSaveResult> =>
      endWindow(context.storage, data.id, Date.now())
  );

export const readSeriesFn = createServerFn({ method: "GET" })
  .middleware([permitted("read")])
  .validator(maintenanceIdSchema)
  .handler(
    ({ context, data }): Promise<MaintenanceSeriesPageResult> =>
      readSeries(context.storage, data.id, Date.now())
  );

export const createSeriesFn = createServerFn({ method: "POST" })
  .middleware([permitted("maintenance")])
  .validator(seriesInputSchema)
  .handler(
    async ({ context, data }): Promise<MaintenanceSeriesSaveResult> =>
      (await missingFrom(context, listsOf.notice, data)) ??
      createSeries(
        context.storage,
        data,
        Date.now(),
        announceThrough(context.scheduler?.subscribers)
      )
  );

export const editSeriesFn = createServerFn({ method: "POST" })
  .middleware([permitted("maintenance")])
  .validator(seriesEditSchema)
  .handler(
    async ({ context, data }): Promise<MaintenanceSeriesSaveResult> =>
      (await missingFrom(context, listsOf.notice, data.input)) ??
      editSeries(
        context.storage,
        data.id,
        data.input,
        Date.now(),
        announceThrough(context.scheduler?.subscribers)
      )
  );

export const endSeriesFn = createServerFn({ method: "POST" })
  .middleware([permitted("maintenance")])
  .validator(maintenanceIdSchema)
  .handler(
    ({ context, data }): Promise<MaintenanceDeleteResult> =>
      endSeries(
        context.storage,
        data.id,
        Date.now(),
        announceThrough(context.scheduler?.subscribers)
      )
  );

export const deleteMaintenanceFn = createServerFn({ method: "POST" })
  .middleware([permitted("maintenance")])
  .validator(maintenanceIdSchema)
  .handler(
    ({ context, data }): Promise<MaintenanceDeleteResult> =>
      deleteWindow(
        context.storage,
        data.id,
        Date.now(),
        announceThrough(context.scheduler?.subscribers)
      )
  );

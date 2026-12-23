/**
 * The audit log's rules (CONTEXT.md "Audit entry"): which action each
 * admin server function that changes something records, the kinds the log
 * page filters by, the span a day range covers, and the small, secret-free
 * detail of what was asked. No I/O.
 */
import { z } from "zod";
import { dayMs } from "@/shared/i18n/format.ts";
import { fromWallTime } from "@/shared/i18n/timezone.ts";
import type { AuditDetail } from "@/shared/schemas/audit.ts";

/** What an entry was done to. */
export const auditTargets = [
  "account",
  "alert",
  "api_key",
  "appearance",
  "auth_mail",
  "channel",
  "component",
  "identity",
  "incident",
  "invitation",
  "maintenance",
  "member",
  "metrics",
  "monitor",
  "notifications",
  "outage",
  "ownership",
  "page",
  "password",
  "probe",
  "second_step",
  "series",
  "session",
  "settings",
  "sign_in",
  "sso",
  "storage",
  "subscriber",
  "transfer",
] as const;
export type AuditTarget = (typeof auditTargets)[number];

/** What was done to it. */
export const auditVerbs = [
  "acknowledge",
  "change",
  "check",
  "close",
  "create",
  "deactivate",
  "delete",
  "end",
  "export",
  "import",
  "pause",
  "post",
  "reactivate",
  "refuse",
  "reset",
  "resume",
  "revoke",
  "send",
  "succeed",
  "test",
  "upload",
] as const;
export type AuditVerb = (typeof auditVerbs)[number];

/** An entry's action: the target, a dot and the verb. */
export type AuditAction = `${AuditTarget}.${AuditVerb}`;

/** The target and verb an action names; nothing for one this version does not know. */
export function actionParts(
  action: string
): { readonly target: AuditTarget; readonly verb: AuditVerb } | undefined {
  const [target, verb] = action.split(".");
  const knownTarget = auditTargets.find((one) => one === target);
  const knownVerb = auditVerbs.find((one) => one === verb);
  return knownTarget && knownVerb
    ? { target: knownTarget, verb: knownVerb }
    : undefined;
}

/**
 * The action each admin server function that changes something records,
 * keyed as its file under src/routes and its name. `-audit.test.ts` reads
 * the source and fails on a POST server function behind a permission that
 * is in neither this table nor `unaudited`.
 */
export const auditedFunctions: Readonly<Record<string, AuditAction>> = {
  "-channels.ts createChannelFn": "channel.create",
  "-channels.ts deleteChannelFn": "channel.delete",
  "-channels.ts editChannelFn": "channel.change",
  "-channels.ts sendTestFn": "channel.test",
  "-incidents.ts createIncidentFn": "incident.create",
  "-incidents.ts deleteIncidentFn": "incident.delete",
  "-incidents.ts editIncidentFn": "incident.change",
  "-incidents.ts fixUpdateFn": "incident.change",
  "-incidents.ts postUpdateFn": "incident.post",
  "-maintenance.ts createMaintenanceFn": "maintenance.create",
  "-maintenance.ts createSeriesFn": "series.create",
  "-maintenance.ts deleteMaintenanceFn": "maintenance.delete",
  "-maintenance.ts editMaintenanceFn": "maintenance.change",
  "-maintenance.ts editSeriesFn": "series.change",
  "-maintenance.ts endMaintenanceFn": "maintenance.end",
  "-maintenance.ts endSeriesFn": "series.end",
  "-monitors.ts acknowledgeOutageFn": "outage.acknowledge",
  "-monitors.ts applyMonitorsFn": "monitor.change",
  "-monitors.ts changeMonitorsFn": "monitor.change",
  "-monitors.ts checkNowFn": "monitor.check",
  "-monitors.ts closeAlertsFn": "alert.close",
  "-monitors.ts createMonitorFn": "monitor.create",
  "-monitors.ts deleteMonitorsFn": "monitor.delete",
  "-monitors.ts editMonitorFn": "monitor.change",
  "-monitors.ts pauseMonitorsFn": "monitor.pause",
  "-monitors.ts releaseMonitorFn": "monitor.change",
  "-monitors.ts resumeMonitorsFn": "monitor.resume",
  "-monitors.ts testMonitorFn": "monitor.test",
  "-monitors.ts ungroupFn": "monitor.change",
  "-pages.ts createComponentFn": "component.create",
  "-pages.ts createPageFn": "page.create",
  "-pages.ts deleteComponentFn": "component.delete",
  "-pages.ts deletePageFn": "page.delete",
  "-pages.ts editComponentFn": "component.change",
  "-pages.ts removePageImageFn": "page.change",
  "-pages.ts removeSubscriberFn": "subscriber.delete",
  "-pages.ts savePageFn": "page.change",
  "-pages.ts uploadPageImageFn": "page.upload",
  "-team.ts changeRoleFn": "member.change",
  "-team.ts deactivateFn": "member.deactivate",
  "-team.ts inviteAgainFn": "invitation.send",
  "-team.ts inviteFn": "invitation.create",
  "-team.ts reactivateFn": "member.reactivate",
  "-team.ts removeFn": "member.delete",
  "-team.ts removeIdentityFn": "identity.delete",
  "-team.ts revokeInvitationFn": "invitation.revoke",
  "-team.ts transferOwnershipFn": "ownership.change",
  "-hold.ts endHoldFn": "notifications.resume",
  "admin/settings/account.tsx changeEmail": "account.change",
  "admin/settings/account.tsx changeName": "account.change",
  "admin/settings/account.tsx changePassword": "password.change",
  "admin/settings/account.tsx endSessions": "session.end",
  "admin/settings/account.tsx saveAccount": "account.change",
  "admin/settings/api-keys.tsx create": "api_key.create",
  "admin/settings/api-keys.tsx revoke": "api_key.revoke",
  "admin/settings/appearance.tsx save": "appearance.change",
  "admin/settings/index.tsx saveGeneral": "settings.change",
  "admin/settings/locations.tsx make": "probe.create",
  "admin/settings/locations.tsx remove": "probe.delete",
  "admin/settings/locations.tsx renew": "probe.change",
  "admin/settings/metrics.tsx make": "metrics.create",
  "admin/settings/metrics.tsx turnOff": "metrics.delete",
  "admin/settings/sign-in.tsx appOff": "second_step.change",
  "admin/settings/sign-in.tsx change": "second_step.change",
  "admin/settings/sign-in.tsx choose": "auth_mail.change",
  "admin/settings/sign-in.tsx confirm": "second_step.change",
  "admin/settings/sign-in.tsx newCodes": "second_step.change",
  "admin/settings/sign-in.tsx requireSecondStepFn": "second_step.change",
  "admin/settings/sign-in.tsx setUp": "second_step.change",
  "admin/settings/single-sign-on.tsx saveSsoFn": "sso.change",
  "admin/settings/storage.tsx saveStorage": "storage.change",
};

/** The POST server functions that change nothing kept: tests, lookups and a dismissed card. */
export const unaudited: readonly string[] = [
  "-monitors.ts dismissGettingStartedFn",
  "-monitors.ts listContainersFn",
  "-monitors.ts planMonitorsFn",
  "admin/settings/setup-check.tsx checkSetup",
  "admin/settings/sign-in.tsx test",
  "admin/settings/single-sign-on.tsx testDiscoveryFn",
];

// A field whose name says it may hold a secret, or a value too large to be a detail.
const secretName =
  /pass|secret|token|key|credential|code|cookie|auth|values|body|image|content/i;
const detailFields = 12;
/** An entry's target takes 2,000 characters in an export, and an id is 36. */
const targetIdsMax = 54;
const detailLength = 200;

/** What was asked, without secrets: the input's scalar fields by name, a nested object's one level down as `parent.name` (a bulk change, an edit's input), a long text cut short. */
export function detailOf(input: unknown): AuditDetail {
  const detail: Record<string, string | number | boolean> = {};
  const add = (value: unknown, prefix: string, nested: boolean) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      return;
    }
    for (const [name, field] of Object.entries(value)) {
      if (Object.keys(detail).length >= detailFields || secretName.test(name)) {
        continue;
      }
      if (typeof field === "string") {
        detail[prefix + name] = field.slice(0, detailLength);
      } else if (typeof field === "number" || typeof field === "boolean") {
        detail[prefix + name] = field;
      } else if (nested) {
        add(field, `${name}.`, false);
      }
    }
  };
  add(input, "", true);
  return detail;
}

/** What a command adds to its answer when its write found nothing to change: said by the write, never by a value read beside it, which another save may have changed since. */
export const unchangedIf = (nothing: boolean): { readonly changed?: false } =>
  nothing ? { changed: false } : {};

/** Whether the answer says that nothing changed: by that mark, or by a bulk command's count of the records it changed. */
export const changedNothing = (result: unknown): boolean =>
  typeof result === "object" &&
  result !== null &&
  (("changed" in result && result.changed === false) ||
    ("count" in result && result.count === 0));

const applied = z.object({
  plan: z.object({
    changes: z.array(
      z.object({ action: z.string(), id: z.string().optional() })
    ),
  }),
});

/** The ids of the monitors a file deleted, by the answer to its apply; none for any other change. */
export function deletedBy(result: unknown): string[] {
  return (applied.safeParse(result).data?.plan.changes ?? []).flatMap(
    ({ action, id }) => (action === "delete" && id !== undefined ? [id] : [])
  );
}

/** Ids as one entry's target, as many as it takes. */
export const targetOfAll = (ids: readonly string[]): string | null =>
  ids.slice(0, targetIdsMax).join(",") || null;

/** The record an input names: its `id`, its `ids` joined, or a page's id; nothing for an install-wide change. */
export function targetOf(input: unknown): string | null {
  if (typeof input !== "object" || input === null) {
    return null;
  }
  if ("id" in input && typeof input.id === "string") {
    return input.id;
  }
  if ("ids" in input && Array.isArray(input.ids)) {
    const ids: unknown[] = input.ids;
    return ids.filter((one) => typeof one === "string").join(",") || null;
  }
  return "pageId" in input && typeof input.pageId === "string"
    ? input.pageId
    : null;
}

/** The span of time a day range covers in the zone: from the first day's midnight to the midnight after the last; no bound for a day not given. */
export function auditSpan(
  from: string | undefined,
  to: string | undefined,
  timeZone: string
): { readonly since?: number; readonly until?: number } {
  const midnight = (day: string | undefined, days: number) =>
    day === undefined
      ? undefined
      : fromWallTime(
          `${new Date(Date.parse(day) + days * dayMs).toISOString().slice(0, 10)}T00:00`,
          timeZone
        );
  const since = midnight(from, 0);
  const until = midnight(to, 1);
  return {
    ...(since !== undefined && { since }),
    ...(until !== undefined && { until }),
  };
}

/**
 * A webhook monitor's reading of one call and its check (CONTEXT.md "Webhook monitor", "Alert"):
 * the body says at the state path whether an alert opened or closed, and a check is down while
 * one is open. Pure.
 */
import type { CheckOutcome } from "@/shared/schemas/check.ts";
import { cleanHeartbeatMessage } from "@/shared/schemas/heartbeat.ts";
import {
  stateValueMaxLength,
  type WebhookConfig,
} from "@/shared/schemas/monitor.ts";
import { reasons } from "@/shared/schemas/reason.ts";
import { alertKeyMaxLength } from "@/shared/schemas/webhook.ts";
import { readJsonPath } from "./jsonpath.ts";

/** What a call says: an alert, by its key, opened or closed; or why the body does not say, in words the tool's delivery log shows. */
export type AlertCall =
  | {
      /** Empty when the monitor reads no key: every call is its one alert. */
      readonly key: string;
      readonly message: string | undefined;
      readonly ok: true;
      readonly state: "closed" | "open";
    }
  | { readonly ok: false; readonly refusal: string };

/** The text or number the path names in the body, as text; nothing for a missing step, an object, a list, a boolean or null. */
function textAt(body: unknown, path: string): string | undefined {
  const read = readJsonPath(body, path);
  if (!read.found) {
    return;
  }
  const { value } = read;
  return typeof value === "string" || typeof value === "number"
    ? String(value)
    : undefined;
}

/** What Postgres and SQLite do not store alike: a NUL, and half of a character pair. */
const unstorable = /\0|\p{Surrogate}/gu;

/** Reads a call's parsed JSON body by the monitor's paths. */
export function readAlertCall(config: WebhookConfig, body: unknown): AlertCall {
  const said = textAt(body, config.statePath);
  if (said === undefined) {
    return { ok: false, refusal: `no text at "${config.statePath}"` };
  }
  const word = said.toLowerCase();
  const means = (values: readonly string[]) =>
    values.some((value) => value.toLowerCase() === word);
  const open = means(config.downValues);
  if (!(open || means(config.upValues))) {
    return {
      ok: false,
      refusal: `"${config.statePath}" is "${said.slice(0, stateValueMaxLength)}", which is neither an open nor a closed value`,
    };
  }
  let key = "";
  if (config.keyPath !== undefined) {
    const read = textAt(body, config.keyPath);
    if (read === undefined || read === "" || read.length > alertKeyMaxLength) {
      return {
        ok: false,
        refusal: `no key of 1 to ${alertKeyMaxLength} characters at "${config.keyPath}"`,
      };
    }
    // The marker, and not nothing, keeps the key apart from one without them.
    key = read.replace(unstorable, "\uFFFD");
  }
  const words = config.messagePaths
    .map((path) => textAt(body, path)?.trim())
    .filter((text) => text !== undefined && text !== "");
  return {
    key,
    message: cleanHeartbeatMessage(words.join(": ")),
    ok: true,
    state: open ? "open" : "closed",
  };
}

/** Whether a save leaves open alerts no call could close: another check type, state path or key path to read, or a closed value taken away. A cleared key path strands nothing, since any closed call then ends every alert. */
export function strandsAlerts(
  before: WebhookConfig,
  after: { readonly type: string } | WebhookConfig
): boolean {
  if (!("statePath" in after)) {
    return true;
  }
  const kept = new Set(after.upValues.map((value) => value.toLowerCase()));
  return (
    before.statePath !== after.statePath ||
    (after.keyPath !== undefined && before.keyPath !== after.keyPath) ||
    before.upValues.some((value) => !kept.has(value.toLowerCase()))
  );
}

/** A webhook monitor's check: down with "alert open" and the alert's message as the failure detail's error while one is open, otherwise up. No response time: nothing was reached. */
export function evaluateAlerts(
  monitorId: string,
  open: { readonly message: string | undefined } | undefined,
  now: number
): CheckOutcome {
  return {
    capture: undefined,
    check: {
      attempts: 1,
      bytes: 0,
      monitorId,
      reason: open ? reasons.alert_open : reasons.ok,
      responseMs: undefined,
      result: open ? "down" : "up",
      startedAt: now,
      statusCode: undefined,
    },
    detail: open && {
      assertion: undefined,
      error: open.message,
      monitorId,
      params: { reason: "alert_open" },
      startedAt: now,
    },
  };
}

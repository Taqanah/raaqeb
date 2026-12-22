/**
 * An external alert monitor's address (CONTEXT.md "External alert monitor"): the URL an
 * outside alerting tool posts each alert to. It carries the monitor's token,
 * the same kind a heartbeat monitor has.
 */

/** The path an alerting tool posts to, before the token. */
export const webhookPathPrefix = "/api/webhook/";

const trailingSlash = /\/$/;

/** The unique URL of an external alert monitor at this origin. */
export function webhookUrl(origin: string, token: string): string {
  return `${origin.replace(trailingSlash, "")}${webhookPathPrefix}${token}`;
}

/** A monitor holds this many open alerts; the call that would open one more is refused. */
export const alertsMax = 100;

/** An alert's key is kept whole to this length; a call with a longer one is refused. */
export const alertKeyMaxLength = 512;

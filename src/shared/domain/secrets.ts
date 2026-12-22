/** Where a stored secret may be sent again: the one rule of every save and test, on the server and in the forms. */

import type { CredentialsInput } from "@/shared/schemas/credentials.ts";
import type { MonitorConfig } from "@/shared/schemas/monitor.ts";

/** The addresses an HTTP monitor sends secrets to. */
export interface Destinations {
  readonly proxy?: string | undefined;
  /** An OAuth 2.0 client's token endpoint. */
  readonly tokenUrl?: string | undefined;
  readonly url?: string | undefined;
}

/** The addresses a config and its sign-in send secrets to. */
export const destinationsOf = (
  config: MonitorConfig | undefined,
  auth: CredentialsInput["auth"]
): Destinations =>
  config?.type === "http"
    ? {
        proxy: config.proxy,
        tokenUrl: auth?.kind === "oauth2" ? auth.tokenUrl : undefined,
        url: config.url,
      }
    : {};

const originOf = (address: string) =>
  URL.canParse(address)
    ? new URL(address).protocol + new URL(address).host
    : "";

/** Whether a secret typed for one address may go to another: only where scheme, host and port are the same. A host's name and its IP address are two hosts, since the name can move. */
export function sameOrigin(
  stored: string | undefined,
  sent: string | undefined
): boolean {
  if (stored === undefined || sent === undefined) {
    return stored === sent;
  }
  return originOf(stored) !== "" && originOf(stored) === originOf(sent);
}

/** Which of an HTTP monitor's stored secrets a save may keep. */
export interface KeptSecrets {
  readonly clientSecret: boolean;
  readonly proxy: boolean;
  /** The sign-in and the headers of the URL. */
  readonly target: boolean;
}

/** The secrets kept from the addresses they were typed for to the ones a save names. */
export function keptSecrets(
  stored: Destinations,
  sent: Destinations
): KeptSecrets {
  const proxy =
    sent.proxy === undefined || sameOrigin(stored.proxy, sent.proxy);
  // A proxy reads whatever a plain HTTP request carries, so another one is another address too. With
  // no stored URL known, a URL not typed yet is not the same one.
  const target =
    proxy && stored.url !== undefined && sameOrigin(stored.url, sent.url);
  // The token a client secret earns goes to the URL.
  const clientSecret = target && sameOrigin(stored.tokenUrl, sent.tokenUrl);
  return { clientSecret, proxy, target };
}

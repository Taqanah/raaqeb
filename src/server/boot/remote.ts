/**
 * Which install a process that runs away from it talks to: the address and
 * the secret a probe and the client commands read from their own pair of
 * variables, one rule for both.
 */
import { isOrigin } from "@/shared/schemas/address.ts";

/** The hosts a plain http address may name: nothing leaves this machine. */
const loopbackHosts: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "[::1]",
  "localhost",
]);

const oneWord = /^[\x21-\x7e]+$/;

export type RemoteInstall =
  | { readonly ok: true; readonly secret: string; readonly server: string }
  | { readonly message: string; readonly ok: false };

/** The pair of variables, each with what its messages say: `where` the secret is shown, `crossing` what plain http would give away. */
export interface RemoteVariables {
  readonly crossing: string;
  readonly secret: `RAAQEB_${string}`;
  readonly server: `RAAQEB_${string}`;
  readonly where: string;
}

/** The install's origin and the secret, or which variable is wrong and why; a message never holds a value. */
export function remoteInstall(
  env: Readonly<Record<string, string | undefined>>,
  names: RemoteVariables
): RemoteInstall {
  const refuse = (message: string) => ({ message, ok: false }) as const;
  const given = env[names.server]?.trim();
  if (!given) {
    return refuse(
      `${names.server} is not set: give the install's public address, as https://status.example.com`
    );
  }
  const url = URL.parse(given);
  const server = url?.origin;
  if (!(url && server && isOrigin(server))) {
    return refuse(
      `${names.server} is not an address (${given.length} characters)`
    );
  }
  if (url.protocol !== "https:" && !loopbackHosts.has(url.hostname)) {
    return refuse(
      `${names.server} must be https: ${names.crossing} would cross the network in clear`
    );
  }
  const secret = env[names.secret]?.trim();
  if (!secret) {
    return refuse(`${names.secret} is not set: ${names.where}`);
  }
  if (!oneWord.test(secret)) {
    return refuse(
      `${names.secret} holds a character no key has (${secret.length} characters): copy it again`
    );
  }
  return { ok: true, secret, server };
}

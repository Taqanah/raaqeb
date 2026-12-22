/**
 * A monitor's credentials at rest: an
 * HTTP monitor's auth, headers, client certificate key and passphrase and its own proxy's user name and password, a database monitor's connection URL,
 * sealed with the install key into one column, opened only by what
 * sends them (the scheduler and "test now"), and read back into the form as
 * names only, and whether a URL is stored. A secret the form leaves out
 * keeps the stored one.
 */

import { decrypt, encrypt, type InstallKey } from "@/server/boot/installkey.ts";
import type { KeptSecrets } from "@/shared/domain/secrets.ts";
import {
  type Credentials,
  type CredentialsInput,
  type CredentialsView,
  credentialsSchema,
  type Header,
  type HeaderInput,
} from "@/shared/schemas/credentials.ts";
import { type Invalid, type Issue, invalidAt } from "@/shared/schemas/issue.ts";

/** Every secret kept: what an external alert monitor asks its callers for is sent nowhere. */
export const allKept: KeptSecrets = {
  clientSecret: true,
  proxy: true,
  target: true,
};

/** The credentials a save leaves, a part or a secret left out taken from the stored ones where it is kept, or a refusal naming each secret that has to be sent. */
export function mergeCredentials(
  input: CredentialsInput,
  stored: Credentials | undefined,
  kept: KeptSecrets
): Credentials | Invalid {
  const issues: Issue[] = [];
  const missing = (...at: (number | string)[]): undefined => {
    issues.push({ code: "secret_not_stored", path: ["credentials", ...at] });
  };
  const auth = mergeAuth(input.auth, stored?.auth, kept, missing);
  const proxyAuth = mergeProxyAuth(
    input,
    stored?.proxyAuth,
    kept.proxy,
    missing
  );
  const clientKey = mergeClientKey(input.clientKey, stored?.clientKey);
  const names = stored?.headers.map(({ name }) => ({ name }));
  const headers = mergeHeaders(
    input.headers ?? names ?? [],
    kept.target ? (stored?.headers ?? []) : []
  );
  for (const [index, header] of headers.entries()) {
    if (!header) {
      missing("headers", index, "value");
    }
  }
  return issues.length > 0
    ? invalidAt(...issues)
    : {
        auth,
        ...(clientKey && { clientKey }),
        headers: headers.filter((header) => header !== undefined),
        ...(proxyAuth && { proxyAuth }),
      };
}

/** Each header with its value, one left out taken from the stored header of its name; nothing in the place of one with none stored. */
export function mergeHeaders(
  sent: readonly HeaderInput[],
  stored: readonly Header[]
): (Header | undefined)[] {
  const kept = new Map(
    stored.map(({ name, value }) => [name.toLowerCase(), value])
  );
  return sent.map(({ name, value = kept.get(name.toLowerCase()) }) =>
    value === undefined ? undefined : { name, value }
  );
}

/** The sign-ins an input keeps the stored secret of, as they would be sent: their user, client or scope says what the secret is used for. */
export function keptSignIns(
  { auth, proxyAuth }: CredentialsInput,
  sent: Credentials
): Pick<Credentials, "auth" | "proxyAuth"> {
  return {
    auth: auth === null || secretIn(auth) !== undefined ? undefined : sent.auth,
    proxyAuth:
      proxyAuth === null || proxyAuth?.password !== undefined
        ? undefined
        : sent.proxyAuth,
  };
}

function secretIn(auth: CredentialsInput["auth"]): string | undefined {
  switch (auth?.kind) {
    case "basic":
      return auth.password;
    case "bearer":
      return auth.token;
    case "oauth2":
      return auth.clientSecret;
    default:
      return;
  }
}

/** The client key and passphrase to store; none when none is posted, or when a left-out key has none stored to keep, which leaves the certificate without a key for the save to refuse by name. A typed key replaces the stored passphrase with its own, or none; a kept key keeps its passphrase unless one is typed. */
function mergeClientKey(
  input: CredentialsInput["clientKey"],
  stored: Credentials["clientKey"]
): Credentials["clientKey"] {
  if (input === undefined || typeof input === "boolean") {
    return stored;
  }
  if (input === null) {
    return;
  }
  if (input.key !== undefined) {
    return {
      key: input.key,
      ...(input.passphrase !== undefined && { passphrase: input.passphrase }),
    };
  }
  if (stored === undefined) {
    return;
  }
  const passphrase = input.passphrase ?? stored.passphrase;
  return { key: stored.key, ...(passphrase !== undefined && { passphrase }) };
}

/** The proxy's user name and password to store. The name alone, as the read answers it, is a sign-in with its password left out. */
function mergeProxyAuth(
  { proxyAuth, proxyUser }: CredentialsInput,
  stored: Credentials["proxyAuth"],
  kept: boolean,
  missing: (...at: string[]) => undefined
): Credentials["proxyAuth"] {
  const user = proxyAuth?.user ?? proxyUser ?? stored?.user;
  if (proxyAuth === null || user === undefined) {
    return;
  }
  const password = proxyAuth?.password ?? (kept ? stored?.password : undefined);
  return password === undefined
    ? missing("proxyAuth", "password")
    : { password, user };
}

/** The auth to store. One left out is the stored one with its secret left out. */
function mergeAuth(
  input: CredentialsInput["auth"],
  stored: Credentials["auth"],
  kept: KeptSecrets,
  missing: (...at: string[]) => undefined
): Credentials["auth"] {
  const auth: CredentialsInput["auth"] =
    input === undefined ? authView(stored) : input;
  const keeps = stored?.kind === "oauth2" ? kept.clientSecret : kept.target;
  const old = keeps ? stored : undefined;
  switch (auth?.kind) {
    case "basic": {
      const password =
        auth.password ??
        (old?.kind === "basic" ? old.password : missing("auth", "password"));
      return password === undefined ? undefined : { ...auth, password };
    }
    case "bearer": {
      const token =
        auth.token ??
        (old?.kind === "bearer" ? old.token : missing("auth", "token"));
      return token === undefined ? undefined : { ...auth, token };
    }
    case "oauth2": {
      const clientSecret =
        auth.clientSecret ??
        (old?.kind === "oauth2"
          ? old.clientSecret
          : missing("auth", "clientSecret"));
      return clientSecret === undefined ? undefined : { ...auth, clientSecret };
    }
    default:
      return;
  }
}

/** The ciphertext of the credentials, or nothing when there are none to store. */
export function sealCredentials(
  key: InstallKey,
  credentials: Credentials
): Promise<string | undefined> {
  if (isEmpty(credentials)) {
    return Promise.resolve(undefined);
  }
  return encrypt(key, JSON.stringify(credentials));
}

/** Whether there is nothing to seal. */
export function isEmpty(credentials: Credentials): boolean {
  return (
    credentials.auth === undefined &&
    credentials.clientKey === undefined &&
    credentials.headers.length === 0 &&
    credentials.proxyAuth === undefined &&
    credentials.url === undefined
  );
}

/** The credentials behind a ciphertext, or nothing when the key cannot open it or what it holds no longer fits the schema. */
export async function openCredentials(
  key: InstallKey,
  sealed: string
): Promise<Credentials | undefined> {
  const text = await decrypt(key, sealed);
  if (text === undefined) {
    return;
  }
  const parsed = credentialsSchema.safeParse(parseJson(text));
  return parsed.success ? parsed.data : undefined;
}

/** What of an auth the edit form may show: never a secret. */
function authView(auth: Credentials["auth"]): CredentialsView["auth"] {
  switch (auth?.kind) {
    case "basic":
      return { kind: "basic", user: auth.user };
    case "bearer":
      return { kind: "bearer" };
    case "oauth2": {
      const { clientSecret: _, ...shown } = auth;
      return shown;
    }
    default:
      return;
  }
}

/** What the edit form may show of the credentials: never a secret. */
export function credentialsView(
  credentials: Credentials | undefined
): CredentialsView {
  return {
    auth: authView(credentials?.auth),
    ...(credentials?.clientKey && { clientKey: true as const }),
    headers: (credentials?.headers ?? []).map(({ name }) => ({ name })),
    proxyUser: credentials?.proxyAuth?.user,
    url: credentials?.url !== undefined,
  };
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Not JSON: the caller reads it as no credentials.
  }
}

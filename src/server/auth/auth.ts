/**
 * Sign-in and sign-out go over HTTP through `handleAuth`, so Better Auth's rate limit, origin check
 * and disabled-paths check apply: they run only in its router, never on `auth.api`. The rate limit
 * keys on the client address the entry resolved behind the trusted proxies (server/boot/proxies.ts).
 */

import type { AuthContext, BetterAuthPlugin } from "better-auth";
import {
  APIError,
  createAuthMiddleware,
  getSessionFromCtx,
  isAPIError,
} from "better-auth/api";
import { generateRandomString } from "better-auth/crypto";
import { betterAuth } from "better-auth/minimal";
import { twoFactor } from "better-auth/plugins/two-factor";
import { createAttemptLimiter } from "@/server/attempts.ts";
import { record } from "@/server/audit/audit.ts";
import type { InstallKey } from "@/server/boot/installkey.ts";
import { clientAddressHeader } from "@/server/boot/proxies.ts";
import type { BootSettings } from "@/server/boot/settings.ts";
import { error as logError, info as logInfo, reasonOf } from "@/server/log.ts";
import { readPublicAddress } from "@/server/settings/address.ts";
import type { AuthDatabase } from "@/server/storage/auth.ts";
import { answerLimitMs, withinLimit } from "@/server/storage/deadline.ts";
import type { Storage } from "@/server/storage/storage.ts";
import { claimsOf } from "@/server/team/presented.ts";
import { can, type Role } from "@/shared/domain/roles.ts";
import { emailMaxLength } from "@/shared/schemas/auth.ts";
import { roleSchema } from "@/shared/schemas/team.ts";
import {
  closedGate,
  type InvitationGate,
  invitationAccept,
  invitationGate,
} from "./invitation.ts";
import {
  createKnownBrowsers,
  type KnownBrowsers,
  knownBrowserCookieName,
  knownBrowserCookieOptions,
  knownBrowsersOf,
} from "./known-browsers.ts";
import { authMailOver } from "./mail.ts";
import { hashPassword, verifyPassword } from "./password.ts";
import { disabledPaths, unblockablePaths } from "./paths.ts";
import { parseSecrets, resolveSecrets } from "./secret.ts";
import {
  type LinkCheck,
  notInvitedCode,
  passwordRefused,
  readSso,
  type SsoProvider,
  signUpRole,
  ssoCallbackPath,
  ssoPlugin,
  ssoProviderId,
  ssoReplaced,
  ssoRequiredCode,
  ssoRequired as ssoRequiredStored,
  testDiscovery,
} from "./sso.ts";

/** The boot settings auth reads; the request context carries them beside the storage. The install key opens the auth email channel's secrets. */
export type AuthBoot = Pick<BootSettings, "betterAuthSecrets" | "installKey">;

/** The mail an instance sends; server/auth/mail.ts builds it over a storage, the reset command captures it. */
export interface AuthMail {
  /** The one-time code of the second step. Answers whether it went. */
  readonly code: (to: string, code: string) => Promise<boolean>;
  /** The reset link; the request answers the same whether it went or not, so a failure is this function's to log. Answers whether it went. */
  readonly resetLink: (to: string, link: string) => Promise<boolean>;
}

// The sends Better Auth hands off so a request answers before them; Better Auth catches and logs each one's failure.
const handedOff = new Set<Promise<unknown>>();

function handOff(send: Promise<unknown>): void {
  handedOff.add(send);
  const forget = () => handedOff.delete(send);
  send.then(forget, forget);
}

/** Resolves once no reset link or one-time code is left handed off, including those handed off while it waits; the stop path waits on it before closing the storage the send reads. */
export async function mailSettled(): Promise<void> {
  // A request still in flight when the server stopped may hand a send off while this waits.
  while (handedOff.size > 0) {
    // biome-ignore lint/performance/noAwaitInLoops: each pass waits for the sends handed off during the last one
    await Promise.allSettled(handedOff);
  }
}

/** Five reset links mailed to an account in the hour a link lasts. Anyone who knows the address spends them, and while they are spent a link under an hour old is in the account's mail. */
const resetMails = createAttemptLimiter(5, 60 * 60 * 1000);

/** The set-new-password page; the reset link points at it with the token. */
export const resetPagePath = "/reset-password";

/** The reset link: the public address, the page and the core token. */
export function resetLinkOf(publicAddress: string, token: string): string {
  return `${publicAddress}${resetPagePath}?token=${encodeURIComponent(token)}`;
}

/** The issuer of the provider the instance signs in through; none while single sign-on is off or its provider did not answer. */
export async function ssoIssuerOf(auth: Auth): Promise<string | undefined> {
  const { socialProviders } = await auth.$context;
  return socialProviders.find(({ id }) => id === ssoProviderId)?.issuer;
}

/** What a reset link's token can be: Better Auth draws letters and digits. */
const resetToken = /^[\w-]{1,512}$/;

/** Refuses a posted reset token that can be none, before a lookup Postgres would fail on a NUL. */
const resetTokenRefused: BetterAuthPlugin = {
  hooks: {
    before: [
      {
        handler: createAuthMiddleware(() => {
          throw new APIError("BAD_REQUEST", {
            code: "INVALID_TOKEN",
            message: "the reset link is not open",
          });
        }),
        matcher: ({ body, path }) =>
          path === "/reset-password" &&
          typeof body?.token === "string" &&
          !resetToken.test(body.token),
      },
    ],
  },
  id: "raaqeb-reset-token",
};

/** Whether a reset link's token still sets a password: issued, not used and not expired, so the page shows the form or says to ask for a new link. */
export async function resetLinkOpen(
  auth: Auth,
  token: string,
  now: number
): Promise<boolean> {
  return (await resetLinkAccount(auth, token, now)) !== undefined;
}

/** The id of the account an open reset link resets; nothing for a link the install would not honour now. */
export async function resetLinkAccount(
  auth: Auth,
  token: string,
  now: number
): Promise<string | undefined> {
  if (!resetToken.test(token)) {
    return;
  }
  const { internalAdapter } = await auth.$context;
  // The row Better Auth's request writes and its reset deletes (api/routes/password.mjs), its value the account's id.
  const row = await internalAdapter.findVerificationValue(
    `reset-password:${token}`
  );
  if (!row || row.expiresAt.getTime() <= now) {
    return;
  }
  return (await internalAdapter.findUserById(row.value))?.id;
}

/** Deletes every trusted browser: Better Auth's rows are `trust-device-<random>`, one per browser. */
async function forgetTrustedBrowsers(adapter: {
  deleteMany: (input: {
    model: string;
    where: { field: string; operator: "starts_with"; value: string }[];
  }) => Promise<number>;
}): Promise<void> {
  await adapter.deleteMany({
    model: "verification",
    where: [
      { field: "identifier", operator: "starts_with", value: "trust-device-" },
    ],
  });
}

export interface CreateAuthInput {
  /** The versioned secrets text. */
  /** Writes each sign-in's audit entry. */
  readonly audit?: AuthAudit;
  /** The public address as an origin, Better Auth's base URL and its one trusted origin; nothing before onboarding stores one, and then Better Auth infers it from the request. */
  readonly baseURL: string | undefined;
  readonly database: AuthDatabase;
  /** The install key a known browser's cookie is sealed with; without it no browser becomes known and no password try is held back. */
  readonly installKey?: InstallKey;
  /** The invitations the accept endpoint takes; none is open by default. */
  readonly invitations?: InvitationGate;
  /** The counts of known browsers and password tries, one set per storage; fresh ones by default. */
  readonly knownBrowsers?: KnownBrowsers;
  /** Better Auth's own log lines, already prefixed; routed to stderr by default. */
  readonly log?: (line: string) => void;
  readonly mail: AuthMail;
  readonly secrets: string;
  /** The identity provider operators may sign in with; none while single sign-on is off or the provider cannot be used. */
  readonly sso?: SsoProvider;
  /** Whether another provider than `sso` is stored at this moment, for a sign-in the owner's save overtook. */
  readonly ssoReplacedNow?: () => Promise<boolean>;
  /** Whether only an owner signs in with a password: the owner's stored decision, in force whether or not `sso` is there. */
  readonly ssoRequired?: boolean;
  /** Whether it is stored as required at this moment, for a sign-in the owner's save overtook. */
  readonly ssoRequiredNow?: () => Promise<boolean>;
}

const day = 24 * 60 * 60;
/** The second step's endpoints the browser calls between the password and the code. */
const secondStepPaths = new Set([
  "/two-factor/send-otp",
  "/two-factor/verify-backup-code",
  "/two-factor/verify-otp",
  "/two-factor/verify-totp",
]);
/** The second step's code: five minutes and three attempts. */
const codeMinutes = 5;
const codeAttempts = 3;

/** Ten backup codes of lower-case letters and digits, `xxxxx-xxxxx`, so one copied from paper has no case to get wrong. */
function backupCodes(): string[] {
  return Array.from({ length: 10 }, () => {
    const code = generateRandomString(10, "a-z", "0-9");
    return `${code.slice(0, 5)}-${code.slice(5)}`;
  });
}

/** Where a backup code is spent or made: only for an authenticator app in force. */
const backupCodePaths = new Set([
  "/two-factor/generate-backup-codes",
  "/two-factor/verify-backup-code",
]);
/** An app code's window: its 30 seconds and the 30 either side, with a margin. */
const usedCodeMs = 2 * 60 * 1000;

function usedCodeOf(account: string, code: string): string {
  return `totp-used-${account}-${code}`;
}

/**
 * The name the authenticator app lists the install under: its host name, so
 * two installs stay apart. A colon separates issuer from account in the
 * app's label, so a port is left out and an IPv6 address leaves the name
 * alone.
 */
function issuerOf(baseURL: string | undefined): string {
  const host = baseURL ? new URL(baseURL).hostname : "";
  return host === "" || host.includes(":") ? "Raaqeb" : `Raaqeb (${host})`;
}

type HookContext = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

/** The account a pending sign-in names: the plugin's signed `two_factor` cookie (plugins/two-factor/constant.mjs) holds a verification row's identifier, whose value is the account's id. */
async function pendingAccount(ctx: HookContext): Promise<string | undefined> {
  const cookie = ctx.context.createAuthCookie("two_factor");
  const identifier = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
  if (!identifier) {
    return;
  }
  return (
    (await ctx.context.internalAdapter.findVerificationValue(identifier))
      ?.value ?? undefined
  );
}

/**
 * The second step's code endpoints. Over HTTP they serve a pending sign-in
 * only: with a session they would switch the second step on without the
 * password or a test, and the settings page confirms the app on the server.
 * Backup codes count only once the app's first code was entered; Better Auth
 * would take those of a setup left halfway. An app code that signed in is
 * refused again inside its window.
 */
async function guardCodes(ctx: HookContext): Promise<void> {
  const session = await getSessionFromCtx(ctx);
  if (ctx.request && session && secondStepPaths.has(ctx.path)) {
    throw new APIError("FORBIDDEN", {
      code: "SIGNED_IN",
      message: "the second step's codes are for a pending sign-in",
    });
  }
  const account = session?.user.id ?? (await pendingAccount(ctx));
  if (!account) {
    // Better Auth answers a missing or spent pending sign-in itself.
    return;
  }
  if (ctx.path === "/two-factor/send-otp") {
    const at = Date.now();
    if (!codeMails.take(account, at)) {
      throw new APIError("TOO_MANY_REQUESTS", {
        code: "TOO_MANY_CODES_SENT",
        message: "too many codes mailed to this account lately",
      });
    }
    if (ctx.request) {
      codeMailAt.set(ctx.request, at);
    }
  }
  // Not judged at all while locked, the right code included: judging it would answer a guess.
  if (
    finishingPaths.has(ctx.path) &&
    wrongCodes.retryAfter(account, Date.now()) > 0
  ) {
    throw new APIError("TOO_MANY_REQUESTS", {
      code: lockedCode,
      message: "too many wrong codes for this account lately",
    });
  }
  if (backupCodePaths.has(ctx.path)) {
    const app = await ctx.context.adapter.findOne<{ verified?: boolean }>({
      model: "twoFactor",
      where: [{ field: "userId", value: account }],
    });
    // The plugin's own rule for an app at sign-in (plugins/two-factor/index.mjs).
    if (!app || app.verified === false) {
      throw new APIError("BAD_REQUEST", {
        code: "BACKUP_CODES_NOT_ENABLED",
        message: "backup codes count once the authenticator app is in force",
      });
    }
  }
  const code: unknown = ctx.body?.code;
  if (ctx.path === "/two-factor/verify-totp" && typeof code === "string") {
    const used = await ctx.context.internalAdapter.findVerificationValue(
      usedCodeOf(account, code)
    );
    if (used && used.expiresAt > new Date()) {
      throw new APIError("UNAUTHORIZED", {
        code: "INVALID_CODE",
        message: "the app's code was used already",
      });
    }
  }
}

/** What a wrong second-step code is answered with. */
const wrongCodeAnswers = new Set(["INVALID_BACKUP_CODE", "INVALID_CODE"]);

/** The codes that finish a pending sign-in; asking for an emailed code finishes nothing. */
const finishingPaths = new Set(
  [...secondStepPaths].filter((path) => path !== "/two-factor/send-otp")
);

/** Counts a wrong code against the account of the pending sign-in it was typed for. */
async function countWrongCode(
  ctx: HookContext,
  returned: APIError
): Promise<void> {
  if (
    !(
      finishingPaths.has(ctx.path) &&
      wrongCodeAnswers.has(String(returned.body?.code))
    )
  ) {
    return;
  }
  const account = await pendingAccount(ctx);
  if (account) {
    wrongCodes.take(account, Date.now());
  }
}

/**
 * The endpoints that check the signed-in account's current password, on the server, where Better
 * Auth's rate limit never runs. Counted here per account: five wrong ones in a quarter of an hour
 * hold every check until the oldest is that old, and ten checks a minute, since each costs a hash.
 */
const passwordCheckPaths = new Set([
  "/change-password",
  "/two-factor/disable",
  "/two-factor/enable",
  "/two-factor/generate-backup-codes",
  "/two-factor/get-totp-uri",
  "/verify-password",
]);
const passwordAttempts = 5;
const passwordWindowMs = 15 * 60 * 1000;

/** Ten wrong second-step codes in a quarter of an hour lock the account's second step for as long: Better Auth keeps its own such count on the authenticator app's row, which an account with emailed codes alone does not have. */
const wrongCodes = createAttemptLimiter(10, 15 * 60 * 1000);
/** Five codes mailed to an account in the five minutes a code lasts, across its sign-ins. Only a pending sign-in, which took the password, spends them. */
const codeMails = createAttemptLimiter(5, codeMinutes * 60 * 1000);
// When each ask took its place, so a code that never left gives it back.
const codeMailAt = new WeakMap<Request, number>();
/** The code Better Auth's own lock answers with, which the sign-in page words. */
const lockedCode = "ACCOUNT_TEMPORARILY_LOCKED";

/** The code a check the account's wrong passwords hold back answers with. */
export const tooManyPasswordsCode = "TOO_MANY_PASSWORD_ATTEMPTS";

// Each account's recent wrong passwords, process-wide like Better Auth's own limit.
const wrongPasswords = createAttemptLimiter(passwordAttempts, passwordWindowMs);
const passwordChecks = createAttemptLimiter(10, 60 * 1000);

// The test message and an address change's notice go to an address the account chose.
const accountMail = createAttemptLimiter(5, 10 * 60 * 1000);

/** Takes one of the account's five mails in ten minutes, the allowance subscribing has; false past it. An account that may test a channel can send to any address already, and is not counted. */
export const takeAccountMail = (
  account: { readonly id: string; readonly role?: unknown },
  now: number
): boolean =>
  can(roleSchema.catch("viewer").parse(account.role), "channels") ||
  accountMail.take(account.id, now);

/** Refuses a password check while the account's wrong passwords hold it back. */
async function guardPasswordCheck(ctx: HookContext): Promise<void> {
  const session = await getSessionFromCtx(ctx);
  const now = Date.now();
  if (
    session &&
    (wrongPasswords.retryAfter(session.user.id, now) > 0 ||
      !passwordChecks.take(session.user.id, now))
  ) {
    throw new APIError("TOO_MANY_REQUESTS", {
      code: tooManyPasswordsCode,
      message: "too many password checks for this account lately",
    });
  }
}

/** Counts a wrong password against the signed-in account. */
async function countWrongPassword(ctx: HookContext): Promise<void> {
  const session = await getSessionFromCtx(ctx);
  if (session) {
    wrongPasswords.take(session.user.id, Date.now());
  }
}

/** The provider's callback as Better Auth's router names it. */
const callbackPath = "/callback/:id";

/** The endpoints whose new session is a sign-in: the password, a code that finishes one, an accepted invitation, onboarding's sign-up, the provider's callback. */
const signingInPaths = new Set([
  "/sign-in/email",
  "/sign-up/email",
  "/invitation/accept",
  callbackPath,
  ...finishingPaths,
]);

/** The endpoints that replace the session they are called with: a password change and the second step's switches. */
const renewingPaths = [
  "/change-password",
  "/two-factor/disable",
  "/two-factor/enable",
];

/** Where each record of a sign-in is made. A path not listed is one no rule here was written for, so what it makes is refused. */
const knownPaths = {
  account: new Set([
    callbackPath,
    "/invitation/accept",
    "/reset-password",
    "/sign-up/email",
  ]),
  session: new Set([...signingInPaths, ...renewingPaths]),
  user: new Set([callbackPath, "/invitation/accept", "/sign-up/email"]),
} as const;

/** The code an unknown path is refused with. */
const unknownPathCode = "UNKNOWN_SIGN_IN_PATH";

/** The refusal of a password that single sign-on took from the account. */
function ssoRequiredRefusal(): APIError {
  return new APIError("FORBIDDEN", {
    code: ssoRequiredCode,
    message: "the account signs in through single sign-on",
  });
}

/** How a session made in place of another signed in: Better Auth copies the old one's fields when the second step is switched, and drops them at a password change. */
function methodKept(
  made: object,
  ctx: Pick<HookContext, "context" | "path"> | null
): "oidc" | "password" {
  const old =
    ctx?.path === "/change-password" ? ctx.context.session?.session : made;
  return old && "method" in old && old.method === "oidc" ? "oidc" : "password";
}

/** Better Auth's code for a wrong password or an address with no account. */
const wrongPasswordCode = "INVALID_EMAIL_OR_PASSWORD";

/** The code a sign-in through the provider is refused with when its identity was removed meanwhile. */
const identityRemovedCode = "IDENTITY_REMOVED";

/** Why a link is gone that nobody removed, and why a sign-in through the provider before this one is refused. */
const providerChangedCode = "PROVIDER_CHANGED";

/** The code an id token posted by the browser is refused with. */
const idTokenRefusedCode = "ID_TOKEN_REFUSED";

/** Whether an endpoint answered with a refusal; the provider's callback answers a sign-in with a redirect, which Better Auth throws as an error too. */
function refused(returned: unknown): returned is APIError {
  return isAPIError(returned) && returned.statusCode >= 400;
}

/**
 * One log line per sign-in attempt over HTTP, with the client address and
 * never the email: a password that needs the second step waits, a code
 * that passes signs in. A plugin, so it runs after the two-factor plugin's
 * hook has decided whether a code is due. A 429 never reaches here. Each
 * sign-in, and each refused one with the email typed or the provider gave
 * and the code it was refused with, is also an audit entry; a sign-in that
 * waits for its second step is one once the code passes.
 */
function signInLog(
  log: (line: string) => void,
  audit: AuthAudit | undefined,
  providerEmails: WeakMap<Request, string>
): BetterAuthPlugin {
  return {
    hooks: {
      before: [
        {
          // An id token posted here would sign in past every step that knows the provider by its callback, with no nonce to tie it to this browser, and no page of Raaqeb's sends one. No after hook runs once this refuses, so the attempt is written here.
          handler: createAuthMiddleware(async (ctx) => {
            const address =
              ctx.request?.headers.get(clientAddressHeader) ?? undefined;
            log(
              `sign-in through single sign-on refused from ${address ?? "an unknown address"}`
            );
            await audit?.({
              action: "sign_in.refuse",
              actor: undefined,
              address,
              input: { method: "provider", reason: idTokenRefusedCode },
            });
            throw new APIError("FORBIDDEN", {
              code: idTokenRefusedCode,
              message: "a sign-in through the provider goes by its redirect",
            });
          }),
          matcher: (ctx) =>
            ctx.path === "/sign-in/social" && Boolean(ctx.body?.idToken),
        },
        {
          // Better Auth hashes the password typed for an address with no account, and hashing an empty one throws: a 500 there and a 401 elsewhere told who has an account. No after hook runs once this refuses, so it writes what a wrong password leaves.
          handler: createAuthMiddleware(async (ctx) => {
            const address =
              ctx.request?.headers.get(clientAddressHeader) ?? undefined;
            // Better Auth's own order, so the body is a wrong password's to the byte.
            const wrong = new APIError("UNAUTHORIZED", {
              message: "Invalid email or password",
              code: wrongPasswordCode,
            });
            log(
              `${logEventOf(ctx.path, false, wrong, false)} from ${address ?? "an unknown address"}`
            );
            const typed: unknown = ctx.body?.email;
            await audit?.({
              action: "sign_in.refuse",
              actor: undefined,
              address,
              input: {
                ...(typeof typed === "string" && {
                  email: typed.toLowerCase(),
                }),
                method: methodOf(ctx.path),
                reason: wrongPasswordCode,
              },
            });
            throw wrong;
          }),
          matcher: (ctx) =>
            ctx.request !== undefined &&
            ctx.path === "/sign-in/email" &&
            ctx.body?.password === "",
        },
      ],
      after: [
        {
          handler: createAuthMiddleware(async (ctx) => {
            const address = ctx.request?.headers.get(clientAddressHeader);
            const returned: unknown = ctx.context.returned;
            const pending =
              typeof returned === "object" &&
              returned !== null &&
              "twoFactorRedirect" in returned;
            const user = ctx.context.newSession?.user;
            log(
              `${logEventOf(ctx.path, user !== undefined, returned, pending)} from ${address ?? "an unknown address"}`
            );
            if (pending) {
              return;
            }
            const method = methodOf(ctx.path);
            if (user) {
              await audit?.({
                action: "sign_in.succeed",
                actor: { email: user.email, id: user.id },
                address: address ?? undefined,
                input: { method },
              });
              return;
            }
            // A refused sign-in names the email typed or the provider gave, never the password, and the code it was refused with.
            const typed: unknown =
              ctx.body?.email ??
              (ctx.request && providerEmails.get(ctx.request));
            await audit?.({
              action: "sign_in.refuse",
              actor: undefined,
              address: address ?? undefined,
              input: {
                ...(typeof typed === "string" && {
                  email: typed.toLowerCase(),
                }),
                method,
                reason: refusalOf(returned),
              },
            });
          }),
          matcher: (ctx) =>
            ctx.request !== undefined &&
            (ctx.path === "/sign-in/email" ||
              ctx.path === "/invitation/accept" ||
              // A POST decides nothing: Better Auth sends it on as the GET. Counted, any script could fill the log.
              (ctx.path === callbackPath && ctx.request.method !== "POST") ||
              finishingPaths.has(ctx.path ?? "")),
        },
      ],
    },
    id: "raaqeb-sign-in-log",
  };
}

/** The code a sign-in was refused with: the answer's own, or the one the provider's callback redirects with. */
function refusalOf(returned: unknown): string | undefined {
  if (!isAPIError(returned)) {
    return;
  }
  const code: unknown = returned.body?.code;
  return typeof code === "string"
    ? code
    : (new URL(
        new Headers(returned.headers).get("location") ?? "/",
        "http://raaqeb.invalid"
      ).searchParams.get("error") ?? undefined);
}

/** A sign-in attempt's log line, before its address. */
function logEventOf(
  path: string,
  signedIn: boolean,
  returned: unknown,
  pending: boolean
): string {
  if (path === callbackPath) {
    return signedIn
      ? "sign-in through single sign-on"
      : "sign-in through single sign-on refused";
  }
  if (refused(returned)) {
    return path === "/sign-in/email"
      ? "sign-in refused"
      : "sign-in refused at the second step";
  }
  return pending ? "sign-in waits for the second step" : "sign-in";
}

/** How an endpoint signs in, as an audit entry names it. */
function methodOf(path: string): string {
  if (path === callbackPath) {
    return "provider";
  }
  if (path === "/invitation/accept") {
    return "invitation";
  }
  return path === "/sign-in/email" ? "password" : "second_step";
}

/** Writes a sign-in's audit entry (server/audit/audit.ts); none for an instance built without a storage's log. */
export type AuthAudit = (event: {
  readonly action: string;
  readonly actor: { readonly email: string; readonly id: string } | undefined;
  readonly address: string | undefined;
  readonly input: unknown;
}) => Promise<void>;

/** The Better Auth instance for these inputs: minimal build, Argon2id, UUIDv7 ids, 7-day sessions refreshed daily, the disabled-paths list, the in-memory rate limit keyed on the address the entry resolved. */
export function createAuth(input: CreateAuthInput) {
  const log = input.log ?? logError;
  const invitations = input.invitations ?? closedGate;
  const { sso } = input;
  const ssoRequired = input.ssoRequired === true;
  const browsers = input.knownBrowsers ?? createKnownBrowsers();
  const secure = input.baseURL?.startsWith("https://") ?? false;
  /** A known browser has a larger allowance at its address, 12 in the window: a neighbour stops at the stranger's three and cannot use it up, and a burst from the browser itself is bounded before its wrong passwords are counted. */
  const moreIfKnown = async (
    request: Request,
    rule: { max: number; window: number }
  ) =>
    input.installKey &&
    (await browsers.read(input.installKey, request.headers.get("cookie")))
      ? { ...rule, max: 12 }
      : rule;
  /** The known browser a password sign-in comes from, when it is known for the account typed. */
  const knownFor = async (ctx: HookContext) => {
    if (ctx.path !== "/sign-in/email" || !(ctx.request && input.installKey)) {
      return { checked: false, known: undefined } as const;
    }
    const known = await browsers.read(
      input.installKey,
      ctx.request.headers.get("cookie")
    );
    const typed = String(ctx.body?.email ?? "").toLowerCase();
    // Known for the account typed: the cookie names an id, so an address a new account took again is not the old account's.
    const account = known
      ? (await ctx.context.internalAdapter.findUserByEmail(typed))?.user.id
      : undefined;
    return {
      checked: true,
      known: known && account === known.account ? known : undefined,
      typed,
    } as const;
  };
  /** A password try from a browser not known for the account typed is held to that account's tries and the install's password checks, before any hash. */
  const guardGuess = async (ctx: HookContext) => {
    // No account has a longer address, and counting one would let each typed address hold memory of its own size.
    if (
      ctx.path === "/sign-in/email" &&
      String(ctx.body?.email ?? "").length > emailMaxLength
    ) {
      throw new APIError("BAD_REQUEST", {
        code: "INVALID_EMAIL",
        message: "Invalid email",
      });
    }
    const sign = await knownFor(ctx);
    const wait =
      sign.checked && !sign.known ? browsers.guessWait(sign.typed) : 0;
    if (wait > 0) {
      throw new APIError(
        "TOO_MANY_REQUESTS",
        {
          code: tooManyPasswordsCode,
          message: "too many password tries lately",
        },
        { "retry-after": String(wait) }
      );
    }
  };
  /** A known browser's wrong password for its own account counts against it; ten and it is a stranger's again. */
  const countKnownWrong = async (ctx: HookContext) => {
    const { known } = await knownFor(ctx);
    if (known) {
      browsers.countWrong(known);
    }
  };
  /** The session rule asked early: a check of the password that single sign-on took from the account, or its new app's first code, is refused before it changes the account. */
  const guardRequired = async (ctx: HookContext) => {
    const session = await getSessionFromCtx(ctx);
    if (
      session &&
      session.session.method !== "oidc" &&
      passwordRefused(ssoRequired, String(session.user.role))
    ) {
      throw ssoRequiredRefusal();
    }
  };
  /** The refusal of a provider session whose identity is no longer linked to the account. */
  const identityGone = async (
    session: { readonly userId: string },
    ctx: Pick<HookContext, "context" | "request">
  ): Promise<APIError | undefined> => {
    const subject = ctx.request && providerSubjects.get(ctx.request);
    if (!subject) {
      return;
    }
    const linked = await ctx.context.internalAdapter.findAccounts(
      session.userId
    );
    return linked.some((one) => one.accountId === subject)
      ? undefined
      : new APIError("FORBIDDEN", {
          code: identityRemovedCode,
          message: "the identity was removed from the account meanwhile",
        });
  };
  /** The refusal of a session the provider opens once an owner has put another in its place. */
  const replacedMeanwhile = async (session: {
    readonly userId: string;
  }): Promise<APIError | undefined> =>
    "method" in session &&
    session.method === "oidc" &&
    (await input.ssoReplacedNow?.())
      ? new APIError("FORBIDDEN", {
          code: providerChangedCode,
          message: "the identity provider was replaced meanwhile",
        })
      : undefined;
  /** The refusal of a password session whose account single sign-on is required of by now. */
  const overtaken = async (
    session: { readonly userId: string },
    ctx: Pick<HookContext, "context">
  ): Promise<APIError | undefined> => {
    if (
      !(
        "method" in session &&
        session.method === "password" &&
        (await input.ssoRequiredNow?.())
      )
    ) {
      return;
    }
    const user = await ctx.context.internalAdapter.findUserById(session.userId);
    return user && "role" in user && passwordRefused(true, String(user.role))
      ? ssoRequiredRefusal()
      : undefined;
  };
  /** Refuses what an endpoint outside `knownPaths` makes, in the log and the audit log: a Better Auth upgrade that adds a way in, or has an old endpoint sign in, is told of and never let through. */
  const refuseUnknown = async (
    makes: keyof typeof knownPaths,
    ctx: Pick<HookContext, "path" | "request"> | null,
    emailOf: () => Promise<string | undefined>
  ) => {
    if (ctx && knownPaths[makes].has(ctx.path)) {
      return;
    }
    const address = ctx?.request?.headers.get(clientAddressHeader) ?? undefined;
    log(
      `sign-in refused at ${ctx?.path ?? "no endpoint"}, which Raaqeb does not know, from ${address ?? "an unknown address"}`
    );
    await input.audit?.({
      action: "sign_in.refuse",
      actor: undefined,
      address,
      input: {
        email: await emailOf(),
        method: "unknown",
        reason: unknownPathCode,
      },
    });
    throw new APIError("FORBIDDEN", {
      code: unknownPathCode,
      message: "this way to sign in is not one Raaqeb knows",
    });
  };
  /** What a sign-in that made a session leaves: the account's last sign-in, and over HTTP a browser known for the account. A plugin, so it runs after the two-factor plugin's hook has taken back the session a password alone would open. */
  const signedIn: BetterAuthPlugin = {
    hooks: {
      after: [
        {
          handler: createAuthMiddleware(async (ctx) => {
            const user = ctx.context.newSession?.user;
            if (!user || refused(ctx.context.returned)) {
              return;
            }
            await ctx.context.internalAdapter.updateUser(user.id, {
              lastSignInAt: new Date(),
            });
            if (ctx.request && input.installKey) {
              ctx.setCookie(
                knownBrowserCookieName,
                await browsers.seal(input.installKey, user.id),
                { ...knownBrowserCookieOptions, secure }
              );
            }
          }),
          matcher: (ctx) => signingInPaths.has(ctx.path ?? ""),
        },
      ],
    },
    id: "raaqeb-signed-in",
  };
  // The role each address signing up through the provider was admitted with, from the admission check to the account's creation a moment later in the same callback.
  const admitted = new Map<string, Role>();
  // The address the provider gave in a callback, for the audit entry of a sign-in it refuses.
  const providerEmails = new WeakMap<Request, string>();
  // The identity a callback signs in, so its session is refused when the identity was removed meanwhile.
  const providerSubjects = new WeakMap<Request, string>();
  let context: AuthContext | undefined;
  const linkKeeper: BetterAuthPlugin = {
    id: "raaqeb-links",
    init: (ctx) => {
      context = ctx;
    },
  };
  /** Removes the subject's link unless its own latest token names this provider: at another one the same subject is someone else. */
  const checkLink: LinkCheck = async ({ issuer, subject }) => {
    if (!context) {
      throw new Error("a link was asked for before the instance was built");
    }
    const link = await context.internalAdapter.findAccountByKey({
      accountId: subject,
      providerId: ssoProviderId,
    });
    if (!link) {
      return;
    }
    const madeAt = claimsOf({ idToken: link.idToken ?? null, subject })?.iss;
    if (madeAt === issuer) {
      return;
    }
    await context.internalAdapter.deleteAccount(link.id);
    log("a single sign-on link was removed: it was not made at this provider");
    await input.audit?.({
      action: "identity.delete",
      actor: undefined,
      address: undefined,
      input: {
        id: link.userId,
        provider: madeAt,
        reason: providerChangedCode,
        subject,
      },
    });
  };
  return betterAuth({
    // An address that has an account is linked to the provider only when the provider says the address is verified: no provider is trusted without it.
    account: {
      accountLinking: {
        enabled: true,
        // Only an emailed code verifies an account here, so most are unverified locally and the default `true` would stop them linking.
        requireLocalEmailVerified: false,
        trustedProviders: [],
      },
    },
    advanced: {
      // The reset link and the one-time code go after the answer, so the operator's address answers as fast as any other.
      backgroundTasks: { handler: handOff },
      cookiePrefix: "raaqeb",
      // The schema check runs in every environment; Better Auth's default skips it in production.
      database: { generateId: () => Bun.randomUUIDv7(), validateSchema: true },
      // Better Auth skips its origin check under NODE_ENV=test unless told; the check never depends on the environment here.
      disableCSRFCheck: false,
      disableOriginCheck: false,
      // The install decides, never NODE_ENV: Secure once an https address is stored, plain before.
      useSecureCookies: input.baseURL?.startsWith("https://") ?? false,
      // The entry writes this header on every request from the socket peer and
      // the trusted proxies; nothing a client sends survives.
      ipAddress: { ipAddressHeaders: [clientAddressHeader] },
    },
    appName: "Raaqeb",
    baseURL: input.baseURL,
    database: input.database,
    databaseHooks: {
      account: {
        create: {
          // The provider proved the address and nothing here did: whoever accepted the invitation set the password, so it and its sessions go. An owner keeps theirs; only an owner makes one.
          after: async (account, ctx) => {
            if (ctx?.path !== callbackPath) {
              return;
            }
            const adapter = ctx.context.internalAdapter;
            const user = await adapter.findUserById(account.userId);
            if (
              !user ||
              user.emailVerified ||
              ("role" in user && user.role === "owner")
            ) {
              return;
            }
            const password = (await adapter.findAccounts(user.id)).find(
              (one) => one.providerId === "credential"
            );
            if (!password) {
              return;
            }
            await adapter.deleteAccount(password.id);
            await adapter.deleteUserSessions(user.id);
            log(
              "a password was removed: the provider confirmed an address its account never had confirmed"
            );
            // Even a sign-in refused after this, a deactivated account's, has ended the password: the entry says why it stopped working.
            await input.audit?.({
              action: "password.delete",
              actor: { email: user.email, id: user.id },
              address:
                ctx.request?.headers.get(clientAddressHeader) ?? undefined,
              input: { id: user.id, method: "provider" },
            });
          },
          before: async (account, ctx) => {
            await refuseUnknown(
              "account",
              ctx,
              async () =>
                (
                  await ctx?.context.internalAdapter.findUserById(
                    account.userId
                  )
                )?.email
            );
          },
        },
      },
      session: {
        create: {
          // An owner may remove the identity, replace the provider or require single sign-on while a sign-in is in progress. Asked once the session is stored: each change is stored before or as it ends the sessions, so one side always meets the other.
          after: async (session, ctx) => {
            const refusal =
              ctx &&
              ((await identityGone(session, ctx)) ??
                (await replacedMeanwhile(session)) ??
                (await overtaken(session, ctx)));
            if (refusal) {
              await ctx.context.internalAdapter.deleteSession(session.token);
              throw refusal;
            }
          },
          // A deactivated account makes no session, whichever way it signs in; the password was checked before this.
          before: async (session, ctx) => {
            const user = await ctx?.context.internalAdapter.findUserById(
              session.userId
            );
            await refuseUnknown("session", ctx, () =>
              Promise.resolve(user?.email)
            );
            // The fields are Raaqeb's own (user.additionalFields), which the hook's type leaves out.
            if (user && "deactivatedAt" in user && user.deactivatedAt) {
              throw new APIError("FORBIDDEN", {
                code: "ACCOUNT_DEACTIVATED",
                message: "the account is deactivated",
              });
            }
            const method =
              ctx?.path === callbackPath ? "oidc" : methodKept(session, ctx);
            // One rule for every way a password signs in, a code that finishes one included. Asked once the password or the code was right, so a wrong one answers as before, and of the role the account has now.
            if (
              method === "password" &&
              user &&
              "role" in user &&
              passwordRefused(ssoRequired, String(user.role))
            ) {
              throw ssoRequiredRefusal();
            }
            return { data: { ...session, method } };
          },
        },
      },
      user: {
        create: {
          // The install's first account is its owner (CONTEXT.md "Role"); onboarding makes it. One made through the provider takes the role it was admitted with, and none was refused.
          after: async (user, ctx) => {
            if (ctx?.path === callbackPath) {
              await invitations.forget(user.email);
            }
          },
          before: async (user, ctx) => {
            await refuseUnknown("user", ctx, () => Promise.resolve(user.email));
            if (ctx?.path === callbackPath) {
              const role = admitted.get(user.email.toLowerCase());
              admitted.delete(user.email.toLowerCase());
              if (!role) {
                throw new APIError("FORBIDDEN", {
                  code: notInvitedCode,
                  message: "the address may not sign up",
                });
              }
              return { data: { ...user, role } };
            }
            return ctx &&
              (await ctx.context.internalAdapter.countTotalUsers()) === 0
              ? { data: { ...user, role: "owner" } }
              : { data: user };
          },
        },
      },
    },
    // The provider's sign-in starts at /sign-in/social only while single sign-on is on.
    disabledPaths: sso
      ? disabledPaths.filter((path) => path !== "/sign-in/social")
      : [...disabledPaths],
    emailAndPassword: {
      enabled: true,
      password: { hash: hashPassword, verify: verifyPassword },
      // A reset ends every session; the after hook forgets the trusted browsers.
      revokeSessionsOnPasswordReset: true,
      // The core token, stored as Better Auth's verification row on both backends; one hour.
      resetPasswordTokenExpiresIn: 60 * 60,
      // Every address gets the same answer whether the link went or not; only the log says it did not.
      sendResetPassword: async ({ token, user }) => {
        if (input.baseURL === undefined) {
          log("the reset link was not sent: no public address is stored");
          return;
        }
        // Past the account's five the answer is the same and nothing is mailed, so it never says who has an account.
        const at = Date.now();
        if (!resetMails.take(user.id, at)) {
          return;
        }
        const fifth = resetMails.retryAfter(user.id, at) > 0;
        let went = false;
        try {
          went = await input.mail.resetLink(
            user.email,
            resetLinkOf(input.baseURL, token)
          );
        } finally {
          // A link that never left gives its place back, or an outage of the mail would cost the account an hour.
          if (!went) {
            resetMails.refund(user.id, at);
          }
        }
        if (went && fifth) {
          log(
            "an account was mailed five reset links in an hour: its next asks send none until the oldest is an hour old"
          );
        }
      },
    },
    experimental: { instrumentation: { enabled: false } },
    hooks: {
      // A reset forgets the trusted browsers; an app code that signed in is spent; an emailed code verifies the address. The sign-in log is signInLog.
      after: createAuthMiddleware(async (ctx) => {
        const returned: unknown = ctx.context.returned;
        if (refused(returned)) {
          if (
            passwordCheckPaths.has(ctx.path) &&
            returned.body?.code === "INVALID_PASSWORD"
          ) {
            await countWrongPassword(ctx);
          }
          await countWrongCode(ctx, returned);
          if (returned.body?.code === wrongPasswordCode) {
            await countKnownWrong(ctx);
          }
          return;
        }
        if (ctx.path === "/reset-password") {
          await forgetTrustedBrowsers(ctx.context.adapter);
          return;
        }
        const user = ctx.context.newSession?.user;
        // A sign-in that made a session is the account's last one; a password change re-issuing one is none.
        // An app code that signed in is spent until its window has passed (RFC 6238, 5.2); Better Auth keeps no record.
        // Only a sign-in over HTTP spends it: the setup's first code may sign in next.
        if (
          ctx.path === "/two-factor/verify-totp" &&
          ctx.request &&
          user &&
          typeof ctx.body?.code === "string"
        ) {
          await ctx.context.internalAdapter.createVerificationValue({
            expiresAt: new Date(Date.now() + usedCodeMs),
            identifier: usedCodeOf(user.id, ctx.body.code),
            value: user.id,
          });
        }
        // The address counts as verified the first time an emailed code is entered.
        if (
          ctx.path === "/two-factor/verify-otp" &&
          user &&
          !user.emailVerified
        ) {
          await ctx.context.internalAdapter.updateUser(user.id, {
            emailVerified: true,
          });
        }
      }),
      // A password change ends every other session; the caller cannot opt out.
      before: createAuthMiddleware(async (ctx) => {
        await guardGuess(ctx);
        if (secondStepPaths.has(ctx.path) || backupCodePaths.has(ctx.path)) {
          await guardCodes(ctx);
        }
        if (passwordCheckPaths.has(ctx.path)) {
          await guardPasswordCheck(ctx);
        }
        if (
          passwordCheckPaths.has(ctx.path) ||
          ctx.path === "/two-factor/verify-totp"
        ) {
          await guardRequired(ctx);
        }
        if (ctx.path !== "/change-password") {
          return;
        }
        return {
          context: { ...ctx, body: { ...ctx.body, revokeOtherSessions: true } },
        };
      }),
    },
    // The router writes every refused request through a process-wide logger whose default prints its own line beside ours, ignoring `logger.log`. A refusal is already a line of Raaqeb's; only a failure is written.
    onAPIError: {
      onError: (thrown) => {
        if (!isAPIError(thrown) || thrown.status === "INTERNAL_SERVER_ERROR") {
          log(`better-auth: ${reasonOf(thrown)}`);
        }
      },
    },
    // Better Auth's info and warn lines print addresses or repeat the sign-in events above; errors carry neither.
    logger: {
      level: "error",
      log: (_level, message) => log(`better-auth: ${message}`),
    },
    // The second step: the authenticator app with its backup
    // codes, and the emailed code. Enabling, disabling and new backup codes
    // run on the server only (paths.ts).
    plugins: [
      twoFactor({
        backupCodeOptions: { customBackupCodesGenerate: backupCodes },
        issuer: issuerOf(input.baseURL),
        otpOptions: {
          allowedAttempts: codeAttempts,
          digits: 6,
          period: codeMinutes,
          sendOTP: async ({ otp, user }, ctx) => {
            const at = ctx?.request && codeMailAt.get(ctx.request);
            let went = false;
            try {
              went = await input.mail.code(user.email, otp);
            } finally {
              // A code that never left gives its place back, or an outage of the mail would cost the account its five.
              if (!went && at !== undefined) {
                codeMails.refund(user.id, at);
              }
            }
          },
          storeOTP: "hashed",
        },
        // A trusted browser lasts Better Auth's default of 30 days, pinned by a test.
      }),
      invitationAccept(invitations, (role) =>
        passwordRefused(ssoRequired, role)
      ),
      signedIn,
      resetTokenRefused,
      signInLog(log, input.audit, providerEmails),
      ...(sso ? [linkKeeper, ssoPlugin(sso, checkLink)] : []),
    ],
    // Counted in the router's `onRequest`, before a body is read, by the client address and the path.
    rateLimit: {
      // A reset request sends an email, so it keeps Better Auth's 3 a minute. Starting single sign-on
      // checks no secret, so it gets the general 100 in 10 seconds, not the password's 3: a team
      // behind one NAT would meet those.
      customRules: {
        "/sign-in/email": moreIfKnown,
        "/two-factor/verify-*": moreIfKnown,
        "/invitation/accept": { max: 3, window: 10 },
        "/request-password-reset": { max: 3, window: 60 },
        "/reset-password": { max: 3, window: 10 },
        "/sign-in/social": { max: 100, window: 10 },
      },
      enabled: true,
      storage: "memory",
    },
    secrets: parseSecrets(input.secrets),
    session: {
      // How the session signed in, which the second step an owner requires reads.
      additionalFields: {
        method: { input: false, required: false, type: "string" },
      },
      expiresIn: 7 * day,
      updateAge: day,
    },
    telemetry: { enabled: false },
    // The account page changes the address on the server (server/auth/account.ts) without an email: the second step's codes go to the address in force.
    // Raaqeb's own fields ride on the user row (storage/schema), so the session read carries the role and the preferences with no second query; no request sets one.
    user: {
      // Who may make an account through the provider (sso.ts), read from the raw claims before the account is made; the address is kept for the audit entry of a callback that refuses it.
      validateUserInfo: async ({ source, user }, ctx) => {
        if (
          !sso ||
          source.method !== "oauth" ||
          typeof user.email !== "string"
        ) {
          return;
        }
        if (ctx?.request) {
          providerEmails.set(ctx.request, user.email);
          providerSubjects.set(
            ctx.request,
            String(source.oauth?.profile?.sub ?? "")
          );
        }
        if (source.action !== "create-user") {
          return;
        }
        const decision = await signUpRole(
          sso,
          invitations,
          {
            claims: source.oauth?.profile ?? {},
            email: user.email,
            emailVerified: user.emailVerified === true,
          },
          Date.now()
        );
        if (!decision.ok) {
          return { error: decision.code };
        }
        admitted.set(user.email.toLowerCase(), decision.role);
      },
      // Roles are these columns and the hooks above, not Better Auth's admin plugin (it mounts many endpoints, keeps its own role table beside ours and bans with a reason, an expiry and impersonation, which is not a deactivation) nor its organization plugin (multi-tenant).
      additionalFields: {
        calendar: { input: false, required: false, type: "string" },
        clock: { input: false, required: false, type: "string" },
        deactivatedAt: { input: false, required: false, type: "date" },
        language: { input: false, required: false, type: "string" },
        lastSignInAt: { input: false, required: false, type: "date" },
        role: {
          defaultValue: "viewer",
          input: false,
          required: true,
          type: "string",
        },
        timeZone: { input: false, required: false, type: "string" },
      },
      changeEmail: { enabled: true, updateEmailWithoutVerification: true },
    },
  });
}

/** A Better Auth instance as this module builds it. */
export type Auth = ReturnType<typeof createAuth>;

interface Built {
  readonly auth: Auth;
  readonly key: string;
  /** When an instance built without its unreachable identity provider tries the provider again. */
  readonly retryAt: number | undefined;
}

// One instance per storage; the key is the settings the instance was built from.
const built = new WeakMap<Storage, Built>();
// The instances that serve the provider's callback.
const withSso = new WeakSet<Auth>();
/** How long single sign-on stays off after the provider's discovery document did not answer. */
const ssoRetryMs = 60_000;
// A build in flight, so two first calls at once share one instance and one generated secret.
const building = new WeakMap<Storage, Promise<Auth>>();

/**
 * The instance for an open storage, memoised on the storage and rebuilt when
 * the public address or the secret setting changes, so a settings edit needs
 * no restart and no extra call.
 */
export function authFor(storage: Storage, boot: AuthBoot): Promise<Auth> {
  const inFlight = building.get(storage);
  if (inFlight) {
    return inFlight;
  }
  const build = buildFor(storage, boot).finally(() => building.delete(storage));
  building.set(storage, build);
  return build;
}

/** The settings an instance is built from, read from the storage. */
async function inputsOf(storage: Storage, boot: AuthBoot) {
  const [address, resolved] = await Promise.all([
    readPublicAddress(storage),
    resolveSecrets(storage, boot.betterAuthSecrets),
  ]);
  return { address, resolved };
}

/** One instance over the storage, built from its stored settings and the given mail; `authFor` memoises this, the reset command calls it with a mail that prints. */
export async function buildAuth(
  storage: Storage,
  boot: AuthBoot,
  mail: AuthMail
): Promise<Auth> {
  const { address, resolved } = await inputsOf(storage, boot);
  return createAuth({
    baseURL: address,
    database: storage.authDatabase,
    installKey: boot.installKey,
    invitations: invitationGate(storage),
    knownBrowsers: knownBrowsersOf(storage),
    mail,
    secrets: resolved.secrets,
  });
}

/**
 * The identity provider an instance is built with: the stored one, when its
 * discovery document answers within the test's wait. Better Auth fetches it
 * again with no time limit while the instance starts, and every sign-in,
 * the owner's way back in included, waits on that start.
 */
async function reachable(
  sso: SsoProvider | undefined
): Promise<SsoProvider | undefined> {
  if (!sso || (await testDiscovery(sso.discoveryUrl, fetch)).ok) {
    return sso;
  }
  logError(
    "single sign-on is off for now: the identity provider's discovery document did not answer"
  );
}

async function buildFor(storage: Storage, boot: AuthBoot): Promise<Auth> {
  const [{ address, resolved }, { provider: stored, required }] =
    await Promise.all([
      inputsOf(storage, boot),
      // A setting that cannot be read leaves only an owner's password, as a required one would: what was refused stays refused.
      readSso(storage, boot.installKey).catch(() => ({
        provider: undefined,
        required: true,
      })),
    ]);
  const key = `${address ?? ""}\n${resolved.secrets}\n${required}\n${stored ? JSON.stringify(stored) : ""}`;
  const current = built.get(storage);
  if (
    current?.key === key &&
    (current.retryAt === undefined || Date.now() < current.retryAt)
  ) {
    return current.auth;
  }
  const sso = await reachable(stored);
  if (resolved.generated) {
    logInfo("Better Auth secret generated into the settings table");
  }
  if (resolved.overridden && !current) {
    logInfo(
      "BETTER_AUTH_SECRETS is set; a secret stored in the settings table is not used"
    );
  }
  const auth = createAuth({
    audit: (event) => record(storage, { ...event, now: Date.now() }),
    baseURL: address,
    database: storage.authDatabase,
    installKey: boot.installKey,
    invitations: invitationGate(storage),
    knownBrowsers: knownBrowsersOf(storage),
    mail: authMailOver(
      storage,
      boot.installKey,
      { fetch, now: Date.now },
      logError
    ),
    secrets: resolved.secrets,
    sso,
    ssoRequired: required,
    ssoRequiredNow: () => ssoRequiredStored(storage),
    ssoReplacedNow: sso && (() => ssoReplaced(storage, sso.discoveryUrl)),
  });
  if (sso) {
    withSso.add(auth);
  }
  built.set(storage, {
    auth,
    key,
    retryAt: stored && !sso ? Date.now() + ssoRetryMs : undefined,
  });
  return auth;
}

// The routes with a parameter, as the prefixes a request path would start with.
const blockedPrefixes = unblockablePaths.map(
  (path) => `/api/auth${path.slice(0, path.indexOf(":"))}`
);

/** Settles once the last code sent has been judged, or its turn has run out; never rejects. */
let lastJudged: Promise<unknown> = Promise.resolve();

/**
 * Better Auth reads an account's lock, judges a code, then counts it, so codes judged side by side
 * all pass the lock. A turn ends unanswered after a while: its queries have no time limit.
 */
function judgeInTurn(judge: () => Promise<Response>): Promise<Response> {
  const before = lastJudged;
  const judged = before.then(judge);
  lastJudged = before
    .then(() => withinLimit(judged, answerLimitMs))
    .catch(() => undefined);
  return judged;
}

/**
 * Answers a request under /api/auth: Not Found for a route with a parameter
 * (which the disabled-paths list cannot name) but the identity provider's
 * callback while single sign-on is on, 503 with no body when no database is
 * open or it cannot answer, otherwise Better Auth's handler.
 */
export async function handleAuth(
  storage: Storage | undefined,
  boot: AuthBoot,
  request: Request
): Promise<Response> {
  const notFound = () => new Response("Not Found", { status: 404 });
  const { pathname } = new URL(request.url);
  const callback = pathname === ssoCallbackPath;
  if (
    !callback &&
    blockedPrefixes.some((prefix) => pathname.startsWith(prefix))
  ) {
    return notFound();
  }
  if (!storage) {
    return new Response(null, { status: 503 });
  }
  let auth: Auth;
  try {
    auth = await authFor(storage, boot);
  } catch {
    // The settings the instance is built from could not be read or written.
    return new Response(null, { status: 503 });
  }
  if (finishingPaths.has(pathname.replace("/api/auth", ""))) {
    return judgeInTurn(() => auth.handler(request));
  }
  return callback && !withSso.has(auth) ? notFound() : auth.handler(request);
}

/** The `name` the tests, the e2e installs and the bench seed an account with: none, as an account from single sign-on or an import may have, so its email stands for it. Onboarding takes the owner's name from its account screen. */
export const operatorName = "";

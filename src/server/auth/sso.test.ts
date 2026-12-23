import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import { createAuthEndpoint } from "better-auth/api";
import { betterAuth } from "better-auth/minimal";
import { readAuditLog, record } from "@/server/audit/audit.ts";
import { scratchInstallKey } from "@/server/boot/fixture.ts";
import { decrypt } from "@/server/boot/installkey.ts";
import { clientAddressHeader } from "@/server/boot/proxies.ts";
import type { AuthDatabase } from "@/server/storage/auth.ts";
import { runSql } from "@/server/storage/fixture.ts";
import type { Storage } from "@/server/storage/storage.ts";
import { removeIdentity, transferOwnership } from "@/server/team/team.ts";
import type { SsoInput } from "@/shared/schemas/sso.ts";
import { changeOperatorEmail, changeOperatorPassword } from "./account.ts";
import {
  type Auth,
  type AuthBoot,
  type AuthMail,
  authFor,
  createAuth,
  handleAuth,
  operatorName,
} from "./auth.ts";
import {
  accountIdOf,
  appCode,
  call,
  capturingMail,
  cookiesOf,
  nextAddress,
  type Scratch,
  scratchStorage,
  setsSession,
  silentMail,
  testEmail,
  testOrigin,
  testPassword,
  testSecrets,
} from "./fixture.ts";
import {
  invitationGate,
  invitationTokenHash,
  newInvitationToken,
} from "./invitation.ts";
import {
  type OidcPerson,
  type OidcProviderFixture,
  startOidcProvider,
} from "./oidc-fixture.ts";
import { confirmApp, setUpApp, switchSecondStep } from "./second-step.ts";
import { readOperator } from "./session.ts";
import {
  readSso,
  readSsoOffer,
  readSsoView,
  type SsoProvider,
  saveSso,
  ssoCallbackPath,
  ssoRequired,
  testDiscovery,
} from "./sso.ts";

// Single sign-on against a real OIDC provider on a local port
// (oidc-fixture.ts): the settings that hold it, who may sign up through it,
// linking by a verified address, and the password under single sign-on.
// Over Better Auth's own handler, on both backends.

let provider: OidcProviderFixture;
beforeAll(async () => {
  provider = await startOidcProvider();
});
afterAll(() => {
  provider.stop();
});

let open: Scratch | undefined;
async function scratch(): Promise<Scratch> {
  open = await scratchStorage();
  return open;
}
afterEach(async () => {
  await open?.cleanup();
  open = undefined;
});

function input(over: Partial<SsoInput> = {}): SsoInput {
  return {
    clientId: provider.clientId,
    clientSecret: provider.clientSecret,
    defaultRole: "viewer",
    discoveryUrl: provider.discoveryUrl,
    domains: [],
    enabled: true,
    name: "Company login",
    requireSso: false,
    roleClaim: "groups",
    roleRules: [{ role: "editor", value: "sre" }],
    signUp: "invitation",
    ...over,
  };
}

function ssoOf(over: Partial<SsoProvider> = {}): SsoProvider {
  const { clientSecret: _secret, ...rest } = input();
  return { ...rest, clientSecret: provider.clientSecret, ...over };
}

interface Heard {
  readonly log?: (line: string) => void;
  readonly mail?: AuthMail;
}

/** An instance over the storage with single sign-on as given. */
function ssoInstance(
  s: Scratch,
  sso: SsoProvider,
  { log = () => undefined, mail = silentMail }: Heard = {}
): Auth {
  return createAuth({
    audit: (event) => record(s.storage, { ...event, now: Date.now() }),
    baseURL: testOrigin,
    database: s.storage.authDatabase,
    installKey: s.boot.installKey,
    invitations: invitationGate(s.storage),
    log,
    mail,
    secrets: testSecrets,
    sso,
    ssoRequired: sso.requireSso,
  });
}

/** An instance with the operator (an owner) and single sign-on as given. */
async function ssoAuth(
  s: Scratch,
  sso: SsoProvider = ssoOf(),
  heard: Heard = {}
): Promise<Auth> {
  const auth = ssoInstance(s, sso, heard);
  await auth.api.signUpEmail({
    body: { email: testEmail, name: operatorName, password: testPassword },
  });
  return auth;
}

/** The storage's auth adapter, on which `change` lands whole between a sign-in's checks and its session. */
function beforeSession(
  s: Scratch,
  change: () => Promise<unknown>
): AuthDatabase {
  return (options) => {
    const adapter = s.storage.authDatabase(options);
    return {
      ...adapter,
      create: async (row) => {
        if (row.model === "session") {
          await change();
        }
        return adapter.create(row);
      },
    };
  };
}

/** The browser's whole sign-in through the provider as the person: where Raaqeb sends it at the end, and the cookies it set. */
async function ssoSignIn(
  auth: Auth,
  who: OidcPerson,
  at = provider
): Promise<{ readonly location: string; readonly response: Response }> {
  at.signInAs(who);
  const started = await call(auth, "/sign-in/social", {
    body: {
      callbackURL: "/admin",
      errorCallbackURL: "/sign-in",
      provider: "oidc",
    },
  });
  expect(started.status).toBe(200);
  const { url } = await started.json();
  const authorized = await fetch(url, { redirect: "manual" });
  const back = authorized.headers.get("location") ?? "";
  expect(back.startsWith(`${testOrigin}${ssoCallbackPath}?`)).toBe(true);
  const response = await auth.handler(
    new Request(back, {
      headers: {
        cookie: cookiesOf(started),
        [clientAddressHeader]: nextAddress(),
      },
    })
  );
  // Better Auth redirects to the paths the sign-in page gave, relative to the install.
  const location = new URL(
    response.headers.get("location") ?? "",
    testOrigin
  ).toString();
  return { location, response };
}

const person = (over: Partial<OidcPerson> = {}): OidcPerson => ({
  email: "new@example.com",
  emailVerified: true,
  name: "Nadia",
  sub: "nadia",
  ...over,
});

async function invite(s: Scratch, email: string, role: "editor" | "viewer") {
  // The owner sent it: an invitation is open while its sender may still give its role.
  const owner = await s.storage.operatorAccounts.findByEmail(testEmail);
  await s.storage.invitations.put({
    createdAt: Date.now(),
    email,
    expiresAt: Date.now() + 60_000,
    id: `i-${email}`,
    invitedBy: owner?.id ?? null,
    role,
    tokenHash: invitationTokenHash(newInvitationToken()),
  });
}

describe("an identity linked at the provider before this one", () => {
  const five = { email: testEmail, name: "Owner", sub: "5" };
  const stranger = person({
    email: "mallory@elsewhere.example",
    emailVerified: false,
    name: "Mallory",
    sub: "5",
  });

  /** The owner linked as subject 5 at the first provider, then an instance with another one in its place. */
  async function replaced(s: Scratch, over: Heard = {}) {
    const linked = await ssoSignIn(await ssoAuth(s), person(five));
    expect(setsSession(linked.response)).toBe(true);
    const next = await startOidcProvider();
    const auth = ssoInstance(
      s,
      ssoOf({ discoveryUrl: next.discoveryUrl }),
      over
    );
    return { auth, next };
  }
  const links = async (s: Scratch) =>
    (await s.storage.operatorAccounts.identities()).map((one) => one.subject);

  test("signs nobody in at the new one: a stranger with its subject opens no session", async () => {
    const s = await scratch();
    const { auth, next } = await replaced(s);
    try {
      const { response } = await ssoSignIn(auth, stranger, next);
      expect(setsSession(response)).toBe(false);
      expect(await links(s)).toEqual([]);
      const view = await readAuditLog(s.storage, { kind: "identity" }, "UTC");
      expect(view?.entries).toMatchObject([
        {
          action: "identity.delete",
          actorId: null,
          detail: {
            provider: provider.issuer,
            reason: "PROVIDER_CHANGED",
            subject: "5",
          },
          targetId: await accountIdOf(s.storage),
        },
      ]);
    } finally {
      next.stop();
    }
  });

  test("links again at the new one by a verified address, under any subject", async () => {
    const s = await scratch();
    const { auth, next } = await replaced(s);
    try {
      const { response } = await ssoSignIn(auth, person(five), next);
      expect(setsSession(response)).toBe(true);
      expect(await links(s)).toEqual(["5"]);
      const again = await ssoSignIn(auth, person(five), next);
      expect(setsSession(again.response)).toBe(true);
    } finally {
      next.stop();
    }
  });

  test("whose stored token does not say which provider it was made at signs nobody in", async () => {
    const s = await scratch();
    const auth = await ssoAuth(s);
    await ssoSignIn(auth, person(five));
    await runSql(
      s.location,
      "UPDATE auth_account SET id_token = NULL WHERE provider_id = 'oidc'"
    );
    const { response } = await ssoSignIn(auth, stranger);
    expect(setsSession(response)).toBe(false);
  });
});

describe("the provider's settings", () => {
  test("store the client secret sealed with the install key and show it nowhere", async () => {
    const s = await scratch();
    expect(await saveSso(s.storage, s.boot.installKey, input())).toEqual({
      ok: true,
    });
    const [row] = await runSql(
      s.location,
      "SELECT value FROM settings WHERE key = 'sso_provider'"
    );
    const stored = JSON.parse(String(row?.value));
    expect(JSON.stringify(stored)).not.toContain(provider.clientSecret);
    expect(await decrypt(s.boot.installKey, stored.clientSecret)).toBe(
      provider.clientSecret
    );
    const view = await readSsoView(s.storage, testOrigin);
    expect(view).toMatchObject({
      callbackUrl: `${testOrigin}${ssoCallbackPath}`,
      clientId: provider.clientId,
      secretStored: true,
    });
    expect(JSON.stringify(view)).not.toContain(provider.clientSecret);
  });

  test("keep the stored secret when a save leaves it out, and need one the first time", async () => {
    const s = await scratch();
    const { clientSecret: _secret, ...withoutSecret } = input();
    expect(await saveSso(s.storage, s.boot.installKey, withoutSecret)).toEqual({
      ok: false,
      reason: "secret_not_stored",
    });
    await saveSso(s.storage, s.boot.installKey, input());
    expect(
      await saveSso(s.storage, s.boot.installKey, {
        ...withoutSecret,
        name: "Renamed",
      })
    ).toEqual({ ok: true });
    expect(
      (await readSso(s.storage, s.boot.installKey)).provider
    ).toMatchObject({
      clientSecret: provider.clientSecret,
      name: "Renamed",
    });
  });

  // The document at the address names where the secret is sent, so each is another place to send it.
  const elsewhere: readonly [string, object][] = [
    ["another host", { hostname: "id.example.net" }],
    ["another port", { port: "1" }],
    ["another scheme", { protocol: "https:" }],
    ["another document on the same host", { pathname: "/other" }],
    ["a redirect on the same host", { search: "?to=elsewhere" }],
  ];
  for (const [what, change] of elsewhere) {
    test(`a stored secret does not follow the discovery URL to ${what}: it is asked for again`, async () => {
      const s = await scratch();
      const { clientSecret: _secret, ...withoutSecret } = input();
      await saveSso(s.storage, s.boot.installKey, input());
      const url = Object.assign(new URL(provider.discoveryUrl), change);
      const moved = { ...withoutSecret, discoveryUrl: url.href };
      expect(await saveSso(s.storage, s.boot.installKey, moved)).toEqual({
        ok: false,
        reason: "secret_not_stored",
      });
      expect(
        (await readSso(s.storage, s.boot.installKey)).provider
      ).toMatchObject({ discoveryUrl: provider.discoveryUrl });
      expect(
        await saveSso(s.storage, s.boot.installKey, {
          ...moved,
          clientSecret: "typed again",
        })
      ).toEqual({ ok: true });
      expect(
        (await readSso(s.storage, s.boot.installKey)).provider
      ).toMatchObject({ clientSecret: "typed again", discoveryUrl: url.href });
    });
  }

  test("give an instance no provider while it is off, and the sign-in page no button", async () => {
    const s = await scratch();
    expect(
      (await readSso(s.storage, s.boot.installKey)).provider
    ).toBeUndefined();
    expect(await readSsoOffer(s.storage)).toBeUndefined();
    await saveSso(s.storage, s.boot.installKey, input({ enabled: false }));
    expect(
      (await readSso(s.storage, s.boot.installKey)).provider
    ).toBeUndefined();
    expect(await readSsoOffer(s.storage)).toBeUndefined();
    await saveSso(
      s.storage,
      s.boot.installKey,
      input({ enabled: true, requireSso: true })
    );
    expect(await readSsoOffer(s.storage)).toEqual({
      name: "Company login",
      requireSso: true,
    });
    expect(await readSsoOffer(undefined)).toBeUndefined();
  });

  test("refuse a role rule that would give the owner role, or a domain that is not one", async () => {
    const s = await scratch();
    expect(
      await saveSso(
        s.storage,
        s.boot.installKey,
        // As a hand-made request would post it, past the types.
        JSON.parse(
          JSON.stringify({
            ...input(),
            roleRules: [{ role: "owner", value: "x" }],
          })
        )
      )
    ).toEqual({ ok: false, reason: "invalid" });
    expect(
      await saveSso(s.storage, s.boot.installKey, {
        ...input(),
        domains: ["not a domain"],
      })
    ).toEqual({ ok: false, reason: "invalid" });
  });
});

describe("the discovery test", () => {
  test("names the issuer of a discovery document with signing keys", async () => {
    expect(await testDiscovery(provider.discoveryUrl, fetch)).toEqual({
      issuer: provider.issuer,
      ok: true,
    });
  });

  test("says when the address answers no discovery document, or nothing at all", async () => {
    expect(
      await testDiscovery(`${provider.issuer}/somewhere-else`, fetch)
    ).toEqual({ ok: false, reason: "not_discovery" });
    expect(await testDiscovery("http://127.0.0.1:1/x", fetch)).toEqual({
      ok: false,
      reason: "unreachable",
    });
    const noKeys: typeof fetch = Object.assign(
      () =>
        Promise.resolve(
          Response.json({
            authorization_endpoint: "https://idp.example/authorize",
            issuer: "https://idp.example",
            token_endpoint: "https://idp.example/token",
          })
        ),
      { preconnect: fetch.preconnect }
    );
    expect(await testDiscovery("https://idp.example/x", noKeys)).toEqual({
      ok: false,
      reason: "no_keys",
    });
  });
});

describe("signing in through the provider", () => {
  test("of an invited address makes the account with the invitation's role, ends the invitation and signs it in", async () => {
    const s = await scratch();
    const auth = await ssoAuth(s);
    await invite(s, "new@example.com", "editor");
    const { location, response } = await ssoSignIn(auth, person());
    expect(location).toBe(`${testOrigin}/admin`);
    expect(setsSession(response)).toBe(true);
    expect(
      await s.storage.operatorAccounts.findByEmail("new@example.com")
    ).toMatchObject({ name: "Nadia", role: "editor" });
    expect(await s.storage.invitations.list()).toEqual([]);
    const session = await readOperator(
      auth,
      new Headers({ cookie: cookiesOf(response) })
    );
    expect(session?.operator).toMatchObject({
      role: "editor",
      signedInWith: "oidc",
    });
  });

  test("of an address with no invitation is refused when only those invited may sign up, and makes nothing", async () => {
    const s = await scratch();
    const auth = await ssoAuth(s);
    const { location, response } = await ssoSignIn(auth, person());
    expect(new URL(location).pathname).toBe("/sign-in");
    expect(new URL(location).searchParams.get("error")).toBe("NOT_INVITED");
    expect(setsSession(response)).toBe(false);
    expect(await s.storage.operatorAccounts.list()).toHaveLength(1);
  });

  test("at an allowed domain makes the account with the role its claims map to, else the default role", async () => {
    const s = await scratch();
    const auth = await ssoAuth(
      s,
      ssoOf({
        defaultRole: "responder",
        domains: ["example.com"],
        signUp: "domains",
      })
    );
    await ssoSignIn(auth, person({ claims: { groups: ["sre"] } }));
    expect(
      (await s.storage.operatorAccounts.findByEmail("new@example.com"))?.role
    ).toBe("editor");
    await ssoSignIn(auth, person({ email: "plain@example.com", sub: "plain" }));
    expect(
      (await s.storage.operatorAccounts.findByEmail("plain@example.com"))?.role
    ).toBe("responder");
    const outside = await ssoSignIn(
      auth,
      person({ email: "x@elsewhere.test", sub: "x" })
    );
    expect(new URL(outside.location).searchParams.get("error")).toBe(
      "NOT_INVITED"
    );
  });

  test("of an address that has an account links it when the provider says the address is verified, and signs it in as that account", async () => {
    const s = await scratch();
    const auth = await ssoAuth(s);
    const before = await s.storage.operatorAccounts.findByEmail(testEmail);
    const { location, response } = await ssoSignIn(
      auth,
      person({ email: testEmail, sub: "the-operator" })
    );
    expect(location).toBe(`${testOrigin}/admin`);
    const session = await readOperator(
      auth,
      new Headers({ cookie: cookiesOf(response) })
    );
    expect(session?.operator).toMatchObject({ id: before?.id, role: "owner" });
    expect(await s.storage.operatorAccounts.list()).toHaveLength(1);
    // A sign-in through the provider makes the browser known, as any sign-in does.
    expect(
      response.headers
        .getSetCookie()
        .some((each) => each.startsWith("raaqeb.known="))
    ).toBe(true);
  });

  test("of an address that has an account is refused when the provider does not say the address is verified", async () => {
    const s = await scratch();
    const auth = await ssoAuth(s);
    const { location } = await ssoSignIn(
      auth,
      person({ email: testEmail, emailVerified: false, sub: "unverified" })
    );
    expect(new URL(location).searchParams.get("error")).toBe(
      "account_not_linked"
    );
  });

  test('a verified claim sent as text: "false" neither links nor signs up, "true" does both', async () => {
    const s = await scratch();
    const auth = await ssoAuth(
      s,
      ssoOf({ domains: ["example.com"], signUp: "domains" })
    );
    const arrives = async (
      email: string,
      emailVerified: "false" | "true",
      sub: string
    ) =>
      (await ssoSignIn(auth, person({ email, emailVerified, sub }))).response;
    expect(setsSession(await arrives(testEmail, "false", "a"))).toBe(false);
    expect(setsSession(await arrives("new@example.com", "false", "b"))).toBe(
      false
    );
    expect(setsSession(await arrives(testEmail, "true", "a"))).toBe(true);
    expect(setsSession(await arrives("new@example.com", "true", "b"))).toBe(
      true
    );
  });

  test("that lands in an account whose address nobody confirmed ends its password and its sessions, which whoever accepted the invitation may hold", async () => {
    const s = await scratch();
    const auth = await ssoAuth(s);
    // Whoever holds the link accepts it: here the sender, not the person at the address.
    const token = newInvitationToken();
    await s.storage.invitations.put({
      createdAt: Date.now(),
      email: "boss@example.com",
      expiresAt: Date.now() + 60_000,
      id: "i-boss",
      invitedBy:
        (await s.storage.operatorAccounts.findByEmail(testEmail))?.id ?? null,
      role: "editor",
      tokenHash: invitationTokenHash(token),
    });
    const planted = await call(auth, "/invitation/accept", {
      body: { name: "Boss", password: testPassword, token },
    });
    expect(setsSession(planted)).toBe(true);
    const made =
      await s.storage.operatorAccounts.findByEmail("boss@example.com");
    const { location, response } = await ssoSignIn(
      auth,
      person({ email: "boss@example.com", sub: "the-boss" })
    );
    expect(location).toBe(`${testOrigin}/admin`);
    const session = await readOperator(
      auth,
      new Headers({ cookie: cookiesOf(response) })
    );
    expect(session?.operator).toMatchObject({ id: made?.id, role: "editor" });
    const password = await call(auth, "/sign-in/email", {
      body: { email: "boss@example.com", password: testPassword },
    });
    expect(setsSession(password)).toBe(false);
    expect(
      await readOperator(auth, new Headers({ cookie: cookiesOf(planted) }))
    ).toBeUndefined();
    // An owner reads in the audit log why the password stopped working.
    const view = await readAuditLog(s.storage, { kind: "password" }, "UTC");
    expect(
      view?.entries.map(({ action, actorEmail, detail, targetId }) => ({
        action,
        actorEmail,
        detail,
        targetId,
      }))
    ).toEqual([
      {
        action: "password.delete",
        actorEmail: "boss@example.com",
        detail: { id: made?.id ?? "", method: "provider" },
        targetId: made?.id ?? "",
      },
    ]);
  });

  test("that is refused to a deactivated account still ends a password nobody confirmed, and says so in the audit log", async () => {
    const s = await scratch();
    const auth = await ssoAuth(s);
    await auth.api.signUpEmail({
      body: { email: "boss@example.com", name: "", password: testPassword },
    });
    const made =
      await s.storage.operatorAccounts.findByEmail("boss@example.com");
    await s.storage.operatorAccounts.deactivate(made?.id ?? "", Date.now());
    const { location } = await ssoSignIn(
      auth,
      person({ email: "boss@example.com", sub: "the-boss" })
    );
    expect(location).toContain("error=ACCOUNT_DEACTIVATED");
    const view = await readAuditLog(s.storage, { kind: "password" }, "UTC");
    expect(view?.entries.map((one) => one.action)).toEqual(["password.delete"]);
  });

  test("that links an owner, or an account whose address an emailed code confirmed, keeps its password", async () => {
    const s = await scratch();
    const auth = await ssoAuth(s);
    const token = newInvitationToken();
    await s.storage.invitations.put({
      createdAt: Date.now(),
      email: "huda@example.com",
      expiresAt: Date.now() + 60_000,
      id: "i-huda",
      invitedBy:
        (await s.storage.operatorAccounts.findByEmail(testEmail))?.id ?? null,
      role: "editor",
      tokenHash: invitationTokenHash(token),
    });
    await call(auth, "/invitation/accept", {
      body: { name: "Huda", password: testPassword, token },
    });
    await runSql(
      s.location,
      "UPDATE auth_user SET email_verified = 1 WHERE email = 'huda@example.com'"
    );
    await ssoSignIn(auth, person({ email: "huda@example.com", sub: "huda" }));
    await ssoSignIn(auth, person({ email: testEmail, sub: "the-operator" }));
    for (const email of ["huda@example.com", testEmail]) {
      // biome-ignore lint/performance/noAwaitInLoops: two accounts
      const again = await call(auth, "/sign-in/email", {
        body: { email, password: testPassword },
      });
      expect(setsSession(again)).toBe(true);
    }
  });

  test("of a deactivated account is refused as such", async () => {
    const s = await scratch();
    const auth = await ssoAuth(s);
    await runSql(s.location, "UPDATE auth_user SET deactivated_at = 1");
    const { location } = await ssoSignIn(
      auth,
      person({ email: testEmail, sub: "the-operator" })
    );
    expect(new URL(location).searchParams.get("error")).toBe(
      "ACCOUNT_DEACTIVATED"
    );
  });

  test("that is refused is an audit entry naming the address the provider gave and why", async () => {
    const s = await scratch();
    const auth = await ssoAuth(s);
    await ssoSignIn(auth, person({ email: "New@Example.com" }));
    await ssoSignIn(
      auth,
      person({ email: "late@example.com", emailVerified: false, sub: "late" })
    );
    await runSql(s.location, "UPDATE auth_user SET deactivated_at = 1");
    await ssoSignIn(auth, person({ email: testEmail, sub: "the-operator" }));
    const view = await readAuditLog(s.storage, { kind: "sign_in" }, "UTC");
    expect(
      view?.entries.map((one) => ({ action: one.action, detail: one.detail }))
    ).toEqual([
      {
        action: "sign_in.refuse",
        detail: {
          email: testEmail,
          method: "provider",
          reason: "ACCOUNT_DEACTIVATED",
        },
      },
      {
        action: "sign_in.refuse",
        detail: {
          email: "late@example.com",
          method: "provider",
          reason: "EMAIL_NOT_VERIFIED",
        },
      },
      {
        action: "sign_in.refuse",
        detail: {
          email: "new@example.com",
          method: "provider",
          reason: "NOT_INVITED",
        },
      },
    ]);
  });

  test("a POST to the callback leaves no entry and no line: the GET it is sent on to is the sign-in", async () => {
    const s = await scratch();
    const lines: string[] = [];
    const auth = await ssoAuth(s, ssoOf(), {
      log: (line) => {
        lines.push(line);
      },
    });
    await invite(s, "new@example.com", "editor");
    provider.signInAs(person());
    const started = await call(auth, "/sign-in/social", {
      body: { callbackURL: "/admin", provider: "oidc" },
    });
    const { url } = await started.json();
    const authorized = await fetch(url, { redirect: "manual" });
    const back = new URL(authorized.headers.get("location") ?? "");
    const headers = { [clientAddressHeader]: "203.0.113.44" };
    // Better Auth alone: the entry refuses a POST from another site's page (e2e/sso-callback.spec.ts).
    const posted = await auth.handler(
      new Request(`${testOrigin}${ssoCallbackPath}`, {
        body: back.searchParams,
        headers: { ...headers, origin: provider.issuer },
        method: "POST",
      })
    );
    const signedIn = await auth.handler(
      new Request(posted.headers.get("location") ?? "", {
        headers: { ...headers, cookie: cookiesOf(started) },
      })
    );
    expect(setsSession(signedIn)).toBe(true);
    expect(lines).toEqual(["sign-in through single sign-on from 203.0.113.44"]);
    const view = await readAuditLog(s.storage, { kind: "sign_in" }, "UTC");
    expect(view?.entries.map((one) => one.action)).toEqual(["sign_in.succeed"]);
  });

  test("of an identity an owner removes at that moment opens no session, though the account has another", async () => {
    const s = await scratch();
    const made = await ssoAuth(s);
    const who = person({ email: testEmail, sub: "the-stranger" });
    await ssoSignIn(made, who);
    await ssoSignIn(made, person({ email: testEmail, sub: "the-operator" }));
    const owner = await accountIdOf(s.storage);
    const before = await runSql(s.location, "SELECT id FROM auth_session");
    expect(before).toHaveLength(3);
    const authDatabase = beforeSession(s, () =>
      removeIdentity(
        s.storage,
        { id: owner, role: "owner" },
        { id: owner, subject: "the-stranger" },
        () => Promise.resolve("right")
      )
    );
    const auth = ssoInstance(
      { ...s, storage: { ...s.storage, authDatabase } },
      ssoOf()
    );
    const { location, response } = await ssoSignIn(auth, who);
    expect(new URL(location).searchParams.get("error")).toBe(
      "IDENTITY_REMOVED"
    );
    expect(setsSession(response)).toBe(false);
    expect(await runSql(s.location, "SELECT id FROM auth_session")).toEqual([]);
    expect(
      (await s.storage.operatorAccounts.identities()).map((one) => one.subject)
    ).toEqual(["the-operator"]);
  });

  test("never makes an owner, whatever the claims", async () => {
    const s = await scratch();
    const auth = await ssoAuth(
      s,
      ssoOf({
        domains: ["example.com"],
        roleRules: [{ role: "admin", value: "owners" }],
        signUp: "domains",
      })
    );
    await ssoSignIn(
      auth,
      person({ claims: { groups: ["owners"], role: "owner" } })
    );
    expect(
      (await s.storage.operatorAccounts.findByEmail("new@example.com"))?.role
    ).toBe("admin");
  });
});

describe("starting a sign-in through the provider", () => {
  const start = (auth: Auth, address: string) =>
    call(auth, "/sign-in/social", {
      address,
      body: { callbackURL: "/admin", provider: "oidc" },
    });

  test("is not held to the password sign-in's limit: a team behind one address starts eight in ten seconds", async () => {
    const auth = await ssoAuth(await scratch());
    const statuses: number[] = [];
    for (let started = 0; started < 8; started += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: the limiter counts requests in order
      statuses.push((await start(auth, "203.0.113.40")).status);
    }
    expect(statuses).toEqual(new Array(8).fill(200));
  });

  test("starting single sign-on: past a hundred in ten seconds from one address the next is a 429", async () => {
    const auth = await ssoAuth(await scratch());
    // Addresses no other test here posts from: Better Auth's memory store is the process's, not the instance's.
    for (let started = 0; started < 100; started += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: the limiter counts requests in order
      await start(auth, "203.0.113.51");
    }
    expect((await start(auth, "203.0.113.51")).status).toBe(429);
    expect((await start(auth, "203.0.113.52")).status).toBe(200);
  });
});

// The provider signed the token, but Raaqeb never asked for it: no state and no nonce tie it to this browser.
describe("an id token posted straight to the start of a sign-in", () => {
  const post = async (auth: Auth, who: OidcPerson, address?: string) =>
    call(auth, "/sign-in/social", {
      address,
      body: {
        idToken: { token: await provider.idTokenOf(who) },
        provider: "oidc",
      },
    });

  test("makes no account and leaves the invitation open, whose role the provider's own flow then gives", async () => {
    const s = await scratch();
    const auth = await ssoAuth(s);
    await invite(s, "new@example.com", "editor");
    await post(auth, person());
    expect(await s.storage.invitations.list()).toHaveLength(1);
    await ssoSignIn(auth, person());
    expect(
      (await s.storage.operatorAccounts.findByEmail("new@example.com"))?.role
    ).toBe("editor");
  });

  test("opens no session on an account the provider signs in, so none is recorded as a password's", async () => {
    const s = await scratch();
    const auth = await ssoAuth(s);
    await invite(s, "new@example.com", "editor");
    await ssoSignIn(auth, person());
    const answer = await post(auth, person());
    const id = await accountIdOf(s.storage, "new@example.com");
    expect(
      await runSql(
        s.location,
        `SELECT method FROM auth_session WHERE user_id = '${id}'`
      )
    ).toEqual([{ method: "oidc" }]);
    expect(answer.status).toBe(403);
    expect(setsSession(answer)).toBe(false);
  });

  test("a posted id token leaves a line in the log with the client's address", async () => {
    const lines: string[] = [];
    const auth = await ssoAuth(await scratch(), ssoOf(), {
      log: (line) => {
        lines.push(line);
      },
    });
    await post(
      auth,
      person({ email: testEmail, sub: "the-operator" }),
      "203.0.113.41"
    );
    expect(lines).toEqual([
      "sign-in through single sign-on refused from 203.0.113.41",
    ]);
  });

  test("a posted id token is a refused sign-in in the audit log", async () => {
    const s = await scratch();
    const auth = await ssoAuth(s);
    await post(
      auth,
      person({ email: testEmail, sub: "the-operator" }),
      "203.0.113.42"
    );
    const view = await readAuditLog(s.storage, { kind: "sign_in" }, "UTC");
    expect(view?.entries).toMatchObject([
      {
        action: "sign_in.refuse",
        address: "203.0.113.42",
        detail: { method: "provider", reason: "ID_TOKEN_REFUSED" },
      },
    ]);
  });
});

describe("a provider whose id tokens cannot be checked", () => {
  test("whose discovery names no signing keys starts no sign-in", async () => {
    const keyless = await startOidcProvider({ publishesKeys: false });
    try {
      const auth = await ssoAuth(
        await scratch(),
        ssoOf({ discoveryUrl: keyless.discoveryUrl })
      );
      const started = await call(auth, "/sign-in/social", {
        body: { callbackURL: "/admin", provider: "oidc" },
      });
      expect(started.status).toBe(404);
      expect(await started.json()).toMatchObject({
        code: "PROVIDER_NOT_FOUND",
      });
    } finally {
      keyless.stop();
    }
  });
});

describe("the password under single sign-on", () => {
  test("ends the sessions a non-owner opened with a password once an owner requires it, and keeps the owner's and the provider's", async () => {
    const s = await scratch();
    const auth = await ssoAuth(s);
    await auth.api.signUpEmail({
      body: { email: "editor@example.com", name: "", password: testPassword },
    });
    const editor = await call(auth, "/sign-in/email", {
      body: { email: "editor@example.com", password: testPassword },
    });
    const owner = await call(auth, "/sign-in/email", {
      body: { email: testEmail, password: testPassword },
    });
    await invite(s, "new@example.com", "editor");
    const { response: throughProvider } = await ssoSignIn(auth, person());
    const read = (signedIn: Response) =>
      readOperator(auth, new Headers({ cookie: cookiesOf(signedIn) }));
    const before = await call(auth, "/sign-in/email", {
      body: { email: "editor@example.com", password: testPassword },
    });
    // A session from before the method was recorded.
    await runSql(
      s.location,
      `UPDATE auth_session SET method = NULL WHERE token = '${decodeURIComponent(cookiesOf(before).split("=")[1] ?? "").split(".")[0]}'`
    );
    await saveSso(s.storage, s.boot.installKey, input());
    expect(await read(editor)).toBeDefined();
    expect(await read(before)).toBeDefined();
    expect(
      await saveSso(s.storage, s.boot.installKey, input({ requireSso: true }))
    ).toEqual({ ok: true });
    expect(await read(editor)).toBeUndefined();
    expect(await read(before)).toBeUndefined();
    expect(await read(owner)).toBeDefined();
    expect(await read(throughProvider)).toBeDefined();
  });
  describe("a provider put in place of another", () => {
    const elsewhere = () =>
      input({ discoveryUrl: `${provider.discoveryUrl}?next` });
    /** A session of the owner opened through the provider, one opened with the password, and which of them still reads. */
    async function both(s: Scratch) {
      const auth = await ssoAuth(s);
      await saveSso(s.storage, s.boot.installKey, input());
      const { response } = await ssoSignIn(
        auth,
        person({ email: testEmail, sub: "the-owner" })
      );
      const password = await call(auth, "/sign-in/email", {
        body: { email: testEmail, password: testPassword },
      });
      const read = async (from: Response) =>
        await readOperator(auth, new Headers({ cookie: cookiesOf(from) }));
      return {
        stillOpen: async () => [
          (await read(response)) !== undefined,
          (await read(password)) !== undefined,
        ],
        through: (await read(response))?.operator.sessionId,
      };
    }

    test("ends the sessions opened through the old one, and no password's", async () => {
      const s = await scratch();
      const { stillOpen } = await both(s);
      await saveSso(s.storage, s.boot.installKey, input({ name: "Renamed" }));
      expect(await stillOpen()).toEqual([true, true]);
      expect(await saveSso(s.storage, s.boot.installKey, elsewhere())).toEqual({
        ok: true,
      });
      expect(await stillOpen()).toEqual([false, true]);
    });

    test("keeps the session of the owner who saves it", async () => {
      const s = await scratch();
      const { stillOpen, through } = await both(s);
      await saveSso(s.storage, s.boot.installKey, elsewhere(), through);
      expect(await stillOpen()).toEqual([true, true]);
    });

    test("an old one whose sessions cannot be ended: the new one is not stored", async () => {
      const s = await scratch();
      await both(s);
      await runSql(s.location, "ALTER TABLE auth_session RENAME TO away");
      expect(await saveSso(s.storage, s.boot.installKey, elsewhere())).toEqual({
        ok: false,
        reason: "unavailable",
      });
      expect((await readSsoView(s.storage, undefined))?.discoveryUrl).toBe(
        provider.discoveryUrl
      );
    });

    test("an old one that no longer reads: its sessions end all the same", async () => {
      const s = await scratch();
      const { stillOpen } = await both(s);
      await runSql(
        s.location,
        "UPDATE settings SET value = '{' WHERE key = 'sso_provider'"
      );
      expect(await saveSso(s.storage, s.boot.installKey, input())).toEqual({
        ok: true,
      });
      expect(await stillOpen()).toEqual([false, true]);
    });

    test("lets no sign-in still in progress at the old one open a session", async () => {
      const s = await scratch();
      await ssoAuth(s);
      await saveSso(s.storage, s.boot.installKey, input());
      await runSql(s.location, "DELETE FROM auth_session");
      const auth = await authFor(
        {
          ...s.storage,
          authDatabase: beforeSession(s, () =>
            saveSso(s.storage, s.boot.installKey, elsewhere())
          ),
        },
        s.boot
      );
      const { location, response } = await ssoSignIn(
        auth,
        person({ email: testEmail, sub: "the-owner" })
      );
      expect(new URL(location).searchParams.get("error")).toBe(
        "PROVIDER_CHANGED"
      );
      expect(setsSession(response)).toBe(false);
      expect(await runSql(s.location, "SELECT id FROM auth_session")).toEqual(
        []
      );
    });
  });

  test("keeps the password sessions open when single sign-on is saved off with Require still switched on", async () => {
    const s = await scratch();
    const auth = await ssoAuth(s);
    await auth.api.signUpEmail({
      body: { email: "editor@example.com", name: "", password: testPassword },
    });
    const editor = await call(auth, "/sign-in/email", {
      body: { email: "editor@example.com", password: testPassword },
    });
    const read = () =>
      readOperator(auth, new Headers({ cookie: cookiesOf(editor) }));
    expect(await read()).toBeDefined();
    expect(
      await saveSso(
        s.storage,
        s.boot.installKey,
        input({ enabled: false, requireSso: true })
      )
    ).toEqual({ ok: true });
    expect(await ssoRequired(s.storage)).toBe(false);
    expect(await read()).toBeDefined();
  });

  test("ends the password session of an owner who hands ownership on while it is required, who is then an admin", async () => {
    const s = await scratch();
    const auth = await ssoAuth(s);
    await auth.api.signUpEmail({
      body: { email: "next@example.com", name: "", password: testPassword },
    });
    const owner = await call(auth, "/sign-in/email", {
      body: { email: testEmail, password: testPassword },
    });
    const read = () =>
      readOperator(auth, new Headers({ cookie: cookiesOf(owner) }));
    expect(
      await saveSso(s.storage, s.boot.installKey, input({ requireSso: true }))
    ).toEqual({ ok: true });
    expect(await read()).toBeDefined();
    expect(
      await transferOwnership(
        s.storage,
        {
          id:
            (await s.storage.operatorAccounts.findByEmail(testEmail))?.id ?? "",
          role: "owner",
        },
        {
          id:
            (await s.storage.operatorAccounts.findByEmail("next@example.com"))
              ?.id ?? "",
          password: testPassword,
        },
        () => Promise.resolve("right")
      )
    ).toEqual({ ok: true });
    expect(await read()).toBeUndefined();
  });

  test("counts as required at a hand-over of ownership when its stored setting no longer reads", async () => {
    const s = await scratch();
    const auth = await ssoAuth(s);
    await auth.api.signUpEmail({
      body: { email: "next@example.com", name: "", password: testPassword },
    });
    const owner = await call(auth, "/sign-in/email", {
      body: { email: testEmail, password: testPassword },
    });
    await saveSso(s.storage, s.boot.installKey, input());
    await runSql(
      s.location,
      "UPDATE settings SET value = '{\"enabled\":' WHERE key = 'sso_provider'"
    );
    expect(
      await transferOwnership(
        s.storage,
        {
          id:
            (await s.storage.operatorAccounts.findByEmail(testEmail))?.id ?? "",
          role: "owner",
        },
        {
          id:
            (await s.storage.operatorAccounts.findByEmail("next@example.com"))
              ?.id ?? "",
          password: testPassword,
        },
        () => Promise.resolve("right")
      )
    ).toEqual({ ok: true });
    expect(
      await readOperator(auth, new Headers({ cookie: cookiesOf(owner) }))
    ).toBeUndefined();
  });

  test("is refused to an operator who is not an owner once single sign-on is required, after the password was checked", async () => {
    const s = await scratch();
    const before = await ssoAuth(s);
    await before.api.signUpEmail({
      body: { email: "editor@example.com", name: "", password: testPassword },
    });
    const auth = ssoInstance(s, ssoOf({ requireSso: true }));
    const refused = await call(auth, "/sign-in/email", {
      body: { email: "editor@example.com", password: testPassword },
    });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "SSO_REQUIRED" });
    const wrong = await call(auth, "/sign-in/email", {
      body: { email: "editor@example.com", password: "a wrong password" },
    });
    expect(wrong.status).toBe(401);
  });

  const overtaking: readonly [
    string,
    string,
    (s: Scratch) => Promise<unknown>,
  ][] = [
    [
      "an owner requires single sign-on",
      "editor@example.com",
      (s) => saveSso(s.storage, s.boot.installKey, input({ requireSso: true })),
    ],
    [
      "an owner under required single sign-on hands ownership on",
      testEmail,
      async (s) => {
        await saveSso(
          s.storage,
          s.boot.installKey,
          input({ requireSso: true })
        );
        await transferOwnership(
          s.storage,
          { id: await accountIdOf(s.storage), role: "owner" },
          {
            id: await accountIdOf(s.storage, "editor@example.com"),
            password: testPassword,
          },
          () => Promise.resolve("right")
        );
      },
    ],
  ];
  for (const [when, email, change] of overtaking) {
    test(`a password sign-in in progress when ${when} opens no session`, async () => {
      const s = await scratch();
      const made = await authFor(s.storage, s.boot);
      for (const one of [testEmail, "editor@example.com"]) {
        // biome-ignore lint/performance/noAwaitInLoops: the first account is the owner
        await made.api.signUpEmail({
          body: { email: one, name: operatorName, password: testPassword },
        });
      }
      const auth = await authFor(
        { ...s.storage, authDatabase: beforeSession(s, () => change(s)) },
        s.boot
      );
      const answer = await call(auth, "/sign-in/email", {
        body: { email, password: testPassword },
      });
      const id = await accountIdOf(s.storage, email);
      expect(
        await runSql(
          s.location,
          `SELECT method FROM auth_session WHERE user_id = '${id}'`
        )
      ).toEqual([]);
      expect(answer.status).toBe(403);
      expect(await answer.json()).toMatchObject({ code: "SSO_REQUIRED" });
      expect(setsSession(answer)).toBe(false);
    });
  }

  test("still signs an owner in, the way back in when the provider is down", async () => {
    const s = await scratch();
    const auth = await ssoAuth(s, ssoOf({ requireSso: true }));
    const signedIn = await call(auth, "/sign-in/email", {
      body: { email: testEmail, password: testPassword },
    });
    expect(signedIn.status).toBe(200);
  });

  test("does not accept an invitation for a role that is not an owner's: it is accepted through the provider", async () => {
    const s = await scratch();
    const auth = await ssoAuth(s, ssoOf({ requireSso: true }));
    const token = newInvitationToken();
    await s.storage.invitations.put({
      createdAt: Date.now(),
      email: "new@example.com",
      expiresAt: Date.now() + 60_000,
      id: "i1",
      invitedBy:
        (await s.storage.operatorAccounts.findByEmail(testEmail))?.id ?? null,
      role: "editor",
      tokenHash: invitationTokenHash(token),
    });
    const refused = await call(auth, "/invitation/accept", {
      body: { name: "Nadia", password: testPassword, token },
    });
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "SSO_REQUIRED" });
    expect(await s.storage.invitations.list()).toHaveLength(1);
  });
});

describe("a password sign-in waiting for its second step when an owner requires single sign-on", () => {
  type Way = "app" | "backup" | "email";
  const paths = {
    app: "/two-factor/verify-totp",
    backup: "/two-factor/verify-backup-code",
    email: "/two-factor/verify-otp",
  } as const satisfies Record<Way, string>;

  /** The account, its app set up, stopped at the second step before the owner required single sign-on; `finish` enters the right code after it. */
  async function waiting(email: string) {
    const s = await scratch();
    const { mail, sent } = capturingMail();
    const before = await ssoAuth(s, ssoOf(), { mail });
    if (email !== testEmail) {
      await before.api.signUpEmail({
        body: { email, name: "", password: testPassword },
      });
    }
    const password = () =>
      call(before, "/sign-in/email", {
        body: { email, password: testPassword },
      });
    const headers = new Headers({ cookie: cookiesOf(await password()) });
    const setUp = await setUpApp(before, headers, { password: testPassword });
    if (!setUp.ok) {
      throw new Error(setUp.reason);
    }
    const app = () => appCode(setUp.uri);
    expect((await confirmApp(before, headers, { code: app() })).ok).toBe(true);
    const typed = await password();
    expect(await typed.json()).toMatchObject({ twoFactorRedirect: true });
    const cookie = cookiesOf(typed);
    await saveSso(s.storage, s.boot.installKey, input({ requireSso: true }));
    const after = ssoInstance(s, ssoOf({ requireSso: true }), { mail });
    const codeOf = async (way: Way): Promise<string> => {
      if (way === "app") {
        return app();
      }
      if (way === "backup") {
        return setUp.backupCodes[0] ?? "";
      }
      await call(after, "/two-factor/send-otp", { body: {}, cookie });
      return sent.findLast((one) => one.kind === "code")?.value ?? "";
    };
    return {
      finish: async (way: Way) =>
        call(after, paths[way], { body: { code: await codeOf(way) }, cookie }),
      id: await accountIdOf(s.storage, email),
      s,
    };
  }

  const sessionsOf = (s: Scratch, id: string) =>
    runSql(
      s.location,
      `SELECT method FROM auth_session WHERE user_id = '${id}'`
    );

  for (const way of ["email", "app", "backup"] as const) {
    test(`a waiting sign-in is refused with the right ${way} code, and opens no session`, async () => {
      const { finish, id, s } = await waiting("editor@example.com");
      const answer = await finish(way);
      expect(await sessionsOf(s, id)).toStrictEqual([]);
      expect(answer.status).toBe(403);
      expect(await answer.json()).toMatchObject({ code: "SSO_REQUIRED" });
      expect(setsSession(answer)).toBe(false);
    });
  }

  test("a waiting owner made an admin before the code is entered is refused", async () => {
    const { finish, id, s } = await waiting(testEmail);
    await s.storage.operatorAccounts.setRole(id, "admin");
    expect((await finish("app")).status).toBe(403);
  });

  test("a waiting non-owner made an owner before the code is entered signs in", async () => {
    const { finish, id, s } = await waiting("editor@example.com");
    await s.storage.operatorAccounts.setRole(id, "owner");
    expect(setsSession(await finish("app"))).toBe(true);
    expect(await sessionsOf(s, id)).toEqual([{ method: "password" }]);
  });
});

describe("a session made in place of one the provider opened", () => {
  const renewals: readonly [
    string,
    (auth: Auth, headers: Headers) => Promise<{ readonly headers: Headers }>,
  ][] = [
    [
      "a password change",
      (auth, headers) =>
        auth.api.changePassword({
          body: {
            currentPassword: testPassword,
            newPassword: "another good password",
          },
          headers,
          returnHeaders: true,
        }),
    ],
    [
      "turning the second step on",
      (auth, headers) =>
        auth.api.enableTwoFactor({
          body: { method: "otp", password: testPassword },
          headers,
          returnHeaders: true,
        }),
    ],
  ];
  for (const [what, renew] of renewals) {
    test(`by ${what} is still the provider's, so required single sign-on keeps it`, async () => {
      const s = await scratch();
      const email = "editor@example.com";
      const before = await ssoAuth(s);
      await before.api.signUpEmail({
        body: { email, name: "", password: testPassword },
      });
      // Confirmed, so the provider's sign-in leaves the account its password.
      await runSql(s.location, "UPDATE auth_user SET email_verified = 1");
      const auth = ssoInstance(s, ssoOf({ requireSso: true }));
      const { response } = await ssoSignIn(auth, person({ email }));
      const renewed = await renew(
        auth,
        new Headers({ cookie: cookiesOf(response) })
      );
      const cookie = renewed.headers
        .getSetCookie()
        .map((set) => set.split(";")[0] ?? "")
        .join("; ");
      expect(
        (await readOperator(auth, new Headers({ cookie })))?.operator
      ).toMatchObject({ email, signedInWith: "oidc" });
    });
  }
});

describe("a password session a non-owner still holds once single sign-on is required", () => {
  const email = "editor@example.com";
  const changes: readonly [
    string,
    (
      auth: Auth,
      headers: Headers,
      code: () => string,
      storage: Storage
    ) => Promise<unknown>,
  ][] = [
    [
      "a password change",
      (auth, headers) =>
        changeOperatorPassword(auth, headers, {
          currentPassword: testPassword,
          newPassword: "another good password",
        }),
    ],
    [
      "an email change",
      (auth, headers) =>
        changeOperatorEmail(
          auth,
          headers,
          { currentPassword: testPassword, email: "new@example.com" },
          () => Promise.resolve()
        ),
    ],
    [
      "switching emailed codes",
      (auth, headers, _code, storage) =>
        switchSecondStep(auth, headers, storage, "", {
          on: false,
          password: testPassword,
        }),
    ],
    [
      "the first code of a new authenticator app",
      (auth, headers, code) => confirmApp(auth, headers, { code: code() }),
    ],
  ];
  for (const [what, change] of changes) {
    test(`a non-owner is refused ${what} by name, before anything changes`, async () => {
      const s = await scratch();
      const before = await ssoAuth(s);
      const signedUp = await before.api.signUpEmail({
        body: { email, name: "", password: testPassword },
        returnHeaders: true,
      });
      const headers = new Headers({
        cookie: cookiesOf(new Response(null, { headers: signedUp.headers })),
      });
      const setUp = await setUpApp(before, headers, { password: testPassword });
      if (!setUp.ok) {
        throw new Error(setUp.reason);
      }
      const kept = () =>
        runSql(
          s.location,
          `SELECT u.email, u.two_factor_enabled, s.id AS session, a.password, t.verified FROM auth_user u JOIN auth_session s ON s.user_id = u.id JOIN auth_account a ON a.user_id = u.id JOIN auth_two_factor t ON t.user_id = u.id WHERE u.role <> 'owner'`
        );
      const was = await kept();
      expect(was).toHaveLength(1);
      const auth = ssoInstance(s, ssoOf({ requireSso: true }));
      const answer = await change(
        auth,
        headers,
        () => appCode(setUp.uri),
        s.storage
      );
      expect(await kept()).toEqual(was);
      expect(answer).toEqual({ ok: false, reason: "sso_required" });
    });
  }
});

// A Better Auth upgrade that adds an endpoint, or has an old one sign in, reaches Raaqeb as this one does.
describe("a way in the hooks do not know", () => {
  type Way = (
    adapter: Awaited<Auth["$context"]>["internalAdapter"],
    owner: string
  ) => Promise<unknown>;
  const ways: readonly [string, string, Way][] = [
    [
      "make an account",
      "new@example.com",
      (adapter) =>
        adapter.createUser(
          { email: "new@example.com", emailVerified: true, name: "New" },
          { method: "email-password" }
        ),
    ],
    [
      "link the provider to an account",
      testEmail,
      (adapter, owner) =>
        adapter.linkAccount({
          accountId: "someone",
          providerId: "oidc",
          userId: owner,
        }),
    ],
    [
      "open a session",
      testEmail,
      (adapter, owner) => adapter.createSession(owner),
    ],
  ];
  for (const [what, email, way] of ways) {
    test(`may not ${what}: it is refused, logged and audited`, async () => {
      const s = await scratch();
      const lines: string[] = [];
      const auth = await ssoAuth(s, ssoOf(), {
        log: (line) => {
          lines.push(line);
        },
      });
      const owner = await accountIdOf(s.storage);
      const kept = async () => ({
        accounts: await runSql(s.location, "SELECT id FROM auth_account"),
        sessions: await runSql(s.location, "SELECT id FROM auth_session"),
        users: await runSql(s.location, "SELECT id FROM auth_user"),
      });
      const was = await kept();
      expect(was.sessions).toHaveLength(1);
      const upgraded = betterAuth({
        ...auth.options,
        plugins: [
          ...auth.options.plugins,
          {
            endpoints: {
              newWayIn: createAuthEndpoint(
                "/new-way-in",
                { method: "POST" },
                async (ctx) => {
                  await way(ctx.context.internalAdapter, owner);
                  return ctx.json({ ok: true });
                }
              ),
            },
            id: "a-new-way-in",
          },
        ],
      });
      const answer = await upgraded.handler(
        new Request(`${testOrigin}/api/auth/new-way-in`, {
          headers: { [clientAddressHeader]: "203.0.113.43" },
          method: "POST",
        })
      );
      expect(await kept()).toEqual(was);
      expect(answer.status).toBe(403);
      expect(lines).toEqual([
        "sign-in refused at /new-way-in, which Raaqeb does not know, from 203.0.113.43",
      ]);
      const view = await readAuditLog(s.storage, { kind: "sign_in" }, "UTC");
      expect(view?.entries).toMatchObject([
        {
          action: "sign_in.refuse",
          address: "203.0.113.43",
          detail: { email, method: "unknown", reason: "UNKNOWN_SIGN_IN_PATH" },
        },
      ]);
    });
  }
});

describe("required single sign-on whose provider the install cannot use", () => {
  /** A browser's request to the install's /api/auth, through the entry every request takes. */
  function through(s: Scratch, boot: AuthBoot, path: string, body: unknown) {
    return handleAuth(
      s.storage,
      boot,
      new Request(`${testOrigin}/api/auth${path}`, {
        body: JSON.stringify(body),
        headers: {
          "content-type": "application/json",
          origin: testOrigin,
          [clientAddressHeader]: nextAddress(),
        },
        method: "POST",
      })
    );
  }

  /** The owner and an editor with passwords, and an open invitation for a viewer; single sign-on required with the provider as given. */
  async function requiredInstall(over: Partial<SsoInput>): Promise<{
    readonly s: Scratch;
    readonly token: string;
  }> {
    const s = await scratch();
    const auth = await authFor(s.storage, s.boot);
    for (const email of [testEmail, "editor@example.com"]) {
      // biome-ignore lint/performance/noAwaitInLoops: the first account is the owner
      await auth.api.signUpEmail({
        body: { email, name: operatorName, password: testPassword },
      });
    }
    const token = newInvitationToken();
    await s.storage.invitations.put({
      createdAt: Date.now(),
      email: "new@example.com",
      expiresAt: Date.now() + 60_000,
      id: "i1",
      invitedBy: await accountIdOf(s.storage),
      role: "viewer",
      tokenHash: invitationTokenHash(token),
    });
    await saveSso(
      s.storage,
      s.boot.installKey,
      input({ requireSso: true, ...over })
    );
    return { s, token };
  }

  const cases: readonly [
    string,
    Partial<SsoInput>,
    (s: Scratch) => Promise<AuthBoot>,
  ][] = [
    [
      "whose discovery document does not answer",
      { discoveryUrl: "http://127.0.0.1:1/.well-known/openid-configuration" },
      (s) => Promise.resolve(s.boot),
    ],
    [
      "whose client secret will not open with the install key",
      {},
      async (s) => ({ ...s.boot, installKey: await scratchInstallKey() }),
    ],
    [
      "whose stored setting no longer reads",
      {},
      async (s) => {
        await runSql(
          s.location,
          `UPDATE settings SET value = '{"enabled":true}' WHERE key = 'sso_provider'`
        );
        return s.boot;
      },
    ],
  ];
  test("is lifted once single sign-on is turned off, though the setting still says required", async () => {
    const { s } = await requiredInstall({ enabled: false });
    const editor = await through(s, s.boot, "/sign-in/email", {
      email: "editor@example.com",
      password: testPassword,
    });
    expect(editor.status).toBe(200);
  });

  for (const [why, over, spoil] of cases) {
    test(`${why} still refuses the password to every account but an owner's`, async () => {
      const { s, token } = await requiredInstall(over);
      const at = await spoil(s);
      const editor = await through(s, at, "/sign-in/email", {
        email: "editor@example.com",
        password: testPassword,
      });
      expect(editor.status).toBe(403);
      expect(await editor.json()).toMatchObject({ code: "SSO_REQUIRED" });
      expect(setsSession(editor)).toBe(false);
      const accepted = await through(s, at, "/invitation/accept", {
        name: "Nadia",
        password: testPassword,
        token,
      });
      expect(accepted.status).toBe(403);
      expect(await accepted.json()).toMatchObject({ code: "SSO_REQUIRED" });
      expect(await s.storage.invitations.list()).toHaveLength(1);
      const owner = await through(s, at, "/sign-in/email", {
        email: testEmail,
        password: testPassword,
      });
      expect(owner.status).toBe(200);
    });
  }
});

describe("the provider's callback route", () => {
  test("answers only while single sign-on is on; without it, not found as before", async () => {
    const s = await scratch();
    const callback = new Request(`${testOrigin}${ssoCallbackPath}?code=x`);
    expect((await handleAuth(s.storage, s.boot, callback)).status).toBe(404);
    await saveSso(s.storage, s.boot.installKey, input());
    const answered = await handleAuth(
      s.storage,
      s.boot,
      new Request(`${testOrigin}${ssoCallbackPath}?code=x`)
    );
    expect(answered.status).not.toBe(404);
  });
});

import { describe, expect, test } from "bun:test";
import type { SsoView } from "@/shared/schemas/sso.ts";
import {
  holdsAdvanced,
  type SsoDraft,
  ssoDraftOf,
  ssoInputOf,
} from "./sso-draft.ts";

const stored: SsoView = {
  callbackUrl: undefined,
  clientId: "raaqeb",
  defaultRole: "viewer",
  discoveryUrl: "https://id.example.com/.well-known/openid-configuration",
  domains: [],
  enabled: false,
  name: "Company",
  requireSso: false,
  roleClaim: "groups",
  roleRules: [],
  secretStored: true,
  signUp: "invitation",
};

const { callbackUrl: _callback, secretStored: _stored, ...provider } = stored;

const post = (part: Partial<SsoDraft>) =>
  ssoInputOf({ ...ssoDraftOf(stored), ...part });

describe("the single sign-on form's draft", () => {
  test("posts a stored provider as it was read, its secret left out to keep the stored one", () => {
    expect(post({})).toEqual({
      input: { ...provider, clientSecret: undefined },
      ok: true,
    });
  });

  test("posts the domains apart by commas or spaces and the rules one a line, blanks dropped", () => {
    const parsed = post({
      clientSecret: "secret",
      domains: "example.com,  Ops.example.org,",
      roleRules: "sre = editor\n\nteam=a = admin\nx=viewer",
      signUp: "domains",
    });
    expect(parsed).toEqual({
      input: {
        ...provider,
        clientSecret: "secret",
        domains: ["example.com", "ops.example.org"],
        roleRules: [
          { role: "editor", value: "sre" },
          { role: "admin", value: "team=a" },
          { role: "viewer", value: "x" },
        ],
        signUp: "domains",
      },
      ok: true,
    });
  });

  test("a refusal names each field that does not fit, and no other", () => {
    expect(
      post({ clientId: " ", discoveryUrl: "id.example.com", domains: "nope" })
    ).toEqual({
      errors: { clientId: true, discoveryUrl: true, domains: true },
      ok: false,
    });
    expect(post({ roleRules: "sre = owner" })).toEqual({
      errors: { roleRules: true },
      ok: false,
    });
  });
});

describe("the options under Advanced", () => {
  test("hold nothing on a new provider, and on one stored at their defaults", () => {
    expect(holdsAdvanced(undefined)).toBe(false);
    expect(holdsAdvanced(stored)).toBe(false);
  });

  test.each<Partial<SsoView>>([
    { signUp: "domains" },
    { domains: ["example.com"] },
    { defaultRole: "editor" },
    { roleClaim: "roles" },
    { roleRules: [{ role: "editor", value: "sre" }] },
    { requireSso: true },
  ])("hold a stored %j", (part) => {
    expect(holdsAdvanced({ ...stored, ...part })).toBe(true);
  });
});

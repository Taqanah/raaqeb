import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createMessages } from "@/shared/i18n/messages.ts";
import { MessagesProvider } from "@/shared/i18n/react.tsx";
import type { SsoView } from "@/shared/schemas/sso.ts";
import { messages as en } from "../../../locales/en/messages.ts";
import { SsoForm } from "./sso-form.tsx";

const i18n = createMessages("en", en);
const openSection = /<details[^>]* open=""/;
const never = () => Promise.reject(new Error("not called"));
const nothing = () => undefined;

const provider: SsoView = {
  callbackUrl: "https://status.example.com/api/auth/callback/oidc",
  clientId: "raaqeb",
  defaultRole: "viewer",
  discoveryUrl: "https://id.example.com/.well-known/openid-configuration",
  domains: [],
  enabled: true,
  name: "Company",
  requireSso: false,
  roleClaim: "groups",
  roleRules: [],
  secretStored: true,
  signUp: "invitation",
};

function render(view: SsoView | undefined): string {
  return renderToStaticMarkup(
    <MessagesProvider i18n={i18n}>
      <SsoForm
        callbackUrl={provider.callbackUrl}
        onSaved={nothing}
        save={never}
        testDiscovery={never}
        view={view}
      />
    </MessagesProvider>
  );
}

describe("the single sign-on form", () => {
  test("a form that is off with no provider stored is its switch alone", () => {
    const html = render(undefined);
    expect(html).toContain('id="enabled"');
    expect(html).toContain('data-slot="save-sso"');
    expect(html).not.toContain('name="discoveryUrl"');
    expect(html).not.toContain("<details");
  });

  test("a stored provider shows while it is off, Advanced closed at its defaults", () => {
    const html = render({ ...provider, enabled: false });
    expect(html).toContain(`value="${provider.discoveryUrl}"`);
    expect(html).toContain("<details");
    expect(html).not.toMatch(openSection);
  });

  test("a provider stored with an option under Advanced opens it", () => {
    expect(render({ ...provider, requireSso: true })).toMatch(openSection);
  });
});

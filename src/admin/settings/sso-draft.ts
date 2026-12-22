/**
 * The single sign-on form's draft: the provider as the owner types it, turned into what the page
 * posts by the shared schema. Pure: the form holds one draft in state and calls these.
 */

import { sameDraft } from "@/admin/shell/save-flow.ts";
import { keepsClientSecret } from "@/shared/domain/sso.ts";
import {
  type SsoInput,
  type SsoRole,
  type SsoRoleRule,
  type SsoSignUp,
  type SsoView,
  ssoInputSchema,
  ssoRoleSchema,
} from "@/shared/schemas/sso.ts";

const lineBreak = /\r?\n/;
const listSeparator = /[\s,]+/;

/** The rules as typed, one `value = role` a line; nothing when a line is not one. */
function rulesOf(text: string): SsoRoleRule[] | undefined {
  const rules: SsoRoleRule[] = [];
  for (const line of text.split(lineBreak)) {
    if (line.trim() === "") {
      continue;
    }
    const at = line.lastIndexOf("=");
    const role = ssoRoleSchema.safeParse(line.slice(at + 1).trim());
    const value = line.slice(0, at).trim();
    if (at < 1 || !role.success || value === "") {
      return;
    }
    rules.push({ role: role.data, value });
  }
  return rules;
}

function rulesText(rules: readonly SsoRoleRule[]): string {
  return rules.map((rule) => `${rule.value} = ${rule.role}`).join("\n");
}

/** The options under Advanced as the form holds them. */
interface AdvancedDraft {
  readonly defaultRole: SsoRole;
  readonly domains: string;
  readonly requireSso: boolean;
  readonly roleClaim: string;
  readonly roleRules: string;
  readonly signUp: SsoSignUp;
}

/** What a new provider starts from. */
const advancedDefaults: AdvancedDraft = {
  defaultRole: "viewer",
  domains: "",
  requireSso: false,
  roleClaim: "groups",
  roleRules: "",
  signUp: "invitation",
};

/** The provider as the form holds it. */
export interface SsoDraft extends AdvancedDraft {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly discoveryUrl: string;
  readonly enabled: boolean;
  readonly name: string;
}

function advancedOf(view: SsoView): AdvancedDraft {
  return {
    defaultRole: view.defaultRole,
    domains: view.domains.join(", "),
    requireSso: view.requireSso,
    roleClaim: view.roleClaim,
    roleRules: rulesText(view.roleRules),
    signUp: view.signUp,
  };
}

/** The stored provider's draft, or a new one's; the stored secret never reaches the page. */
export function ssoDraftOf(view: SsoView | undefined): SsoDraft {
  return {
    ...(view ? advancedOf(view) : advancedDefaults),
    clientId: view?.clientId ?? "",
    clientSecret: "",
    discoveryUrl: view?.discoveryUrl ?? "",
    enabled: view?.enabled ?? false,
    name: view?.name ?? "",
  };
}

/** Whether the stored provider holds an option under Advanced other than a new one's. */
export function holdsAdvanced(view: SsoView | undefined): boolean {
  return view !== undefined && !sameDraft(advancedOf(view), advancedDefaults);
}

type SsoField = keyof SsoInput;
const ssoFields = ssoInputSchema.keyof().options;
/** The fields that do not fit. */
export type SsoErrors = Readonly<Partial<Record<SsoField, true>>>;

/** What the form posts, or the fields that do not fit. */
export function ssoInputOf(
  draft: SsoDraft,
  /** The discovery URL the stored secret was typed for; none before the first save. */
  storedUrl: string | undefined
):
  | { readonly ok: true; readonly input: SsoInput }
  | { readonly ok: false; readonly errors: SsoErrors } {
  const roleRules = rulesOf(draft.roleRules);
  const parsed = ssoInputSchema.safeParse({
    ...draft,
    clientSecret: draft.clientSecret === "" ? undefined : draft.clientSecret,
    discoveryUrl: draft.discoveryUrl.trim(),
    domains: draft.domains
      .split(listSeparator)
      .filter((domain) => domain !== ""),
    roleRules: roleRules ?? [],
  });
  const { discoveryUrl } = ssoInputSchema.shape;
  const url = discoveryUrl.safeParse(draft.discoveryUrl.trim());
  const missing =
    draft.clientSecret === "" &&
    url.success &&
    !keepsClientSecret(storedUrl, url.data);
  if (parsed.success && roleRules && !missing) {
    return { input: parsed.data, ok: true };
  }
  const errors: Partial<Record<SsoField, true>> = {};
  for (const issue of parsed.error?.issues ?? []) {
    const [name] = issue.path;
    const field = ssoFields.find((each) => each === name);
    if (field) {
      errors[field] = true;
    }
  }
  if (!roleRules) {
    errors.roleRules = true;
  }
  if (missing) {
    errors.clientSecret = true;
  }
  return { errors, ok: false };
}

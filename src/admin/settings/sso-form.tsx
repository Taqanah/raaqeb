/**
 * The single sign-on page (CONTEXT.md "Single sign-on"), an owner's. While it is off with no
 * provider stored, only its switch shows.
 */

import {
  type ChangeEvent,
  type ReactNode,
  type SubmitEvent,
  useCallback,
  useRef,
  useState,
} from "react";
import { Advanced, AdvancedGroup } from "@/admin/shell/advanced.tsx";
import { formWidth } from "@/admin/shell/page.tsx";
import { useRefusedFields } from "@/admin/shell/refused-fields.ts";
import { roleWords } from "@/admin/shell/role-words.ts";
import { RefusalWords, SaveFooter } from "@/admin/shell/save-footer.tsx";
import { keepsClientSecret } from "@/shared/domain/sso.ts";
import type { MessageId } from "@/shared/i18n/messages.ts";
import { useMessages } from "@/shared/i18n/react.tsx";
import {
  type DiscoveryResult,
  type SsoInput,
  type SsoRefusal,
  type SsoSignUp,
  type SsoView,
  ssoRoleSchema,
  ssoRoles,
  ssoSignUps,
} from "@/shared/schemas/sso.ts";
import { Button } from "@/shared/ui/button.tsx";
import { Card, CardContent } from "@/shared/ui/card.tsx";
import { cn } from "@/shared/ui/cn.ts";
import { CopyButton } from "@/shared/ui/copy-button.tsx";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/shared/ui/field.tsx";
import { type Stopped, stopOr } from "@/shared/ui/held-page.ts";
import { Input } from "@/shared/ui/input.tsx";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/shared/ui/native-select.tsx";
import { Segmented, SegmentedItem } from "@/shared/ui/segmented.tsx";
import { Switch } from "@/shared/ui/switch.tsx";
import { Textarea } from "@/shared/ui/textarea.tsx";
import { Token } from "@/shared/ui/token.tsx";
import {
  holdsAdvanced,
  type SsoDraft,
  type SsoErrors,
  ssoDraftOf,
  ssoInputOf,
} from "./sso-draft.ts";
import {
  type Rejection,
  type SaveCall,
  saveWords,
  useDraftSave,
} from "./use-save.ts";

const messages: Readonly<Record<SsoRefusal | Rejection, MessageId>> = {
  ...saveWords,
  secret_not_stored: "setting_sso_secret_required",
};

const discoveryWords: Readonly<
  Record<Extract<DiscoveryResult, { ok: false }>["reason"], MessageId>
> = {
  no_keys: "setting_sso_discovery_no_keys",
  not_discovery: "setting_sso_discovery_not_discovery",
  unreachable: "setting_sso_discovery_unreachable",
};

const signUpWords: Readonly<Record<SsoSignUp, MessageId>> = {
  domains: "setting_sso_sign_up_domains",
  invitation: "setting_sso_sign_up_invitation",
};

/** What the discovery test found: the issuer, or why it is not a provider Raaqeb can use. */
function DiscoveryLine({
  tested,
}: {
  readonly tested: DiscoveryResult | Stopped | "pending" | undefined;
}): ReactNode {
  const { t } = useMessages();
  if (tested === undefined || tested === "pending") {
    return null;
  }
  return "ok" in tested && tested.ok ? (
    <FieldDescription data-slot="sso-tested" data-state="ok">
      {t("setting_sso_discovery_ok", { issuer: tested.issuer })}
    </FieldDescription>
  ) : (
    <FieldError data-slot="sso-tested">
      <RefusalWords
        id={"ok" in tested ? discoveryWords[tested.reason] : tested}
      />
    </FieldError>
  );
}

/** Said before the save that changes the discovery URL, true of another provider and of a new URL for the same one. */
function LinksEnd({
  stored,
  typed,
}: {
  readonly stored: string | undefined;
  readonly typed: string;
}): ReactNode {
  const { t } = useMessages();
  return stored === undefined || stored === typed ? null : (
    <>
      <FieldDescription data-slot="sso-links-end">
        {t("setting_sso_links_end")}
      </FieldDescription>
      <FieldDescription data-slot="sso-sessions-end">
        {t("setting_sso_sessions_end")}
      </FieldDescription>
    </>
  );
}

export interface SsoFormProps {
  /** The callback address to register, read from the public address. */
  readonly callbackUrl: string | undefined;
  /** After a save, so the page reads the stored provider again. */
  readonly onSaved: () => void;
  readonly save: SaveCall<SsoInput, SsoRefusal>;
  readonly testDiscovery: (url: string) => Promise<DiscoveryResult>;
  /** The stored provider; nothing before the first save. */
  readonly view: SsoView | undefined;
}

export function SsoForm({
  callbackUrl,
  onSaved,
  save,
  testDiscovery,
  view,
}: SsoFormProps): ReactNode {
  const { t } = useMessages();
  const [draft, setDraft] = useState(() => ssoDraftOf(view));
  const onTyped = useCallback(
    (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      const { name, value } = event.currentTarget;
      setDraft((current) => ({ ...current, [name]: value }));
    },
    []
  );
  const onRole = useCallback((event: ChangeEvent<HTMLSelectElement>) => {
    const role = ssoRoleSchema.safeParse(event.currentTarget.value);
    if (role.success) {
      setDraft((current) => ({ ...current, defaultRole: role.data }));
    }
  }, []);
  const onSignUp = useCallback((value: unknown) => {
    if (value === "domains" || value === "invitation") {
      setDraft((current) => ({ ...current, signUp: value }));
    }
  }, []);
  const onEnabled = useCallback((enabled: boolean) => {
    setDraft((current) => ({ ...current, enabled }));
  }, []);
  const onRequire = useCallback((requireSso: boolean) => {
    setDraft((current) => ({ ...current, requireSso }));
  }, []);
  // Set with the save's outcome: the page reads the provider back a moment later.
  const [storedUrl, setStoredUrl] = useState(view?.discoveryUrl);
  const sentUrl = useRef("");
  // A saved secret empties its field, which then keeps the stored one.
  const emptySecret = useCallback(() => {
    setStoredUrl(sentUrl.current);
    setDraft((current) => ({ ...current, clientSecret: "" }));
    onSaved();
  }, [onSaved]);
  const saving = useDraftSave(save, draft, {
    emptied: { ...draft, clientSecret: "" },
    onSaved: emptySecret,
  });
  const { changed, fail, submit } = saving;
  const form = useRef<HTMLFormElement>(null);
  const judge = useCallback(
    (judged: SsoDraft): SsoErrors => {
      const parsed = ssoInputOf(judged, storedUrl);
      return parsed.ok ? {} : parsed.errors;
    },
    [storedUrl]
  );
  const { clear, errors, refuse } = useRefusedFields(form, draft, judge);
  const [tested, setTested] = useState<DiscoveryResult | Stopped | "pending">();
  const runTest = useCallback(() => {
    setTested("pending");
    testDiscovery(draft.discoveryUrl.trim()).then(
      setTested,
      (thrown: unknown) =>
        setTested(stopOr(thrown, { ok: false, reason: "unreachable" }))
    );
  }, [draft.discoveryUrl, testDiscovery]);
  const onSubmit = useCallback(
    (event: SubmitEvent<HTMLFormElement>) => {
      event.preventDefault();
      const parsed = ssoInputOf(draft, storedUrl);
      if (!parsed.ok) {
        refuse(parsed.errors);
        fail("invalid");
        return;
      }
      clear();
      sentUrl.current = parsed.input.discoveryUrl;
      submit(parsed.input);
    },
    [clear, draft, fail, refuse, storedUrl, submit]
  );
  const shown = useRef<HTMLElement>(null);
  // A provider stored or typed never hides behind a switch turned off.
  const open = draft.enabled || storedUrl !== undefined || changed;
  const footer = (
    <SaveFooter refusals={messages} slot="save-sso" view={saving} />
  );
  return (
    <form
      className={cn("flex flex-col gap-6", formWidth)}
      data-slot="sso-form"
      method="post"
      noValidate
      onSubmit={onSubmit}
      ref={form}
    >
      <Card>
        <CardContent>
          <FieldGroup>
            <Field orientation="horizontal">
              <Switch
                checked={draft.enabled}
                id="enabled"
                name="enabled"
                onCheckedChange={onEnabled}
              />
              <FieldLabel htmlFor="enabled">
                {t("setting_sso_enabled")}
              </FieldLabel>
            </Field>
            {open ? (
              <>
                <Field>
                  <FieldLabel htmlFor="name">
                    {t("setting_sso_name")}
                  </FieldLabel>
                  <Input
                    aria-invalid={errors.name}
                    defaultValue={draft.name}
                    id="name"
                    name="name"
                    onChange={onTyped}
                  />
                  <FieldDescription>
                    {t("setting_sso_name_hint")}
                  </FieldDescription>
                </Field>
                <Field>
                  <FieldLabel htmlFor="discoveryUrl">
                    {t("setting_sso_discovery_url")}
                  </FieldLabel>
                  <div className="flex flex-col gap-2 sm:flex-row">
                    <Input
                      aria-invalid={errors.discoveryUrl}
                      defaultValue={draft.discoveryUrl}
                      id="discoveryUrl"
                      name="discoveryUrl"
                      onChange={onTyped}
                      placeholder="https://id.example.com/.well-known/openid-configuration"
                      type="url"
                      variant="token"
                    />
                    <Button
                      data-slot="sso-test"
                      disabled={
                        tested === "pending" || draft.discoveryUrl.trim() === ""
                      }
                      onClick={runTest}
                      type="button"
                      variant="outline"
                    >
                      {t("setting_sso_discovery_test")}
                    </Button>
                  </div>
                  <DiscoveryLine tested={tested} />
                  <LinksEnd
                    stored={view?.discoveryUrl}
                    typed={draft.discoveryUrl.trim()}
                  />
                </Field>
                <Field>
                  <FieldLabel>{t("setting_sso_callback_url")}</FieldLabel>
                  {callbackUrl ? (
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
                      <Token
                        className="wrap-anywhere min-w-0 select-all py-1 sm:flex-1"
                        data-slot="sso-callback"
                        ref={shown}
                      >
                        {callbackUrl}
                      </Token>
                      <CopyButton
                        className="shrink-0 self-start"
                        size="sm"
                        target={shown}
                        text={callbackUrl}
                      />
                    </div>
                  ) : null}
                  <FieldDescription>
                    {t(
                      callbackUrl
                        ? "setting_sso_callback_url_hint"
                        : "setting_sso_callback_none"
                    )}
                  </FieldDescription>
                </Field>
                <Field>
                  <FieldLabel htmlFor="clientId">
                    {t("setting_sso_client_id")}
                  </FieldLabel>
                  <Input
                    aria-invalid={errors.clientId}
                    defaultValue={draft.clientId}
                    id="clientId"
                    name="clientId"
                    onChange={onTyped}
                    variant="token"
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="clientSecret">
                    {t("setting_sso_client_secret")}
                  </FieldLabel>
                  <Input
                    aria-invalid={errors.clientSecret}
                    autoComplete="off"
                    id="clientSecret"
                    name="clientSecret"
                    onChange={onTyped}
                    type="password"
                    value={draft.clientSecret}
                  />
                  {keepsClientSecret(storedUrl, draft.discoveryUrl.trim()) ? (
                    <FieldDescription data-slot="sso-secret-kept">
                      {t("setting_sso_client_secret_kept")}
                    </FieldDescription>
                  ) : null}
                  {errors.clientSecret ? (
                    <FieldError data-error-for="clientSecret">
                      {t("setting_sso_secret_required")}
                    </FieldError>
                  ) : null}
                </Field>
              </>
            ) : null}
          </FieldGroup>
        </CardContent>
        {!open && footer}
      </Card>
      {open ? (
        <Advanced footer={footer} holds={holdsAdvanced(view)}>
          <AdvancedGroup>
            <Field>
              <FieldLabel id="signUp-label">
                {t("setting_sso_sign_up")}
              </FieldLabel>
              <Segmented
                aria-labelledby="signUp-label"
                name="signUp"
                onValueChange={onSignUp}
                value={draft.signUp}
              >
                {ssoSignUps.map((each) => (
                  <SegmentedItem key={each} value={each}>
                    {t(signUpWords[each])}
                  </SegmentedItem>
                ))}
              </Segmented>
              <FieldDescription>
                {t("setting_sso_sign_up_hint")}
              </FieldDescription>
            </Field>
            {draft.signUp === "domains" || errors.domains ? (
              <Field>
                <FieldLabel htmlFor="domains">
                  {t("setting_sso_domains")}
                </FieldLabel>
                <Input
                  aria-invalid={errors.domains}
                  defaultValue={draft.domains}
                  id="domains"
                  name="domains"
                  onChange={onTyped}
                  placeholder="example.com, ops.example.org"
                  variant="token"
                />
                <FieldDescription>
                  {t("setting_sso_domains_hint")}
                </FieldDescription>
              </Field>
            ) : null}
            <Field>
              <FieldLabel htmlFor="defaultRole">
                {t("setting_sso_default_role")}
              </FieldLabel>
              <NativeSelect
                id="defaultRole"
                name="defaultRole"
                onChange={onRole}
                value={draft.defaultRole}
              >
                {ssoRoles.map((role) => (
                  <NativeSelectOption key={role} value={role}>
                    {t(roleWords[role].name)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              <FieldDescription>
                {t("setting_sso_default_role_hint")}
              </FieldDescription>
            </Field>
            <Field>
              <FieldLabel htmlFor="roleClaim">
                {t("setting_sso_role_claim")}
              </FieldLabel>
              <Input
                aria-invalid={errors.roleClaim}
                defaultValue={draft.roleClaim}
                id="roleClaim"
                name="roleClaim"
                onChange={onTyped}
                variant="token"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="roleRules">
                {t("setting_sso_role_rules")}
              </FieldLabel>
              <Textarea
                aria-invalid={errors.roleRules ? true : undefined}
                className="font-mono"
                defaultValue={draft.roleRules}
                dir="ltr"
                id="roleRules"
                name="roleRules"
                onChange={onTyped}
                rows={3}
              />
              <FieldDescription>
                {t("setting_sso_role_rules_hint")} <Token>sre = editor</Token>
              </FieldDescription>
              {errors.roleRules ? (
                <FieldError data-error-for="roleRules">
                  {t("setting_sso_role_rules_invalid")}
                </FieldError>
              ) : null}
            </Field>
            <Field orientation="horizontal">
              <Switch
                checked={draft.requireSso}
                id="requireSso"
                name="requireSso"
                onCheckedChange={onRequire}
              />
              <div className="flex flex-col gap-0.5">
                <FieldLabel htmlFor="requireSso">
                  {t("setting_sso_require")}
                </FieldLabel>
                <FieldDescription>
                  {t("setting_sso_require_hint")}
                </FieldDescription>
              </div>
            </Field>
          </AdvancedGroup>
        </Advanced>
      ) : null}
    </form>
  );
}

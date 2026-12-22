/**
 * A channel's page and the new-channel page, whose fields come from the type's declaration.
 * A typed secret is write-only: its field stays empty, and empty keeps the stored value.
 */
import { Link } from "@tanstack/react-router";
import {
  type ReactNode,
  type SubmitEvent,
  useCallback,
  useMemo,
  useRef,
  useState,
} from "react";
import { withEvent } from "@/admin/monitors/draft.ts";
import type { FieldChange } from "@/admin/monitors/form-parts.tsx";
import {
  Headers,
  type RowActions,
  useHeaderRows,
} from "@/admin/monitors/http-sections.tsx";
import {
  EventSwitch,
  eventLabels,
} from "@/admin/monitors/notification-section.tsx";
import { Advanced, AdvancedGroup } from "@/admin/shell/advanced.tsx";
import { DocsLink } from "@/admin/shell/docs-link.tsx";
import { FieldMark } from "@/admin/shell/field-mark.tsx";
import { formWidth, formWithPanel, Page } from "@/admin/shell/page.tsx";
import { useSaveFlow } from "@/admin/shell/save-flow.ts";
import {
  RefusalWords,
  SaveFooter,
  wordsOf,
} from "@/admin/shell/save-footer.tsx";
import { SearchPicker } from "@/admin/shell/search-picker.tsx";
import { useFocusRefused } from "@/admin/shell/use-focus-refused.ts";
import type { TimeOptions } from "@/shared/i18n/format.ts";
import { locales } from "@/shared/i18n/locale.ts";
import type { MessageId } from "@/shared/i18n/messages.ts";
import { useMessages } from "@/shared/i18n/react.tsx";
import {
  type Channel,
  type ChannelDeclaration,
  type ChannelDeleteResult,
  type ChannelField,
  type ChannelInput,
  type ChannelRefusal,
  type ChannelSaveResult,
  type ChannelTestResult,
  type ChannelType,
  channelDeclarations,
  channelGroups,
  fieldsFor,
  hintFor,
  type ChannelForm as StoredChannel,
} from "@/shared/schemas/channel.ts";
import {
  type MonitorEventKind,
  monitorEventKinds,
} from "@/shared/schemas/monitor.ts";
import { Alert, AlertDescription } from "@/shared/ui/alert.tsx";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/shared/ui/alert-dialog.tsx";
import { Button, buttonVariants } from "@/shared/ui/button.tsx";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/shared/ui/card.tsx";
import { cn } from "@/shared/ui/cn.ts";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/shared/ui/field.tsx";
import { type Stopped, stopOr } from "@/shared/ui/held-page.ts";
import { TrashIcon } from "@/shared/ui/icons.tsx";
import { Input } from "@/shared/ui/input.tsx";
import { localeNames } from "@/shared/ui/locale-switcher.tsx";
import { LockedFields } from "@/shared/ui/locked-fields.tsx";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/shared/ui/native-select.tsx";
import { Segmented, SegmentedItem } from "@/shared/ui/segmented.tsx";
import { Switch } from "@/shared/ui/switch.tsx";
import { Token } from "@/shared/ui/token.tsx";
import { channelTypeDocs } from "@/shared/ui/website.ts";
import {
  type ChannelDraft,
  type ChannelFieldErrors,
  channelDraftOf,
  channelInputOf,
  keptIn,
  savedChannelDraft,
  withChannelField,
} from "./draft.ts";
import { SendFailureText, SendRow, SendStatus } from "./send-parts.tsx";
import { matchesType, wakesSomeone } from "./types.ts";

type Refusal = ChannelRefusal | "failed";

const refusals: Readonly<Record<Refusal, MessageId>> = {
  failed: "app_save_failed",
  invalid: "app_form_invalid",
  not_allowed: "channel_auth_owner_only",
  not_found: "channel_not_found",
  unavailable: "channel_unavailable",
};

/** The refusal of a call that threw: only the server's own answer says that its database is away. */
const failedBy = (thrown: unknown) =>
  ({ ok: false, reason: stopOr(thrown, "failed") }) as const;

const listPath = "/admin/channels";
const typeGroups = ["oncall", "chat", "phone", "other"] as const;
const noErrors: ChannelFieldErrors = {};
const noConfig = {};
const noneStored: readonly string[] = [];

/** The email channel's address fields: a person's address keeps the page's face; every other declared value is a machine token. */
const emailAddresses = new Set(["from", "to"]);

/** A new channel's offer to be selected for the monitors that have none. */
interface MonitorsOffer {
  readonly applied: boolean;
  readonly monitors: number;
  readonly onApplied: (on: boolean) => void;
}

export interface ChannelFormProps {
  /** The operator's time zone and clock, for the recent sends. */
  readonly clock: TimeOptions;
  /** The stored channel's read, or nothing for a new one. */
  readonly form: StoredChannel | undefined;
  readonly offer?: MonitorsOffer;
  /** Called once the channel is deleted. */
  readonly onRemoved?: () => void;
  /** Called with the saved channel. */
  readonly onSaved: (channel: Channel) => void;
  /** Answers nothing when the session check redirected and the page is leaving. */
  readonly remove?: () => Promise<ChannelDeleteResult | undefined>;
  readonly save: (
    input: ChannelInput,
    options: { readonly renewGenerated: boolean }
  ) => Promise<ChannelSaveResult | undefined>;
  readonly test?: () => Promise<ChannelTestResult | undefined>;
}

/** The stored secrets an empty field keeps at the address typed now, and the ones it drops there. */
function useStoredSecrets(
  draft: ChannelDraft,
  form: StoredChannel | undefined
) {
  // The saved address, which a page read again reaches only after the saved draft shows.
  const [config, setConfig] = useState(form?.channel.config ?? noConfig);
  const stored = form?.kept ?? noneStored;
  const kept = useMemo(
    () => keptIn(draft, config, stored),
    [config, draft, stored]
  );
  const dropped = useMemo(
    () => stored.filter((name) => !kept.includes(name)),
    [kept, stored]
  );
  return { dropped, kept, setConfig };
}

export function ChannelForm({
  clock,
  form,
  offer,
  onRemoved,
  onSaved,
  remove,
  save,
  test,
}: ChannelFormProps): ReactNode {
  const { t } = useMessages();
  const [draft, setDraft] = useState(() => channelDraftOf(form));
  const saving = useSaveFlow<ChannelDraft, Refusal>(draft);
  const { line, report } = saving;
  const { dropped, kept, setConfig } = useStoredSecrets(draft, form);
  // Refusals show once the operator has tried to save, then follow every keystroke.
  const [marked, setMarked] = useState(false);
  const parsed = useMemo(
    () => channelInputOf(draft, kept, dropped),
    [draft, dropped, kept]
  );
  const errors = marked && !parsed.ok ? parsed.errors : noErrors;
  const declaration = draft.type && channelDeclarations[draft.type];

  const onField: FieldChange = useCallback((event) => {
    const { name, value } = event.currentTarget;
    setDraft((current) => withChannelField(current, name, value));
  }, []);
  const onLocale = useCallback((value: unknown) => {
    setDraft((current) => withChannelField(current, "locale", String(value)));
  }, []);
  const onType = useCallback((type: ChannelType) => {
    setDraft((current) => ({
      ...channelDraftOf(undefined, type),
      name: current.name,
    }));
  }, []);
  const onAppliesToNew = useCallback((on: boolean) => {
    setDraft((current) => ({ ...current, appliesToNew: on }));
  }, []);
  const onEvent = useCallback((kind: MonitorEventKind, on: boolean) => {
    setDraft((current) => withEvent(current, kind, on));
  }, []);
  const headerRows = useHeaderRows<ChannelDraft>(setDraft);
  const onRenew = useCallback((on: boolean) => {
    setDraft((current) => ({ ...current, renewGenerated: on }));
  }, []);

  const formRef = useRef<HTMLFormElement>(null);
  useFocusRefused(formRef, line.kind === "failed" && line);

  const onSubmit = useCallback(
    async (event: SubmitEvent<HTMLFormElement>) => {
      event.preventDefault();
      setMarked(true);
      if (!parsed.ok) {
        report({ draft, kind: "failed", reason: "invalid" });
        return;
      }
      if (!report({ draft, kind: "pending" })) {
        return;
      }
      const result = await save(parsed.input, {
        renewGenerated: draft.renewGenerated,
      }).catch(failedBy);
      if (!result?.ok) {
        report({
          draft,
          kind: "failed",
          reason: result?.reason ?? "unavailable",
        });
        return;
      }
      // A saved secret is never shown again: its field empties, and empty keeps it.
      const next = savedChannelDraft(draft);
      setDraft(next);
      setConfig(result.channel.config);
      report({ draft: next, kind: "saved" });
      onSaved(result.channel);
    },
    [draft, onSaved, parsed, report, save, setConfig]
  );

  const title = form ? form.channel.name : t("channel_new_title");
  const footer = (
    <SaveFooter
      fresh={!form}
      pendingLabel={t("channel_saving")}
      refusals={refusals}
      saved="channel_saved"
      slot="save-channel"
      view={saving}
    >
      <Link className={buttonVariants({ variant: "outline" })} to={listPath}>
        {t("app_cancel")}
      </Link>
    </SaveFooter>
  );
  return (
    <Page
      parent={{ label: t("channel_list_title"), to: "/admin/channels" }}
      title={title}
    >
      {/* Two columns only beside the test panel; a new channel has none, so its form is a single column. */}
      <div
        className={cn(
          "grid grid-cols-1 items-start gap-6",
          form && test ? formWithPanel : formWidth
        )}
      >
        <div className="flex flex-col gap-6">
          {form?.locked ? (
            <Alert data-slot="channel-locked">
              <AlertDescription>
                {t("channel_auth_owner_only")}
              </AlertDescription>
            </Alert>
          ) : null}
          <form
            className="flex flex-col gap-6"
            data-slot="channel-form"
            method="post"
            noValidate
            onSubmit={onSubmit}
            ref={formRef}
          >
            {/* The channel auth mail goes through is an owner's alone to change. */}
            <LockedFields className="contents" locked={form?.locked}>
              <Card>
                <CardHeader divided>
                  <CardTitle>{t("channel_section_details")}</CardTitle>
                </CardHeader>
                <CardContent className="flex flex-col gap-5">
                  {form ? (
                    <StoredType form={form} />
                  ) : (
                    <TypeField
                      error={errors.type}
                      onType={onType}
                      type={draft.type}
                    />
                  )}
                  <Field>
                    <FieldLabel htmlFor="name">
                      {t("channel_field_name")}
                    </FieldLabel>
                    <Input
                      aria-invalid={errors.name ? true : undefined}
                      dir="auto"
                      id="name"
                      name="name"
                      onChange={onField}
                      value={draft.name}
                    />
                    {errors.name ? (
                      <FieldError>{t(errors.name)}</FieldError>
                    ) : null}
                  </Field>
                  {declaration ? (
                    <>
                      <TypeFields
                        declaration={declaration}
                        draft={draft}
                        dropped={dropped}
                        errors={errors}
                        form={form}
                        kept={kept}
                        onField={onField}
                        onLocale={onLocale}
                        onRenew={onRenew}
                      />
                      <AppliesTo
                        appliesToNew={draft.appliesToNew}
                        offer={offer}
                        onAppliesToNew={onAppliesToNew}
                        takesDown={draft.events.includes("down")}
                        type={declaration.type}
                      />
                    </>
                  ) : null}
                </CardContent>
                {!declaration && footer}
              </Card>
              {declaration ? (
                <ChannelAdvanced
                  draft={draft}
                  errors={errors}
                  footer={footer}
                  // Another type starts with its own events, and opens the section by them.
                  key={declaration.type}
                  onEvent={onEvent}
                  onField={onField}
                  {...headerRows}
                />
              ) : null}
            </LockedFields>
          </form>
          {remove && !form?.locked ? (
            <DeleteChannel
              onRemoved={onRemoved}
              remove={remove}
              signIn={form?.signIn ?? false}
            />
          ) : null}
        </div>
        {form && test ? (
          <TestPanel clock={clock} form={form} test={test} />
        ) : null}
      </div>
    </Page>
  );
}

/** What a channel rarely changes: the monitor events it takes, as the monitor form's switches, and a webhook's own headers, as an HTTP monitor's. */
function ChannelAdvanced({
  draft,
  errors,
  footer,
  onAddHeader,
  onEvent,
  onField,
  onRemoveHeader,
}: Pick<RowActions, "onAddHeader" | "onRemoveHeader"> & {
  readonly draft: ChannelDraft;
  readonly errors: ChannelFieldErrors;
  readonly footer: ReactNode;
  readonly onEvent: (kind: MonitorEventKind, on: boolean) => void;
  readonly onField: FieldChange;
}): ReactNode {
  const { t } = useMessages();
  return (
    <Advanced
      footer={footer}
      holds={
        draft.events.length < monitorEventKinds.length ||
        draft.headers.length > 0
      }
    >
      <AdvancedGroup>
        <FieldGroup className="gap-3" data-slot="channel-events">
          <FieldLabel>{t("monitor_field_events")}</FieldLabel>
          {monitorEventKinds.map((kind) => (
            <EventSwitch
              checked={draft.events.includes(kind)}
              key={kind}
              kind={kind}
              label={t(eventLabels[kind])}
              onEvent={onEvent}
            />
          ))}
          <FieldDescription>{t("channel_events_hint")}</FieldDescription>
        </FieldGroup>
      </AdvancedGroup>
      {draft.type === "webhook" ? (
        <AdvancedGroup>
          <Headers
            draft={draft}
            errors={Object.fromEntries(
              Object.entries(errors).map(([path, id]) => [path, id && { id }])
            )}
            hint={null}
            kept={
              draft.values.url
                ? t("monitor_header_value")
                : t("monitor_secret_kept")
            }
            onAddHeader={onAddHeader}
            onField={onField}
            onRemoveHeader={onRemoveHeader}
            path="headers"
          />
        </AdvancedGroup>
      ) : null}
    </Advanced>
  );
}

/** The language of the channel's messages. */
function LocaleField({
  locale,
  onLocale,
}: {
  readonly locale: ChannelDraft["locale"];
  readonly onLocale: (value: unknown) => void;
}): ReactNode {
  const { t } = useMessages();
  return (
    <Field>
      <FieldLabel id="locale-label">{t("channel_field_locale")}</FieldLabel>
      <Segmented
        aria-labelledby="locale-label"
        data-name="locale"
        name="locale"
        onValueChange={onLocale}
        value={locale}
      >
        <SegmentedItem value="">{t("channel_locale_install")}</SegmentedItem>
        {locales.map((each) => (
          <SegmentedItem key={each} lang={each} value={each}>
            {localeNames[each]}
          </SegmentedItem>
        ))}
      </Segmented>
    </Field>
  );
}

/** The monitors that start with the channel: those made later, then the ones that tell no one now, whom a channel with Down off would leave so. */
function AppliesTo({
  appliesToNew,
  offer,
  onAppliesToNew,
  takesDown,
  type,
}: {
  readonly appliesToNew: boolean;
  readonly offer: MonitorsOffer | undefined;
  readonly onAppliesToNew: (on: boolean) => void;
  readonly takesDown: boolean;
  readonly type: ChannelType;
}): ReactNode {
  const { t } = useMessages();
  return (
    <>
      <Field orientation="horizontal">
        <Switch
          checked={appliesToNew}
          id="appliesToNew"
          name="appliesToNew"
          onCheckedChange={onAppliesToNew}
        />
        <div className="flex flex-col gap-0.5">
          <FieldLabel htmlFor="appliesToNew">
            {t("channel_field_applies_to_new")}
          </FieldLabel>
          <FieldDescription>
            {t(
              wakesSomeone(type)
                ? "channel_field_applies_to_new_wakes"
                : "channel_field_applies_to_new_hint"
            )}
          </FieldDescription>
        </div>
      </Field>
      {offer && offer.monitors > 0 && takesDown ? (
        <Field orientation="horizontal">
          <Switch
            checked={offer.applied}
            id="appliesToMonitors"
            name="appliesToMonitors"
            onCheckedChange={offer.onApplied}
          />
          <FieldLabel htmlFor="appliesToMonitors">
            {t("channel_field_applies_to_monitors", {
              count: offer.monitors,
            })}
          </FieldLabel>
        </Field>
      ) : null}
    </>
  );
}

/** The type's docs page, which says where each of its values comes from. */
function TypeDocs({ type }: { readonly type: ChannelType }): ReactNode {
  const { t } = useMessages();
  return (
    <DocsLink name={t(`channel_type_${type}`)} page={channelTypeDocs[type]} />
  );
}

/** A stored channel's type, which is fixed, and what it reaches. */
function StoredType({ form }: { readonly form: StoredChannel }): ReactNode {
  const { t } = useMessages();
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field>
        <FieldLabel>{t("channel_field_type")}</FieldLabel>
        <span className="text-sm">
          {t(`channel_type_${form.channel.type}`)}
        </span>
        <TypeDocs type={form.channel.type} />
      </Field>
      {form.summary === "" ? null : (
        <Field>
          <FieldLabel>{t("channel_column_destination")}</FieldLabel>
          {/* A vertical Field stretches its children; the wrapper takes that, so the token keeps its own width. */}
          <div>
            <Token data-slot="channel-summary">{form.summary}</Token>
          </div>
        </Field>
      )}
    </div>
  );
}

interface TypeOption {
  readonly group: string;
  readonly label: string;
  readonly value: ChannelType;
}

const matchesOption = ({ group, label, value }: TypeOption, query: string) =>
  matchesType(value, [label, group], query);

const typeRow = ({ label }: TypeOption): ReactNode => (
  <span className="col-start-2">{label}</span>
);

/** A new channel's type: chosen first, since it decides every other field. */
function TypeField({
  error,
  onType,
  type,
}: {
  readonly error: MessageId | undefined;
  readonly onType: (type: ChannelType) => void;
  readonly type: ChannelType | undefined;
}): ReactNode {
  const { t } = useMessages();
  const groups = useMemo(
    () =>
      typeGroups.map((group) => {
        const label = t(`channel_group_${group}`);
        return {
          items: channelGroups[group].map(
            (value): TypeOption => ({
              group: label,
              label: t(`channel_type_${value}`),
              value,
            })
          ),
          label,
        };
      }),
    [t]
  );
  const chosen = groups
    .flatMap((group) => group.items)
    .find((option) => option.value === type);
  const choose = useCallback(
    (option: TypeOption) => onType(option.value),
    [onType]
  );
  return (
    <Field>
      <FieldLabel id="type-label">{t("channel_field_type")}</FieldLabel>
      <SearchPicker
        chosen={chosen}
        empty={t("channel_type_empty")}
        groups={groups}
        invalid={error !== undefined}
        labelledBy="type-label"
        matches={matchesOption}
        name="type"
        onChoose={choose}
        row={typeRow}
        rowClassName="grid-cols-[1rem_1fr]"
        search={t("channel_type_search")}
        slot="channel-type"
      >
        {chosen ? (
          <span className="truncate font-medium">{chosen.label}</span>
        ) : (
          <span className="text-muted-foreground">
            {t("channel_type_choose")}
          </span>
        )}
      </SearchPicker>
      {type ? <TypeDocs type={type} /> : null}
      {error ? <FieldError>{t(error)}</FieldError> : null}
    </Field>
  );
}

/** What the type asks for: its fields, then once for all of them how its secrets are kept and where its values come from. */
function TypeFields({
  declaration,
  draft,
  dropped,
  errors,
  form,
  kept,
  onField,
  onLocale,
  onRenew,
}: {
  readonly declaration: ChannelDeclaration;
  readonly draft: ChannelDraft;
  /** The stored secrets typed for another address than the draft's. */
  readonly dropped: readonly string[];
  readonly errors: ChannelFieldErrors;
  readonly form: StoredChannel | undefined;
  /** The stored secrets an empty field keeps. */
  readonly kept: readonly string[];
  readonly onField: FieldChange;
  readonly onLocale: (value: unknown) => void;
  readonly onRenew: (on: boolean) => void;
}): ReactNode {
  const { t } = useMessages();
  return (
    <>
      {fieldsFor(declaration, draft.values).map((field) => {
        if (field.kind === "headers") {
          return null;
        }
        return field.kind === "generated" ? (
          <GeneratedField
            draft={draft}
            field={field}
            form={form}
            key={field.name}
            onRenew={onRenew}
          />
        ) : (
          <TypedField
            draft={draft}
            dropped={dropped.includes(field.name)}
            errors={errors}
            field={field}
            kept={kept.includes(field.name)}
            key={field.name}
            onField={onField}
          />
        );
      })}
      {form && form.summary === "" ? (
        <Alert variant="destructive">
          <AlertDescription>{t("channel_secrets_unreadable")}</AlertDescription>
        </Alert>
      ) : null}
      <p className="-mt-2 text-muted-foreground text-xs leading-normal">
        {t("channel_secrets_note")}
      </p>
      {declaration.localized ? (
        <LocaleField locale={draft.locale} onLocale={onLocale} />
      ) : null}
    </>
  );
}

/** A field the operator types or chooses; a stored secret shows as kept and stays empty. */
function TypedField({
  draft,
  dropped,
  errors,
  field,
  kept,
  onField,
}: {
  readonly draft: ChannelDraft;
  /** Whether the stored secret was typed for another address than the draft's. */
  readonly dropped: boolean;
  readonly errors: ChannelFieldErrors;
  readonly field: ChannelField;
  readonly kept: boolean;
  readonly onField: FieldChange;
}): ReactNode {
  const { t } = useMessages();
  const error = errors[field.name];
  const value = draft.values[field.name] ?? "";
  const hidden = field.secret && field.kind === "text" && !field.shown;
  const hint = hintFor(field, value);
  return (
    <Field>
      <FieldLabel htmlFor={field.name}>
        {t(field.label)}
        {field.optional ? <FieldMark mark="optional" /> : null}
      </FieldLabel>
      {field.kind === "select" ? (
        <NativeSelect
          id={field.name}
          name={field.name}
          onChange={onField}
          value={value}
        >
          {(field.options ?? []).map((option) => (
            <NativeSelectOption key={option.value} value={option.value}>
              {t(option.label)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      ) : (
        <Input
          aria-invalid={error ? true : undefined}
          // A typed password or key is masked, and "new-password" keeps the browser from filling in the operator's own.
          autoComplete={hidden ? "new-password" : "off"}
          dir="ltr"
          id={field.name}
          name={field.name}
          onChange={onField}
          // A kept secret shows as dots, so the field reads as filled rather than empty.
          placeholder={kept ? "••••••••" : undefined}
          spellCheck={false}
          type={hidden ? "password" : field.kind}
          value={value}
          variant={emailAddresses.has(field.name) ? undefined : "token"}
        />
      )}
      {hint ? <FieldDescription>{t(hint)}</FieldDescription> : null}
      {kept ? (
        <FieldDescription>{t("channel_field_kept")}</FieldDescription>
      ) : null}
      {dropped && field.optional ? (
        <FieldDescription>{t("channel_field_dropped")}</FieldDescription>
      ) : null}
      {error ? <FieldError>{t(error)}</FieldError> : null}
    </Field>
  );
}

/** A value Raaqeb generates: shown on a stored channel so the receiver can be given it, with the switch that renews it. */
function GeneratedField({
  draft,
  field,
  form,
  onRenew,
}: {
  readonly draft: ChannelDraft;
  readonly field: ChannelField;
  readonly form: StoredChannel | undefined;
  readonly onRenew: (on: boolean) => void;
}): ReactNode {
  const { t } = useMessages();
  const value = form?.generated[field.name];
  const withheld = form?.withheld.includes(field.name) ?? false;
  return (
    <Field>
      <FieldLabel>{t(field.label)}</FieldLabel>
      {value === undefined ? (
        <FieldDescription>
          {t(
            withheld ? "channel_secret_withheld" : "channel_secret_after_save"
          )}
        </FieldDescription>
      ) : (
        <Token
          className="block select-all break-all"
          data-slot="signing-secret"
        >
          {value}
        </Token>
      )}
      {field.hint ? <FieldDescription>{t(field.hint)}</FieldDescription> : null}
      {form ? (
        <Field orientation="horizontal">
          <Switch
            checked={draft.renewGenerated}
            id="renewGenerated"
            name="renewGenerated"
            onCheckedChange={onRenew}
          />
          <div className="flex flex-col gap-0.5">
            <FieldLabel htmlFor="renewGenerated">
              {t("channel_field_renew")}
            </FieldLabel>
            <FieldDescription>{t("channel_field_renew_hint")}</FieldDescription>
          </div>
        </Field>
      ) : null}
    </Field>
  );
}

type TestState =
  | { readonly kind: "idle" | "pending" }
  | {
      readonly kind: "done";
      readonly result:
        | ChannelTestResult
        | ReturnType<typeof failedBy>
        | undefined;
    };

/** "Send test" with its outcome, and the channel's recent sends under it. */
function TestPanel({
  clock,
  form,
  test,
}: {
  readonly clock: TimeOptions;
  readonly form: StoredChannel;
  readonly test: () => Promise<ChannelTestResult | undefined>;
}): ReactNode {
  const { t } = useMessages();
  const [state, setState] = useState<TestState>({ kind: "idle" });
  const run = useCallback(async () => {
    setState({ kind: "pending" });
    const result = await test().catch(failedBy);
    setState({ kind: "done", result });
  }, [test]);
  return (
    <div className="flex flex-col gap-6">
      <Card>
        <CardHeader divided>
          <CardTitle>{t("channel_section_test")}</CardTitle>
          <CardDescription>{t("channel_send_test_hint")}</CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col gap-4">
          <Button
            className="self-start"
            data-slot="send-test"
            disabled={state.kind === "pending"}
            onClick={run}
            type="button"
            variant="outline"
          >
            {state.kind === "pending"
              ? t("channel_sending")
              : t("channel_send_test")}
          </Button>
          {state.kind === "done" ? (
            <TestResult result={state.result} type={form.channel.type} />
          ) : null}
        </CardContent>
      </Card>
      <Card>
        <CardHeader divided>
          <CardTitle>{t("channel_recent_title")}</CardTitle>
        </CardHeader>
        <CardContent>
          {form.recent.length === 0 ? (
            <p className="text-muted-foreground text-sm">
              {t("channel_recent_empty")}
            </p>
          ) : (
            <ul data-slot="recent-sends">
              {form.recent.map((send) => (
                <SendRow
                  channelType={form.channel.type}
                  clock={clock}
                  key={send.id}
                  send={send}
                />
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

function TestResult({
  result,
  type,
}: {
  readonly result: ChannelTestResult | ReturnType<typeof failedBy> | undefined;
  readonly type: ChannelType;
}): ReactNode {
  if (!result?.ok) {
    return (
      <p className="text-destructive text-sm" role="alert">
        <RefusalWords id={wordsOf(refusals, result?.reason ?? "unavailable")} />
      </p>
    );
  }
  const { send } = result;
  return (
    <div
      className="flex flex-col gap-2"
      data-slot="test-result"
      data-status={send.status}
      role="status"
    >
      <SendStatus send={send} />
      {send.failure ? (
        <SendFailureText channelType={type} failure={send.failure} />
      ) : null}
    </div>
  );
}

/** Delete, after the operator confirms; the channel sign-in mail goes through says that mail stops. */
function DeleteChannel({
  onRemoved,
  remove,
  signIn,
}: {
  readonly onRemoved: (() => void) | undefined;
  readonly remove: () => Promise<ChannelDeleteResult | undefined>;
  readonly signIn: boolean;
}): ReactNode {
  const { t } = useMessages();
  const [open, setOpen] = useState(false);
  const [refused, setRefused] = useState<Refusal | Stopped | undefined>();
  const ask = useCallback(() => setOpen(true), []);
  const confirm = useCallback(async () => {
    const result = await remove().catch(failedBy);
    if (result?.ok) {
      onRemoved?.();
      return;
    }
    setRefused(result?.reason ?? "unavailable");
  }, [onRemoved, remove]);
  return (
    <div className="flex flex-col gap-2">
      <Button
        className="self-start"
        data-slot="delete-channel"
        onClick={ask}
        type="button"
        variant="destructive-outline"
      >
        <TrashIcon />
        {t("channel_delete")}
      </Button>
      {refused ? (
        <p className="text-destructive text-sm" role="alert">
          <RefusalWords id={wordsOf(refusals, refused)} />
        </p>
      ) : null}
      <AlertDialog onOpenChange={setOpen} open={open}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("channel_delete_title")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("channel_delete_description")}
              {/* One description, so the dialog announces both sentences. */}
              {signIn ? (
                <span className="mt-2 block" data-slot="delete-sign-in">
                  {t("channel_delete_sign_in")}
                </span>
              ) : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("app_cancel")}</AlertDialogCancel>
            <AlertDialogAction
              data-slot="confirm-delete"
              onClick={confirm}
              variant="destructive"
            >
              {t("channel_delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

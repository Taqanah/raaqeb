/**
 * The monitor form. The first screen asks what a first monitor is wrong without; every option
 * with a working default waits under Advanced, whose closed line names the groups that hold one
 * (advanced.ts).
 */

import { Link } from "@tanstack/react-router";
import {
  type MouseEvent,
  type ReactNode,
  type SubmitEvent,
  useCallback,
  useMemo,
  useRef,
  useState,
} from "react";
import { MonitorChoices } from "@/admin/pages/component-form.tsx";
import { Advanced, AdvancedGroup } from "@/admin/shell/advanced.tsx";
import { useDeletedChoice } from "@/admin/shell/deleted-choice.ts";
import { DocsLink } from "@/admin/shell/docs-link.tsx";
import { formWithPanel, Page } from "@/admin/shell/page.tsx";
import { useSaveFlow } from "@/admin/shell/save-flow.ts";
import { SaveFooter } from "@/admin/shell/save-footer.tsx";
import { useFocusRefused } from "@/admin/shell/use-focus-refused.ts";
import { formatUnit, type TimeOptions } from "@/shared/i18n/format.ts";
import type { MessageId } from "@/shared/i18n/messages.ts";
import { useMessages } from "@/shared/i18n/react.tsx";
import type { CredentialsView } from "@/shared/schemas/credentials.ts";
import type { HeartbeatView } from "@/shared/schemas/heartbeat.ts";
import {
  dnsRecordTypes,
  isCalled,
  isDatabaseCheckType,
  type Monitor,
  type MonitorEventKind,
  type MonitorFormOptions,
  type MonitorInput,
  type MonitorOriginal,
  type MonitorSaveRefusal,
  type MonitorSaveResult,
  type MonitorTestResult,
  type StoredMonitor,
} from "@/shared/schemas/monitor.ts";
import type { SaveResult } from "@/shared/schemas/settings.ts";
import { Alert, AlertDescription } from "@/shared/ui/alert.tsx";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/shared/ui/alert-dialog.tsx";
import { Button, buttonVariants } from "@/shared/ui/button.tsx";
import { Card, CardContent } from "@/shared/ui/card.tsx";
import { cn } from "@/shared/ui/cn.ts";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@/shared/ui/field.tsx";
import { refusedBy } from "@/shared/ui/held-page.ts";
import { TriangleAlertIcon } from "@/shared/ui/icons.tsx";
import { LockedFields } from "@/shared/ui/locked-fields.tsx";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/shared/ui/native-select.tsx";
import { Textarea } from "@/shared/ui/textarea.tsx";
import { checkTypeDocs } from "@/shared/ui/website.ts";
import { actionWords } from "./action-words.ts";
import {
  type AdvancedGroupName,
  advancedGroups,
  changedGroups,
} from "./advanced.ts";
import { CheckOptions } from "./check-options.tsx";
import { checkTypeLabels, UnreadableNotice } from "./check-parts.tsx";
import { CheckTypeField } from "./check-type-field.tsx";
import { DockerTarget, type ListContainers } from "./docker-parts.tsx";
import {
  copyDraftOf,
  draftOf,
  type FieldErrors,
  inputOf,
  intervalChoicesMs,
  keptIn,
  knownCertificate,
  type MonitorDraft,
  newAssertion,
  serverErrorsOf,
  tagsOf,
  withChannel,
  withDependency,
  withEvent,
  withField,
  withLocation,
  withoutChoice,
} from "./draft.ts";
import {
  ChoiceField,
  type FieldChange,
  type FieldChoice,
  type FlagChange,
  intervalLabel,
  Problem,
  type SectionProps,
  TextField,
} from "./form-parts.tsx";
import { GrpcTarget } from "./grpc-parts.tsx";
import { HeartbeatPanel, HeartbeatSchedule } from "./heartbeat-parts.tsx";
import {
  CaptureSection,
  indexOf,
  RequestSection,
  type RowActions,
  SuccessRuleSection,
  TlsSection,
  useHeaderRows,
} from "./http-sections.tsx";
import { LocationsSection } from "./location-section.tsx";
import {
  ChannelChoices,
  NotificationsSection,
} from "./notification-section.tsx";
import { SendField, SocketFields } from "./socket-parts.tsx";
import { TestPanel, type TestState } from "./test-panel.tsx";
import { TlsField } from "./tls-parts.tsx";
import { WebhookTarget } from "./webhook-parts.tsx";

/** What a save carries beside the input. */
export interface SaveOptions {
  /** A heartbeat monitor gets a new URL on this save. */
  readonly renewHeartbeatUrl: boolean;
}

export interface MonitorFormProps {
  /** The life of the certificate a stored monitor's server presented last. */
  readonly certificate: SectionProps["certificate"];
  /** The operator's time zone and clock, for the last heartbeat's time. */
  readonly clock: TimeOptions | undefined;
  readonly credentials: CredentialsView;
  readonly credentialsUnreadable: boolean;
  /** A stored heartbeat monitor's URL and last heartbeat. */
  readonly heartbeat: HeartbeatView | undefined;
  /** Lists the containers of the daemon at the endpoint; answers nothing when the session check redirected. */
  readonly listContainers: ListContainers;
  /** The monitor to edit, or nothing for a new one. */
  readonly monitor: StoredMonitor | undefined;
  /** Called with the saved monitor; a new heartbeat monitor's page shows its URL next. */
  readonly onSaved: (monitor: Monitor) => void;
  /** Called when a chosen channel, location or monitor was deleted, so the page reads them again. */
  readonly onStale: () => void;
  readonly options: MonitorFormOptions;
  /** The monitor a new one duplicates, whose fields the draft starts from. */
  readonly original: MonitorOriginal | undefined;
  /** Lets a monitor go from the file that manages it. */
  readonly release?: () => Promise<SaveResult | undefined>;
  /** Answers nothing when the session check redirected and the page is leaving. */
  readonly save: (
    input: MonitorInput,
    options: SaveOptions
  ) => Promise<MonitorSaveResult | undefined>;
  readonly test: (
    input: MonitorInput
  ) => Promise<MonitorTestResult | undefined>;
}

const saveRefusals: Readonly<Record<MonitorSaveRefusal, MessageId>> = {
  ca_certificates: "app_form_invalid",
  client_certificate: "app_form_invalid",
  invalid: "app_form_invalid",
  managed: "monitor_save_managed",
  not_found: "monitor_save_not_found",
  unavailable: "monitor_unavailable",
};

/** Each group's title, but the check type's own, which is the type's name. */
const groupTitles: Readonly<
  Record<Exclude<AdvancedGroupName, "check">, MessageId>
> = {
  capture: "monitor_section_capture",
  certificates: "monitor_section_tls",
  dependsOn: "monitor_section_depends_on",
  locations: "monitor_section_locations",
  notifications: "monitor_section_notifications",
  organization: "monitor_section_organization",
  request: "monitor_section_request",
  schedule: "monitor_section_schedule",
  successRules: "monitor_section_success_rule",
};

const noErrors: FieldErrors = {};

/** The fields only the server can judge, each marked as the form's own checks mark theirs. */
const serverErrors: Partial<Record<MonitorSaveRefusal, FieldErrors>> = {
  ca_certificates: {
    "config.caCertificates": { id: "monitor_save_ca_certificates" },
  },
  client_certificate: {
    "config.clientCertificate": { id: "monitor_save_client_certificate" },
  },
};

/** The Docker endpoint the container list could not ask, marked as a refused save marks it. */
const badEndpoint: FieldErrors = {
  "config.endpoint": { id: "monitor_error_docker_endpoint" },
};

/** Every field a refused save or test marks, by the refusal's reason and by its issues. */
const refusedIn = (
  answer: Extract<MonitorSaveResult, { ok: false }> | undefined
): FieldErrors => ({
  ...(answer && serverErrors[answer.reason]),
  ...serverErrorsOf(answer?.issues),
});
const listPath = "/admin/monitors";
const formId = "monitor-form";

export function MonitorForm({
  certificate,
  clock,
  credentials,
  credentialsUnreadable,
  heartbeat,
  listContainers,
  monitor,
  onSaved,
  onStale,
  options,
  original,
  release,
  save,
  test,
}: MonitorFormProps): ReactNode {
  const { t } = useMessages();
  const [draft, setDraft] = useState(() =>
    original
      ? copyDraftOf(
          original.monitor,
          t("monitor_copy_name", { name: original.monitor.name })
        )
      : draftOf(monitor, credentials, options.channels)
  );
  // A duplicate is worth saving as it opens: its baseline is a new monitor's empty draft.
  const [start] = useState(() =>
    original ? draftOf(undefined, credentials, options.channels) : draft
  );
  const saving = useSaveFlow<MonitorDraft, MonitorSaveRefusal>(draft, start);
  const { report } = saving;
  const choices = useMemo(
    () => [...options.channels, ...options.probes, ...options.monitors],
    [options]
  );
  const tookOut = useDeletedChoice({
    choices,
    draft,
    onStale,
    remove: withoutChoice,
    report,
    setDraft,
  });
  // Refusals show once the operator has tried to save or test, then follow every keystroke.
  const [marked, setMarked] = useState(false);
  const [testing, setTesting] = useState<TestState>({ kind: "idle" });
  const parsed = useMemo(() => inputOf(draft), [draft]);
  const { line } = saving;
  // What the server refused in one draft's input; an edit makes another input, which nothing has refused yet.
  const [refused, setRefused] = useState({ errors: noErrors, parsed });
  const served = refused.parsed === parsed ? refused.errors : noErrors;
  const errors = marked && !parsed.ok ? parsed.errors : served;
  const onBadEndpoint = useCallback(
    () => setRefused({ errors: badEndpoint, parsed }),
    [parsed]
  );
  const rows = useRef(0);

  const onField: FieldChange = useCallback((event) => {
    const { name, value } = event.currentTarget;
    setDraft((current) => withField(current, name, value));
  }, []);
  const onChoice: FieldChoice = useCallback((name, value) => {
    setDraft((current) => withField(current, name, value));
  }, []);
  const onFlag: FlagChange = useCallback((name, on) => {
    setDraft((current) => ({ ...current, [name]: on }));
  }, []);
  const rowActions = useRowActions(setDraft, rows);
  const onChannel = useCallback(
    (id: string, on: boolean) => {
      setDraft((current) => withChannel(current, options.channels, id, on));
    },
    [options.channels]
  );
  const onLocation = useCallback((id: string, on: boolean) => {
    setDraft((current) => withLocation(current, id, on));
  }, []);
  const onDependency = useCallback((id: string, on: boolean) => {
    setDraft((current) => withDependency(current, id, on));
  }, []);
  const onEvent = useCallback((kind: MonitorEventKind, on: boolean) => {
    setDraft((current) => withEvent(current, kind, on));
  }, []);

  // Whatever the reason, a refused save or test opens Advanced on the field it is about.
  const form = useRef<HTMLFormElement>(null);
  useFocusRefused(form, line.kind === "failed" ? line : undefined);
  useFocusRefused(form, testing.kind === "refused" ? testing : undefined);

  const onSubmit = useCallback(
    (event: SubmitEvent<HTMLFormElement>) => {
      event.preventDefault();
      setMarked(true);
      if (!parsed.ok) {
        report({ draft, kind: "failed", reason: "invalid" });
        return;
      }
      if (!report({ draft, kind: "pending" })) {
        return;
      }
      save(parsed.input, { renewHeartbeatUrl: draft.renewHeartbeatUrl }).then(
        (result) => {
          if (tookOut(result, parsed.input)) {
            return;
          }
          if (result?.ok) {
            report({ draft, kind: "saved" });
            onSaved(result.monitor);
            return;
          }
          setRefused({ errors: refusedIn(result), parsed });
          report({
            draft,
            kind: "failed",
            reason: result?.reason ?? "unavailable",
          });
        },
        (thrown: unknown) =>
          report({
            draft,
            kind: "failed",
            reason: refusedBy(thrown).reason,
          })
      );
    },
    [draft, onSaved, parsed, report, save, tookOut]
  );

  const onTest = useCallback(() => {
    setMarked(true);
    if (!parsed.ok) {
      setTesting({ kind: "refused", reason: "invalid" });
      return;
    }
    const { input } = parsed;
    setTesting({ kind: "running" });
    test(input).then(
      (result) => {
        if (!result) {
          setTesting({ kind: "refused", reason: "unavailable" });
        } else if (tookOut(result, input)) {
          setTesting({ kind: "idle" });
        } else if (result.ok) {
          const assertions =
            input.config.type === "http" ? input.config.assertions : [];
          setTesting({
            assertions,
            checkType: input.config.type,
            kind: "done",
            test: result.test,
          });
        } else {
          setRefused({ errors: refusedIn(result), parsed });
          setTesting({ kind: "refused", reason: result.reason });
        }
      },
      (thrown: unknown) =>
        setTesting({ kind: "refused", reason: refusedBy(thrown).reason })
    );
  }, [parsed, test, tookOut]);

  const changed = changedGroups(draft);
  // A save to another address removes the stored credentials the install key cannot open.
  const dropsCredentials =
    credentialsUnreadable && draft.type === "http" && !keptIn(draft).headers;
  const sections: SectionProps = {
    certificate: knownCertificate(certificate, draft, start),
    draft,
    errors,
    onChoice,
    onField,
    onFlag,
  };
  const footer = (
    <SaveFooter
      fresh={!monitor}
      refusals={saveRefusals}
      slot="save-monitor"
      view={saving}
    >
      {/* Back where the edit started, the monitor's page; a new one goes back to the list. */}
      {monitor ? (
        <Link
          className={buttonVariants({ variant: "outline" })}
          data-slot="cancel-monitor"
          params={{ id: monitor.id }}
          to="/admin/monitors/$id"
        >
          {t("app_cancel")}
        </Link>
      ) : (
        <Link
          className={buttonVariants({ variant: "outline" })}
          data-slot="cancel-monitor"
          to={listPath}
        >
          {t("app_cancel")}
        </Link>
      )}
    </SaveFooter>
  );
  return (
    <Page
      parent={
        monitor
          ? { label: monitor.name, to: `${listPath}/${monitor.id}` }
          : { label: t("monitor_list_title"), to: listPath }
      }
      title={t(monitor ? "monitor_edit_title" : "monitor_new_title")}
    >
      {monitor?.managed && release ? (
        <ManagedNote release={release} source={monitor.managed.source} />
      ) : null}
      <UnreadableNotice
        credentials={credentials}
        monitor={monitor ?? original?.monitor}
      />
      {original?.hadCredentials ? (
        <Alert data-slot="credentials-not-copied" variant="warning">
          <TriangleAlertIcon />
          <AlertDescription>
            {t(
              isDatabaseCheckType(original.monitor.config.type)
                ? "monitor_copy_connection_url"
                : "monitor_copy_credentials"
            )}
          </AlertDescription>
        </Alert>
      ) : null}
      <form
        className={cn("grid items-start gap-6", formWithPanel)}
        data-slot="monitor-form"
        id={formId}
        method="post"
        noValidate
        onSubmit={onSubmit}
        ref={form}
      >
        <LockedFields
          className="flex min-w-0 flex-col gap-6"
          locked={monitor?.managed !== undefined}
        >
          <FirstScreen
            {...sections}
            listContainers={listContainers}
            onBadEndpoint={onBadEndpoint}
            onChannel={onChannel}
            options={options}
          />
          <Advanced
            changed={changed.map((group) =>
              t(
                group === "check"
                  ? checkTypeLabels[draft.type]
                  : groupTitles[group]
              )
            )}
            footer={footer}
            // A copy's sign-in, or one the install key cannot open, is typed again: a database's on the first screen, any other inside.
            holds={
              changed.length > 0 ||
              ((credentialsUnreadable || original?.hadCredentials === true) &&
                !isDatabaseCheckType(draft.type))
            }
            warning={
              dropsCredentials ? t("monitor_credentials_dropped") : undefined
            }
          >
            {advancedGroups.map((group) => (
              <GroupFields
                {...sections}
                {...rowActions}
                dropsCredentials={dropsCredentials}
                group={group}
                key={group}
                onDependency={onDependency}
                onEvent={onEvent}
                onLocation={onLocation}
                options={options}
              />
            ))}
          </Advanced>
        </LockedFields>
        {isCalled(draft.type) ? (
          <HeartbeatPanel
            clock={clock}
            heartbeat={heartbeat}
            kind={draft.type}
            locked={monitor?.managed !== undefined}
            onFlag={onFlag}
            renew={draft.renewHeartbeatUrl}
          />
        ) : (
          <TestPanel onRun={onTest} state={testing} />
        )}
      </form>
    </Page>
  );
}

/** Says which file manages the monitor, in place of a save, and lets it go. */
function ManagedNote({
  release,
  source,
}: {
  readonly release: () => Promise<SaveResult | undefined>;
  readonly source: string;
}): ReactNode {
  const { t } = useMessages();
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<MessageId | "idle" | "pending">("idle");
  const ask = useCallback(() => setOpen(true), []);
  const confirm = useCallback(async () => {
    setState("pending");
    const result = await release().catch(() => undefined);
    // Released, the page reads the monitor again and this note goes with it.
    setState(result?.ok ? "idle" : actionWords(result?.reason));
  }, [release]);
  return (
    <Alert data-slot="monitor-managed">
      <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
        <span>{t("monitor_managed", { source })}</span>
        <Button
          data-slot="release-monitor"
          onClick={ask}
          size="sm"
          type="button"
          variant="outline"
        >
          {t("monitor_release")}
        </Button>
      </AlertDescription>
      <AlertDialog onOpenChange={setOpen} open={open}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("monitor_release_title")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("monitor_release_description")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {state === "idle" || state === "pending" ? null : (
            <FieldError>{t(state)}</FieldError>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel>{t("app_cancel")}</AlertDialogCancel>
            <Button
              data-slot="release-monitor-confirm"
              disabled={state === "pending"}
              onClick={confirm}
              type="button"
            >
              {t("monitor_release")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Alert>
  );
}

/** One group under Advanced; nothing where the check type or the install has no use for it. */
export function GroupFields({
  dropsCredentials,
  group,
  onDependency,
  onEvent,
  onLocation,
  options,
  ...props
}: SectionProps &
  RowActions & {
    readonly dropsCredentials: boolean;
    readonly group: AdvancedGroupName;
    readonly onDependency: (id: string, on: boolean) => void;
    readonly onEvent: (kind: MonitorEventKind, on: boolean) => void;
    readonly onLocation: (id: string, on: boolean) => void;
    readonly options: MonitorFormOptions;
  }): ReactNode {
  const { draft, errors, onField, onFlag } = props;
  const http = draft.type === "http";
  switch (group) {
    case "successRules":
      return http ? <SuccessRuleSection {...props} /> : null;
    case "request":
      return http ? (
        <RequestSection {...props} dropsCredentials={dropsCredentials} />
      ) : null;
    case "certificates":
      return http ? <TlsSection {...props} /> : null;
    case "capture":
      return http ? <CaptureSection {...props} /> : null;
    case "check":
      return <CheckOptions {...props} />;
    case "schedule":
      return isCalled(draft.type) ? null : <ScheduleSection {...props} />;
    case "locations":
      return (
        <LocationsSection
          {...props}
          onLocation={onLocation}
          probes={options.probes}
        />
      );
    case "notifications":
      return (
        <NotificationsSection
          draft={draft}
          errors={errors}
          onEvent={onEvent}
          onField={onField}
          onFlag={onFlag}
        />
      );
    case "dependsOn":
      return (
        <DependsOnSection
          errors={errors}
          linked={draft.dependsOn}
          monitors={options.monitors}
          onLink={onDependency}
        />
      );
    case "organization":
      return <OrganizationSection {...props} options={options} />;
    default:
      return group satisfies never;
  }
}

/** Adding and removing assertion and header rows; a new row gets a key no other row had. */
function useRowActions(
  setDraft: (update: (draft: MonitorDraft) => MonitorDraft) => void,
  rows: { current: number }
): RowActions {
  const onAddAssertion = useCallback(() => {
    rows.current += 1;
    const key = `n${rows.current}`;
    setDraft((draft) => ({
      ...draft,
      assertions: [...draft.assertions, newAssertion("status", key)],
    }));
  }, [rows, setDraft]);
  const onRemoveAssertion = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      const index = indexOf(event);
      setDraft((draft) => ({
        ...draft,
        assertions: draft.assertions.filter((_, at) => at !== index),
      }));
    },
    [setDraft]
  );
  return { onAddAssertion, onRemoveAssertion, ...useHeaderRows(setDraft) };
}

/** What a first monitor is wrong without: its name, what it checks and how often, and who is told. */
export function FirstScreen({
  listContainers,
  onBadEndpoint,
  onChannel,
  options,
  ...props
}: SectionProps & {
  readonly listContainers: ListContainers;
  readonly onBadEndpoint: () => void;
  readonly onChannel: (id: string, on: boolean) => void;
  readonly options: MonitorFormOptions;
}): ReactNode {
  const { t } = useMessages();
  const { draft, errors, onChoice, onField } = props;
  return (
    <Card data-slot="monitor-basics">
      <CardContent className="flex flex-col gap-5">
        <TextField
          dir="auto"
          errors={errors}
          label={t("monitor_field_name")}
          name="name"
          onField={onField}
          path="name"
          value={draft.name}
        />
        <CheckTypeField onChoice={onChoice} type={draft.type} />
        <DocsLink
          name={t(checkTypeLabels[draft.type])}
          page={checkTypeDocs[draft.type]}
        />
        <Target
          {...props}
          listContainers={listContainers}
          onBadEndpoint={onBadEndpoint}
        />
        <When {...props} />
        <ChannelChoices
          channels={options.channels}
          draft={draft}
          onChannel={onChannel}
        />
      </CardContent>
    </Card>
  );
}

/** What says when the monitor is checked: a heartbeat's schedule, an external alert's alerting tool, or an interval. */
function When(props: SectionProps): ReactNode {
  if (props.draft.type === "heartbeat") {
    return <HeartbeatSchedule {...props} />;
  }
  if (props.draft.type === "webhook") {
    return <WebhookTarget {...props} />;
  }
  return <IntervalField {...props} />;
}

/** What the check reaches, by its type. */
function Target({
  draft,
  errors,
  listContainers,
  onBadEndpoint,
  onChoice,
  onField,
  onFlag,
}: SectionProps & {
  readonly listContainers: ListContainers;
  readonly onBadEndpoint: () => void;
}): ReactNode {
  const { t } = useMessages();
  const common = { errors, onField, variant: "token" } as const;
  switch (draft.type) {
    case "heartbeat":
    case "webhook":
      // A heartbeat or external alert monitor reaches nothing: it is called.
      return null;
    case "postgres":
    case "mysql":
    case "redis":
    case "mongodb":
      return <DatabaseTarget draft={draft} errors={errors} onField={onField} />;
    case "docker":
      return (
        <DockerTarget
          draft={draft}
          errors={errors}
          listContainers={listContainers}
          onBadEndpoint={onBadEndpoint}
          onChoice={onChoice}
          onField={onField}
        />
      );
    case "grpc":
      return (
        <GrpcTarget
          draft={draft}
          errors={errors}
          onField={onField}
          onFlag={onFlag}
        />
      );
    case "udp":
      return (
        <>
          <SocketFields
            draft={draft}
            errors={errors}
            onField={onField}
            placeholder="sip.example.com"
          />
          <SendField draft={draft} errors={errors} onField={onField} />
        </>
      );
    case "websocket":
      return (
        <TextField
          {...common}
          label={t("monitor_field_url")}
          name="wsUrl"
          path="config.url"
          placeholder="wss://example.com/socket"
          value={draft.wsUrl}
        />
      );
    case "tcp":
      return (
        <>
          <SocketFields
            draft={draft}
            errors={errors}
            onField={onField}
            placeholder="db.example.com"
          />
          <TlsField draft={draft} onField={onField} />
        </>
      );
    case "dns":
      return (
        <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_10rem]">
          <TextField
            {...common}
            label={t("monitor_field_dns_name")}
            name="dnsName"
            path="config.name"
            placeholder="example.com"
            value={draft.dnsName}
          />
          <Field>
            <FieldLabel htmlFor="recordType">
              {t("monitor_field_record_type")}
            </FieldLabel>
            <NativeSelect
              className="w-full"
              id="recordType"
              name="recordType"
              onChange={onField}
              value={draft.recordType}
            >
              {dnsRecordTypes.map((type) => (
                <NativeSelectOption key={type} value={type}>
                  {type}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
        </div>
      );
    default:
      return (
        <TextField
          {...common}
          label={t("monitor_field_url")}
          name="url"
          path="config.url"
          placeholder="https://example.com/health"
          value={draft.url}
        />
      );
  }
}

/** How a connection URL is written for each database, the password inside it. */
const connectionUrlExamples = {
  mysql: "mysql://user:password@db.example.com:3306/app?sslmode=require",
  postgres: "postgres://user:password@db.example.com:5432/app",
  redis: "redis://:password@cache.example.com:6379/0",
  mongodb: "mongodb://user:password@db.example.com:27017/admin",
} as const;

/** The monitors this one depends on, none when no other exists; a choice of too many is refused here with the limit. */
export function DependsOnSection({
  errors,
  linked,
  monitors,
  onLink,
}: {
  readonly errors: FieldErrors;
  readonly linked: readonly string[];
  readonly monitors: MonitorFormOptions["monitors"];
  readonly onLink: (monitorId: string, linked: boolean) => void;
}): ReactNode {
  const { t } = useMessages();
  if (monitors.length === 0) {
    return null;
  }
  return (
    <AdvancedGroup title={t("monitor_section_depends_on")}>
      <FieldDescription>
        {t("monitor_section_depends_on_hint")}
      </FieldDescription>
      <MonitorChoices
        linked={linked}
        monitors={monitors.map((other) => ({
          ...other,
          paused: false,
          state: undefined,
        }))}
        onLink={onLink}
        problem={<Problem errors={errors} path="dependsOn" />}
      />
    </AdvancedGroup>
  );
}

/** A database monitor's connection URL, written once and never shown again. */
export function DatabaseTarget({
  draft,
  errors,
  onField,
}: Pick<SectionProps, "draft" | "errors" | "onField">): ReactNode {
  const { t } = useMessages();
  if (!isDatabaseCheckType(draft.type)) {
    return null;
  }
  const { type } = draft;
  return (
    <TextField
      autoComplete="off"
      dir="ltr"
      errors={errors}
      // MySQL 8 signs in only over TLS by default, so its URL asks for it.
      hint={
        type === "mysql"
          ? `${t("monitor_field_connection_url_hint")} ${t("monitor_field_connection_url_mysql_hint")}`
          : t("monitor_field_connection_url_hint")
      }
      label={t("monitor_field_connection_url")}
      name="connectionUrl"
      onField={onField}
      path="credentials.url"
      placeholder={
        draft.storedUrlType === type
          ? t("monitor_url_kept")
          : connectionUrlExamples[type]
      }
      type="password"
      value={draft.connectionUrl}
    />
  );
}

function IntervalField({ draft, errors, onField }: SectionProps): ReactNode {
  const { locale, t } = useMessages();
  // A stored interval the list does not offer stays offered, so an edit never changes it silently.
  const intervals = intervalChoicesMs.includes(draft.intervalMs)
    ? intervalChoicesMs
    : [...intervalChoicesMs, draft.intervalMs].sort((a, b) => a - b);
  return (
    <Field>
      <FieldLabel htmlFor="intervalMs">
        {t("monitor_field_interval")}
      </FieldLabel>
      <NativeSelect
        className="w-full sm:w-56"
        id="intervalMs"
        name="intervalMs"
        onChange={onField}
        value={String(draft.intervalMs)}
      >
        {intervals.map((ms) => (
          <NativeSelectOption key={ms} value={String(ms)}>
            {intervalLabel(locale, ms)}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      <Problem errors={errors} path="intervalMs" />
    </Field>
  );
}

/** How long an attempt waits, how many failures make it down, and when a slow one is degraded. */
function ScheduleSection({ draft, errors, onField }: SectionProps): ReactNode {
  const { t } = useMessages();
  return (
    <AdvancedGroup title={t("monitor_section_schedule")}>
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          errors={errors}
          inputMode="numeric"
          label={t("monitor_field_timeout")}
          name="timeoutSeconds"
          onField={onField}
          path="timeoutMs"
          unit={t("monitor_unit_seconds")}
          value={draft.timeoutSeconds}
        />
        <TextField
          errors={errors}
          inputMode="numeric"
          label={t("monitor_field_retries")}
          name="retries"
          onField={onField}
          path="retries"
          value={draft.retries}
        />
      </div>
      <TextField
        errors={errors}
        hint={t("monitor_field_degraded_hint")}
        inputMode="numeric"
        label={t("monitor_field_degraded")}
        name="degradedMs"
        onField={onField}
        path="degradedMs"
        unit={t("monitor_unit_ms")}
        value={draft.degradedMs}
      />
    </AdvancedGroup>
  );
}

function OrganizationSection({
  draft,
  errors,
  onChoice,
  onField,
  onFlag,
  options,
}: SectionProps & { readonly options: MonitorFormOptions }): ReactNode {
  const { locale, t } = useMessages();
  const defaultDays = String(options.retentionDefaultDays);
  const changeRetention: FieldChoice = useCallback(
    (_, chosen) => {
      const own = chosen === "custom";
      onFlag("ownRetention", own);
      // The monitor's own retention starts from the install default when nothing was typed yet.
      if (own && draft.retentionDays === "") {
        onChoice("retentionDays", defaultDays);
      }
    },
    [defaultDays, draft.retentionDays, onChoice, onFlag]
  );
  const retentionChoices = [
    {
      label: t("monitor_retention_default", {
        days: formatUnit(locale, options.retentionDefaultDays, "day", "long"),
      }),
      value: "default",
    },
    { label: t("monitor_retention_custom"), value: "custom" },
  ];
  return (
    <AdvancedGroup title={t("monitor_section_organization")}>
      <Field>
        <FieldLabel htmlFor="description">
          {t("monitor_field_description")}
        </FieldLabel>
        <Textarea
          aria-invalid={errors.description ? true : undefined}
          dir="auto"
          id="description"
          name="description"
          onChange={onField}
          value={draft.description}
        />
        <FieldDescription>
          {t("monitor_field_description_hint")}
        </FieldDescription>
        <Problem errors={errors} path="description" />
      </Field>
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          dir="auto"
          errors={errors}
          label={t("monitor_field_group")}
          list="monitor-groups"
          name="group"
          onField={onField}
          path="group"
          value={draft.group}
        />
        <TextField
          dir="auto"
          errors={errors}
          hint={t("monitor_field_tags_hint")}
          label={t("monitor_field_tags")}
          name="tags"
          onField={onField}
          path="tags"
          value={draft.tags}
        />
      </div>
      <datalist id="monitor-groups">
        {options.groups.map((group) => (
          <option key={group} value={group} />
        ))}
      </datalist>
      <TagChoices onChoice={onChoice} tags={options.tags} typed={draft.tags} />
      <ChoiceField
        choices={retentionChoices}
        label={t("monitor_field_retention")}
        name="retention"
        onChoice={changeRetention}
        value={draft.ownRetention ? "custom" : "default"}
      />
      {draft.ownRetention ? (
        <TextField
          errors={errors}
          inputMode="numeric"
          label={t("monitor_field_retention")}
          name="retentionDays"
          onField={onField}
          path="retentionDays"
          unit={t("monitor_unit_days")}
          value={draft.retentionDays}
        />
      ) : null}
    </AdvancedGroup>
  );
}

/** The tags other monitors carry, as switches that add or drop the name in the tags field. */
function TagChoices({
  onChoice,
  tags,
  typed,
}: {
  readonly onChoice: FieldChoice;
  readonly tags: readonly string[];
  readonly typed: string;
}): ReactNode {
  const chosen = new Set(tagsOf(typed));
  const toggle = useCallback(
    (event: MouseEvent<HTMLButtonElement>) => {
      const tag = event.currentTarget.dataset.tag ?? "";
      const current = tagsOf(typed);
      const next = current.includes(tag)
        ? current.filter((name) => name !== tag)
        : [...current, tag];
      onChoice("tags", next.join(", "));
    },
    [onChoice, typed]
  );
  if (tags.length === 0) {
    return null;
  }
  return (
    <div className="flex flex-wrap gap-2" data-slot="tag-choices">
      {tags.map((tag) => (
        <Button
          aria-pressed={chosen.has(tag)}
          data-tag={tag}
          key={tag}
          onClick={toggle}
          size="sm"
          type="button"
          variant={chosen.has(tag) ? "secondary" : "outline"}
        >
          {tag}
        </Button>
      ))}
    </div>
  );
}

/** What a check of each type may be asked beside its target: the group under Advanced named after the type. */
import type { ReactNode } from "react";
import { AdvancedGroup } from "@/admin/shell/advanced.tsx";
import { useMessages } from "@/shared/i18n/react.tsx";
import {
  defaultQueries,
  isDatabaseCheckType,
} from "@/shared/schemas/monitor.ts";
import { Field, FieldDescription, FieldLabel } from "@/shared/ui/field.tsx";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/shared/ui/native-select.tsx";
import { Textarea } from "@/shared/ui/textarea.tsx";
import { checkTypeLabels } from "./check-parts.tsx";
import { DockerOptions } from "./docker-parts.tsx";
import { responseCodeChoices } from "./draft.ts";
import {
  FlagField,
  Problem,
  type SectionProps,
  TextField,
} from "./form-parts.tsx";
import { GrpcOptions } from "./grpc-parts.tsx";
import { HeartbeatLimits } from "./heartbeat-parts.tsx";
import type { RowActions } from "./http-sections.tsx";
import { DomainExpiryField, IpVersionField } from "./target-options.tsx";
import { TlsOptions } from "./tls-parts.tsx";
import { UdpOptions } from "./udp-parts.tsx";
import { RequiredHeaders } from "./webhook-parts.tsx";

/** The type's own group; none for HTTP, whose options fill groups of their own. */
export function CheckOptions(props: SectionProps & RowActions): ReactNode {
  const { t } = useMessages();
  const { type } = props.draft;
  if (type === "http") {
    return null;
  }
  return (
    <AdvancedGroup title={t(checkTypeLabels[type])}>
      <OptionsOf {...props} />
    </AdvancedGroup>
  );
}

function OptionsOf(props: SectionProps & RowActions): ReactNode {
  const { draft, onFlag } = props;
  switch (draft.type) {
    case "docker":
      return <DockerOptions {...props} />;
    case "heartbeat":
      return <HeartbeatLimits {...props} />;
    case "webhook":
      return <RequiredHeaders {...props} />;
    case "udp":
      return <UdpOptions {...props} />;
    case "websocket":
      return <WebSocketOptions {...props} />;
    case "grpc":
      return <GrpcOptions {...props} />;
    case "tls":
      return <TlsOptions {...props} />;
    case "dns":
      return (
        <>
          <DnsOptions {...props} />
          <DomainExpiryField draft={draft} onFlag={onFlag} />
        </>
      );
    case "tcp":
      return (
        <>
          <TcpExchange {...props} />
          <IpVersionField {...props} />
          <DomainExpiryField draft={draft} onFlag={onFlag} />
        </>
      );
    default:
      return <DatabaseOptions {...props} />;
  }
}

/** What a TCP monitor says over its connection and looks for in the reply. */
function TcpExchange({
  draft,
  errors,
  onField,
  onFlag,
}: Pick<SectionProps, "draft" | "errors" | "onField" | "onFlag">): ReactNode {
  const { t } = useMessages();
  const common = { errors, onField, variant: "token" } as const;
  return (
    <>
      <FlagField
        checked={draft.tls}
        label={t("monitor_field_tls")}
        name="tls"
        onFlag={onFlag}
      />
      <div className="grid gap-4 sm:grid-cols-2">
        <TextField
          {...common}
          hint={t("monitor_field_send_hint")}
          label={t("monitor_field_send")}
          name="send"
          path="config.send"
          value={draft.send}
        />
        <TextField
          {...common}
          label={t("monitor_field_reply_contains")}
          name="replyContains"
          path="config.replyContains"
          value={draft.replyContains}
        />
      </div>
    </>
  );
}

function WebSocketOptions({
  draft,
  errors,
  onField,
}: Pick<SectionProps, "draft" | "errors" | "onField">): ReactNode {
  const { t } = useMessages();
  const common = { errors, onField, variant: "token" } as const;
  return (
    <>
      <TextField
        {...common}
        hint={t("monitor_field_websocket_message_hint")}
        label={t("monitor_field_websocket_message")}
        name="wsMessage"
        path="config.message"
        value={draft.wsMessage}
      />
      <TextField
        {...common}
        hint={t("monitor_field_websocket_expected_hint")}
        label={t("monitor_field_expected")}
        name="wsExpected"
        path="config.expected"
        value={draft.wsExpected}
      />
    </>
  );
}

function DnsOptions({
  draft,
  errors,
  onField,
}: Pick<SectionProps, "draft" | "errors" | "onField">): ReactNode {
  const { t } = useMessages();
  const common = { errors, onField, variant: "token" } as const;
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field>
          <FieldLabel htmlFor="responseCode">
            {t("monitor_field_response_code")}
          </FieldLabel>
          <NativeSelect
            className="w-full"
            id="responseCode"
            name="responseCode"
            onChange={onField}
            value={draft.responseCode}
          >
            {responseCodeChoices.map((code) => (
              <NativeSelectOption key={code} value={code}>
                {code}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
        {draft.responseCode === "NOERROR" ? (
          <TextField
            {...common}
            hint={t("monitor_field_expected_hint")}
            label={t("monitor_field_expected")}
            name="expected"
            path="config.expected"
            value={draft.expected}
          />
        ) : null}
      </div>
      <TextField
        {...common}
        hint={t("monitor_field_resolver_hint")}
        label={t("monitor_field_resolver")}
        name="resolver"
        path="config.resolver"
        placeholder="192.0.2.53"
        value={draft.resolver}
      />
    </>
  );
}

/** A database monitor's query, and the value the query must answer. */
export function DatabaseOptions({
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
    <>
      <Field>
        <FieldLabel htmlFor="query">
          {t(
            type === "redis" || type === "mongodb"
              ? "monitor_field_command"
              : "monitor_field_query"
          )}
        </FieldLabel>
        <Textarea
          aria-invalid={errors["config.query"] ? true : undefined}
          className="min-h-16 font-mono"
          dir="ltr"
          id="query"
          name="query"
          onChange={onField}
          placeholder={defaultQueries[type]}
          spellCheck={false}
          value={draft.query}
        />
        <FieldDescription>
          {t(
            type === "mongodb"
              ? "monitor_field_command_mongodb_hint"
              : "monitor_field_query_hint"
          )}
        </FieldDescription>
        <Problem errors={errors} path="config.query" />
      </Field>
      <TextField
        errors={errors}
        hint={t("monitor_field_answer_expected_hint")}
        label={t("monitor_field_expected")}
        name="answerExpected"
        onField={onField}
        path="config.expected"
        value={draft.answerExpected}
        variant="token"
      />
    </>
  );
}

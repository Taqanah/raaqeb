/**
 * The fields the check types over a socket share: the host and port, and
 * what the check sends and expects back.
 */
import type { ReactNode } from "react";
import { useMessages } from "@/shared/i18n/react.tsx";
import { Field, FieldLabel } from "@/shared/ui/field.tsx";
import { Textarea } from "@/shared/ui/textarea.tsx";
import { Problem, type SectionProps, TextField } from "./form-parts.tsx";

type FieldsProps = Pick<SectionProps, "draft" | "errors" | "onField">;

export function SocketFields({
  draft,
  errors,
  onField,
  placeholder,
}: FieldsProps & { readonly placeholder: string }): ReactNode {
  const { t } = useMessages();
  const common = { errors, onField, variant: "token" } as const;
  return (
    <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_8rem]">
      <TextField
        {...common}
        label={t("monitor_field_host")}
        name="host"
        path="config.host"
        placeholder={placeholder}
        value={draft.host}
      />
      <TextField
        {...common}
        inputMode="numeric"
        label={t("monitor_field_port")}
        name="port"
        path="config.port"
        value={draft.port}
      />
    </div>
  );
}

/** What the check sends once connected. */
export function SendField({ draft, errors, onField }: FieldsProps): ReactNode {
  const { t } = useMessages();
  const sent = {
    label: t("monitor_field_send"),
    name: "send",
    path: "config.send",
    value: draft.send,
  };
  return draft.type === "websocket" ? (
    // A message goes as typed, with no escapes, so its line breaks need a field that keeps them.
    <Field>
      <FieldLabel htmlFor={sent.name}>{sent.label}</FieldLabel>
      <Textarea
        aria-invalid={errors[sent.path] ? true : undefined}
        className="font-mono"
        dir="ltr"
        id={sent.name}
        name={sent.name}
        onChange={onField}
        spellCheck={false}
        value={sent.value}
      />
      <Problem errors={errors} path={sent.path} />
    </Field>
  ) : (
    <TextField
      {...sent}
      errors={errors}
      hint={t("monitor_field_send_hint")}
      onField={onField}
      variant="token"
    />
  );
}

/** What the reply must contain; without it, any reply will do. */
export function ReplyField({ draft, errors, onField }: FieldsProps): ReactNode {
  const { t } = useMessages();
  const unjudged = draft.send !== "" && draft.expected.trim() === "";
  return (
    <TextField
      errors={errors}
      hint={unjudged ? t("monitor_field_reply_expected_hint") : undefined}
      label={t("monitor_field_expected")}
      name="expected"
      onField={onField}
      path="config.expected"
      value={draft.expected}
      variant="token"
    />
  );
}

export function ExchangeFields(props: FieldsProps): ReactNode {
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <SendField {...props} />
      <ReplyField {...props} />
    </div>
  );
}

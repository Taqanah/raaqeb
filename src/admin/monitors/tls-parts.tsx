/**
 * What the form asks of a TLS connection: how a TCP monitor starts it and
 * whether it trusts any issuer, and the warning before the certificate
 * expires, which an HTTPS monitor has too.
 */
import type { ReactNode } from "react";
import { useMessages } from "@/shared/i18n/react.tsx";
import { Field, FieldDescription, FieldLabel } from "@/shared/ui/field.tsx";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/shared/ui/native-select.tsx";
import {
  expiryHintOf,
  type TlsChoice,
  tlsChoiceOf,
  tlsChoices,
} from "./draft.ts";
import { FlagField, type SectionProps, TextField } from "./form-parts.tsx";

type FieldsProps = Pick<
  SectionProps,
  "certificate" | "draft" | "errors" | "onField" | "onFlag"
>;

/** A TCP monitor's one TLS choice. It stands on the first screen: without it a certificate is never looked at. */
export function TlsField({
  draft,
  onField,
}: Pick<FieldsProps, "draft" | "onField">): ReactNode {
  const { t } = useMessages();
  const label = (choice: TlsChoice) => {
    if (choice === "none" || choice === "direct") {
      return t(choice === "none" ? "monitor_tls_none" : "monitor_tls_direct");
    }
    return t("monitor_tls_starttls", { protocol: choice.toUpperCase() });
  };
  return (
    <Field>
      <FieldLabel htmlFor="tls">{t("monitor_field_tls")}</FieldLabel>
      <NativeSelect
        className="w-full"
        id="tls"
        name="tls"
        onChange={onField}
        value={tlsChoiceOf(draft)}
      >
        {tlsChoices.map((choice) => (
          <NativeSelectOption key={choice} value={choice}>
            {label(choice)}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      {draft.tls ? (
        <FieldDescription>{t("monitor_field_tls_hint")}</FieldDescription>
      ) : null}
    </Field>
  );
}

/** What follows from a TCP monitor's TLS; nothing without it. */
export function TlsOptions(props: FieldsProps): ReactNode {
  const { t } = useMessages();
  const { draft, onFlag } = props;
  return draft.tls ? (
    <>
      <ExpiryFields {...props} available />
      <FlagField
        checked={draft.trustAnyIssuer}
        hint={t("monitor_field_trust_any_issuer_hint")}
        label={t("monitor_field_trust_any_issuer")}
        name="trustAnyIssuer"
        onFlag={onFlag}
      />
    </>
  ) : null;
}

/** The warning before the certificate expires and its days, with when it will go; greyed, and saying why, while the address has no certificate. */
export function ExpiryFields({
  available,
  certificate,
  draft,
  errors,
  onField,
  onFlag,
}: FieldsProps & { readonly available: boolean }): ReactNode {
  const { locale, t } = useMessages();
  const on = available && draft.tlsExpiry;
  const hint = expiryHintOf(draft, certificate, locale);
  return (
    <>
      <FlagField
        checked={on}
        disabled={!available}
        hint={available ? undefined : t("monitor_field_tls_expiry_hint")}
        label={t("monitor_field_tls_expiry")}
        name="tlsExpiry"
        onFlag={onFlag}
      />
      {on ? (
        <TextField
          className="max-w-36"
          errors={errors}
          hint={hint && t(hint.id, { time: hint.time })}
          inputMode="numeric"
          label={t("monitor_field_tls_expiry_days")}
          name="tlsExpiryDays"
          onField={onField}
          path="config.tlsExpiryDays"
          unit={t("monitor_unit_days")}
          value={draft.tlsExpiryDays}
        />
      ) : null}
    </>
  );
}

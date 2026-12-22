/**
 * A TLS monitor's options in the form: the protocol
 * asked to upgrade a plain connection first, the days before expiry that
 * warn, and whether any issuer is trusted.
 */
import type { ReactNode } from "react";
import { useMessages } from "@/shared/i18n/react.tsx";
import { startTlsProtocols } from "@/shared/schemas/monitor.ts";
import { Field, FieldDescription, FieldLabel } from "@/shared/ui/field.tsx";
import { Input } from "@/shared/ui/input.tsx";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/shared/ui/native-select.tsx";
import { FlagField, Problem, type SectionProps } from "./form-parts.tsx";

export function TlsOptions({
  draft,
  errors,
  onField,
  onFlag,
}: Pick<SectionProps, "draft" | "errors" | "onField" | "onFlag">): ReactNode {
  const { t } = useMessages();
  return (
    <>
      <Field>
        <FieldLabel htmlFor="startTls">
          {t("monitor_field_starttls")}
        </FieldLabel>
        <NativeSelect
          className="w-full"
          id="startTls"
          name="startTls"
          onChange={onField}
          value={draft.startTls}
        >
          <NativeSelectOption value="none">
            {t("monitor_field_starttls_none")}
          </NativeSelectOption>
          {startTlsProtocols.map((protocol) => (
            <NativeSelectOption key={protocol} value={protocol}>
              {protocol.toUpperCase()}
            </NativeSelectOption>
          ))}
        </NativeSelect>
        <FieldDescription>{t("monitor_field_starttls_hint")}</FieldDescription>
      </Field>
      <Field>
        <FieldLabel htmlFor="tlsExpiryDays">
          {t("monitor_field_tls_expiry")}
        </FieldLabel>
        <Input
          aria-invalid={errors["config.tlsExpiryDays"] ? true : undefined}
          className="max-w-36"
          id="tlsExpiryDays"
          inputMode="numeric"
          name="tlsExpiryDays"
          onChange={onField}
          unit={t("monitor_unit_days")}
          value={draft.tlsExpiryDays}
        />
        <Problem errors={errors} path="config.tlsExpiryDays" />
      </Field>
      <FlagField
        checked={draft.trustAnyIssuer}
        hint={t("monitor_field_trust_any_issuer_hint")}
        label={t("monitor_field_trust_any_issuer")}
        name="trustAnyIssuer"
        onFlag={onFlag}
      />
    </>
  );
}

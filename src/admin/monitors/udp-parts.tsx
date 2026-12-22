/**
 * A UDP monitor's target in the form: the host and port, the payload the
 * check sends, whether it is written as text or as hex bytes, and the
 * value the reply must contain.
 */
import type { ReactNode } from "react";
import { useMessages } from "@/shared/i18n/react.tsx";
import { ChoiceField, type SectionProps, TextField } from "./form-parts.tsx";

export function UdpTarget({
  draft,
  errors,
  onChoice,
  onField,
}: Pick<SectionProps, "draft" | "errors" | "onChoice" | "onField">): ReactNode {
  const { t } = useMessages();
  const common = { errors, onField, variant: "token" } as const;
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-[minmax(0,1fr)_8rem]">
        <TextField
          {...common}
          label={t("monitor_field_host")}
          name="host"
          path="config.host"
          placeholder="ntp.example.com"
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
      <ChoiceField
        choices={[
          { label: t("monitor_field_udp_encoding_text"), value: "text" },
          { label: t("monitor_field_udp_encoding_hex"), value: "hex" },
        ]}
        label={t("monitor_field_udp_encoding")}
        name="udpEncoding"
        onChoice={onChoice}
        value={draft.udpEncoding}
      />
      <TextField
        {...common}
        hint={
          draft.udpEncoding === "hex"
            ? t("monitor_field_udp_payload_hex_hint")
            : undefined
        }
        label={t("monitor_field_udp_payload")}
        name="udpPayload"
        path="config.payload"
        value={draft.udpPayload}
      />
    </>
  );
}

/** What the reply must contain; without it, any reply will do. */
export function UdpOptions({
  draft,
  errors,
  onField,
}: Pick<SectionProps, "draft" | "errors" | "onField">): ReactNode {
  const { t } = useMessages();
  return (
    <TextField
      errors={errors}
      hint={t("monitor_field_expected_hint")}
      label={t("monitor_field_expected")}
      name="udpExpected"
      onField={onField}
      path="config.expected"
      value={draft.udpExpected}
      variant="token"
    />
  );
}

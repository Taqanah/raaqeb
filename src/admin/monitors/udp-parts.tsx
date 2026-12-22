/** A UDP monitor's fields: the host, the port and the payload, and under Advanced how it is written and what the reply must contain. */
import type { ReactNode } from "react";
import { useMessages } from "@/shared/i18n/react.tsx";
import { ChoiceField, type SectionProps, TextField } from "./form-parts.tsx";

export function UdpTarget({
  draft,
  errors,
  onField,
}: Pick<SectionProps, "draft" | "errors" | "onField">): ReactNode {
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
          placeholder="sip.example.com"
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

/** How the payload and the expected value are written, and what the reply must contain; without it, any reply will do. */
export function UdpOptions({
  draft,
  errors,
  onChoice,
  onField,
}: Pick<SectionProps, "draft" | "errors" | "onChoice" | "onField">): ReactNode {
  const { t } = useMessages();
  return (
    <>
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
        errors={errors}
        hint={t("monitor_field_expected_hint")}
        label={t("monitor_field_expected")}
        name="udpExpected"
        onField={onField}
        path="config.expected"
        value={draft.udpExpected}
        variant="token"
      />
    </>
  );
}

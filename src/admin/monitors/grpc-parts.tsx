/**
 * A gRPC monitor's target in the form: the host and port, whether the
 * connection is TLS, and the service whose health is asked for.
 */
import type { ReactNode } from "react";
import { useMessages } from "@/shared/i18n/react.tsx";
import { FlagField, type SectionProps, TextField } from "./form-parts.tsx";

export function GrpcTarget({
  draft,
  errors,
  onField,
  onFlag,
}: Pick<SectionProps, "draft" | "errors" | "onField" | "onFlag">): ReactNode {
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
          placeholder="api.example.com"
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
      <FlagField
        checked={draft.grpcTls}
        hint={t("monitor_field_grpc_tls_hint")}
        label={t("monitor_field_grpc_tls")}
        name="grpcTls"
        onFlag={onFlag}
      />
    </>
  );
}

export function GrpcOptions({
  draft,
  errors,
  onField,
}: Pick<SectionProps, "draft" | "errors" | "onField">): ReactNode {
  const { t } = useMessages();
  const common = { errors, onField, variant: "token" } as const;
  return (
    <TextField
      {...common}
      hint={t("monitor_field_grpc_service_hint")}
      label={t("monitor_field_grpc_service")}
      name="grpcService"
      path="config.service"
      placeholder="shop.v1.Orders"
      value={draft.grpcService}
    />
  );
}

/**
 * A gRPC monitor's target in the form: the host and port, whether the
 * connection is TLS, and the service whose health is asked for.
 */
import type { ReactNode } from "react";
import { useMessages } from "@/shared/i18n/react.tsx";
import { FlagField, type SectionProps, TextField } from "./form-parts.tsx";
import { SocketFields } from "./socket-parts.tsx";

export function GrpcTarget({
  draft,
  errors,
  onField,
  onFlag,
}: Pick<SectionProps, "draft" | "errors" | "onField" | "onFlag">): ReactNode {
  const { t } = useMessages();
  return (
    <>
      <SocketFields
        draft={draft}
        errors={errors}
        onField={onField}
        placeholder="api.example.com"
      />
      <FlagField
        checked={draft.tls}
        label={t("monitor_field_tls")}
        name="tls"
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

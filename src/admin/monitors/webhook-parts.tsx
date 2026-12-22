/**
 * An external alert monitor's part of the form: the alerting tool, whose choice fills the paths and values
 * an alert's state is read with, those fields under "other", and the headers a call must carry.
 */
import type { ReactNode } from "react";
import type { MessageId } from "@/shared/i18n/messages.ts";
import { useMessages } from "@/shared/i18n/react.tsx";
import { type WebhookTool, webhookTools } from "./draft.ts";
import { ChoiceField, type SectionProps, TextField } from "./form-parts.tsx";
import { Headers, type RowActions } from "./http-sections.tsx";

const toolLabels: Readonly<Record<WebhookTool, MessageId>> = {
  alertmanager: "monitor_webhook_tool_alertmanager",
  axiom: "monitor_webhook_tool_axiom",
  grafana: "monitor_webhook_tool_grafana",
  other: "monitor_webhook_tool_other",
};

export function WebhookTarget({
  draft,
  errors,
  onChoice,
  onField,
}: SectionProps): ReactNode {
  const { t } = useMessages();
  const common = { errors, onField, variant: "token" } as const;
  return (
    <>
      <ChoiceField
        choices={webhookTools.map((tool) => ({
          label: t(toolLabels[tool]),
          value: tool,
        }))}
        className="max-sm:grid max-sm:grid-cols-2"
        label={t("monitor_section_webhook")}
        name="webhookTool"
        onChoice={onChoice}
        value={draft.webhookTool}
      />
      {draft.webhookTool === "other" ? (
        <>
          <TextField
            {...common}
            label={t("monitor_field_state_path")}
            name="statePath"
            path="config.statePath"
            placeholder="status"
            value={draft.statePath}
          />
          <div className="grid items-start gap-4 sm:grid-cols-2">
            <TextField
              {...common}
              hint={t("monitor_field_state_values_hint")}
              label={t("monitor_field_down_values")}
              name="downValues"
              path="config.downValues"
              placeholder="firing"
              value={draft.downValues}
            />
            <TextField
              {...common}
              label={t("monitor_field_up_values")}
              name="upValues"
              path="config.upValues"
              placeholder="resolved"
              value={draft.upValues}
            />
          </div>
          <TextField
            {...common}
            label={t("monitor_field_message_paths")}
            name="messagePaths"
            optional
            path="config.messagePaths"
            placeholder="title, description"
            value={draft.messagePaths}
          />
          <TextField
            {...common}
            hint={t("monitor_field_key_path_hint")}
            label={t("monitor_field_key_path")}
            name="keyPath"
            optional
            path="config.keyPath"
            placeholder="id"
            value={draft.keyPath}
          />
        </>
      ) : null}
    </>
  );
}

export function RequiredHeaders({
  draft,
  errors,
  onAddHeader,
  onField,
  onRemoveHeader,
}: SectionProps &
  Pick<RowActions, "onAddHeader" | "onRemoveHeader">): ReactNode {
  const { t } = useMessages();
  return (
    <Headers
      draft={draft}
      errors={errors}
      hint="monitor_field_required_headers_hint"
      kept={t("monitor_secret_kept")}
      label="monitor_field_required_headers"
      onAddHeader={onAddHeader}
      onField={onField}
      onRemoveHeader={onRemoveHeader}
    />
  );
}

/**
 * The outgoing heartbeat's URL on the general page. A secret: typed, never
 * shown again; empty, the stored one stays, and the button beside it forgets
 * it with the next save.
 */
import type { ChangeEvent, ReactNode } from "react";
import { useMessages } from "@/shared/i18n/react.tsx";
import { Button } from "@/shared/ui/button.tsx";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@/shared/ui/field.tsx";
import { Input } from "@/shared/ui/input.tsx";

export function OutgoingHeartbeatField({
  onForget,
  onTyped,
  refused,
  stored,
  value,
}: {
  readonly onForget: () => void;
  readonly onTyped: (event: ChangeEvent<HTMLInputElement>) => void;
  /** The typed value is no http or https address. */
  readonly refused: boolean;
  /** One is stored and not about to be forgotten. */
  readonly stored: boolean;
  readonly value: string;
}): ReactNode {
  const { t } = useMessages();
  return (
    <Field>
      <FieldLabel htmlFor="outgoingHeartbeat">
        {t("setting_outgoing_heartbeat")}
      </FieldLabel>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Input
          aria-invalid={refused ? true : undefined}
          autoComplete="off"
          id="outgoingHeartbeat"
          name="outgoingHeartbeat"
          onChange={onTyped}
          placeholder={stored ? t("monitor_secret_kept") : undefined}
          type="password"
          value={value}
        />
        {stored ? (
          <Button
            className="self-start"
            data-slot="forget-outgoing-heartbeat"
            onClick={onForget}
            type="button"
            variant="outline"
          >
            {t("setting_outgoing_heartbeat_stop")}
          </Button>
        ) : null}
      </div>
      <FieldDescription>
        {t("setting_outgoing_heartbeat_hint")}
      </FieldDescription>
      {refused ? (
        <FieldError data-error-for="outgoingHeartbeat">
          {t("monitor_error_url")}
        </FieldError>
      ) : null}
    </Field>
  );
}

import { type ReactNode, useCallback } from "react";
import { TimeField } from "@/admin/maintenance/time-field.tsx";
import { fieldTime } from "@/shared/i18n/field-time.ts";
import type { TimeOptions } from "@/shared/i18n/format.ts";
import { useMessages } from "@/shared/i18n/react.tsx";
import { Checkbox } from "@/shared/ui/checkbox.tsx";
import { Field, FieldError, FieldLabel } from "@/shared/ui/field.tsx";

export function BeganField({
  clock,
  error,
  latest,
  onBegan,
  over,
  value,
}: {
  readonly clock: TimeOptions;
  readonly error: string | undefined;
  /** The latest it may be, which it starts from: now for a new incident, the first update's time for a stored one. */
  readonly latest: () => number;
  readonly onBegan: (began: string | undefined) => void;
  /** Whether the incident was published already resolved, so its start is never left out. */
  readonly over: boolean;
  /** The field's text in the operator's zone (field-time.ts); nothing while the checkbox is off. */
  readonly value: string | undefined;
}): ReactNode {
  const { t } = useMessages();
  const onEarlier = useCallback(
    (earlier: boolean) =>
      onBegan(earlier ? fieldTime(latest(), clock.timeZone) : undefined),
    [clock.timeZone, latest, onBegan]
  );
  const onTime = useCallback(
    (_: string, began: string) => onBegan(began),
    [onBegan]
  );
  return (
    <div className="flex flex-col gap-3">
      {over ? null : (
        <Field>
          <Field className="w-auto" orientation="horizontal">
            <Checkbox
              aria-invalid={error && value === undefined ? true : undefined}
              checked={value !== undefined}
              data-slot="incident-began-earlier"
              id="began-earlier"
              onCheckedChange={onEarlier}
            />
            <FieldLabel htmlFor="began-earlier">
              {t("incident_field_began_earlier")}
            </FieldLabel>
          </Field>
          {error && value === undefined ? (
            <FieldError>{error}</FieldError>
          ) : null}
        </Field>
      )}
      {value === undefined ? null : (
        <TimeField
          clock={clock}
          error={error}
          label={t("incident_field_began")}
          name="began"
          // The Hijri years offered start at this one's, and a start may lie in the year before.
          now={Date.parse(value) - 366 * 86_400_000}
          onChange={onTime}
          value={value}
        />
      )}
    </div>
  );
}

/** The options on a target that several check types share. */
import type { ReactNode } from "react";
import { useMessages } from "@/shared/i18n/react.tsx";
import { Field, FieldDescription, FieldLabel } from "@/shared/ui/field.tsx";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/shared/ui/native-select.tsx";
import { ipVersionChoices, registrationHostOf } from "./draft.ts";
import { FlagField, type SectionProps } from "./form-parts.tsx";

/** The domain expiry option under the target it reads: greyed, and saying why, while the target is not a name a registry holds. */
export function DomainExpiryField({
  draft,
  onFlag,
}: Pick<SectionProps, "draft" | "onFlag">): ReactNode {
  const { t } = useMessages();
  const registered = registrationHostOf(draft) !== undefined;
  return (
    <FlagField
      checked={registered && draft.domainExpiry}
      disabled={!registered}
      hint={t(
        registered
          ? "monitor_field_domain_expiry_hint"
          : "monitor_field_domain_expiry_disabled"
      )}
      label={t("monitor_field_domain_expiry")}
      name="domainExpiry"
      onFlag={onFlag}
    />
  );
}

/** The IP version the check keeps to when the target is a name. */
export function IpVersionField({
  draft,
  onField,
}: Pick<SectionProps, "draft" | "onField">): ReactNode {
  const { t } = useMessages();
  return (
    <Field>
      <FieldLabel htmlFor="ipVersion">
        {t("monitor_field_ip_version")}
      </FieldLabel>
      <NativeSelect
        className="w-full sm:w-56"
        id="ipVersion"
        name="ipVersion"
        onChange={onField}
        value={draft.ipVersion}
      >
        {ipVersionChoices.map((version) => (
          <NativeSelectOption key={version} value={version}>
            {version === "auto"
              ? t("monitor_field_ip_version_auto")
              : `IPv${version}`}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      {draft.type === "http" && draft.ipVersion !== "auto" ? (
        <FieldDescription>
          {t("monitor_field_ip_version_hint")}
        </FieldDescription>
      ) : null}
    </Field>
  );
}

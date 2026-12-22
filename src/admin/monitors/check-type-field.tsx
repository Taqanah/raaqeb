/** The check type's picker: each type under its group with what it says of its target, found by name or by what engineers call it. */
import { type ReactNode, useCallback, useMemo } from "react";
import { SearchPicker } from "@/admin/shell/search-picker.tsx";
import { useMessages } from "@/shared/i18n/react.tsx";
import type { CheckType } from "@/shared/schemas/monitor.ts";
import { Field, FieldLabel } from "@/shared/ui/field.tsx";
import { checkTypeLabels } from "./check-parts.tsx";
import {
  type CheckTypeGroup,
  checkTypeGroups,
  checkTypeLeads,
  matchesCheckType,
} from "./check-types.ts";
import type { FieldChoice } from "./form-parts.tsx";

const groupOrder = [
  "web",
  "network",
  "data",
  "called",
] as const satisfies readonly CheckTypeGroup[];

interface TypeOption {
  readonly group: string;
  readonly label: string;
  readonly lead: string;
  readonly value: CheckType;
}

export function CheckTypeField({
  onChoice,
  type,
}: {
  readonly onChoice: FieldChoice;
  readonly type: CheckType;
}): ReactNode {
  const { t } = useMessages();
  const groups = useMemo(
    () =>
      groupOrder.map((group) => {
        const label = t(`monitor_type_group_${group}`);
        return {
          items: checkTypeGroups[group].map(
            (value): TypeOption => ({
              group: label,
              label: t(checkTypeLabels[value]),
              lead: t(checkTypeLeads[value]),
              value,
            })
          ),
          label,
        };
      }),
    [t]
  );
  const chosen = groups
    .flatMap((group) => group.items)
    .find((option) => option.value === type);
  const choose = useCallback(
    (option: TypeOption) => onChoice("type", option.value),
    [onChoice]
  );
  return (
    <Field>
      <FieldLabel id="type-label">{t("monitor_field_check_type")}</FieldLabel>
      <SearchPicker
        chosen={chosen}
        empty={t("monitor_type_empty")}
        groups={groups}
        labelledBy="type-label"
        matches={matchesOption}
        name="type"
        onChoose={choose}
        row={typeRow}
        rowClassName="grid-cols-[1rem_1fr]"
        search={t("monitor_type_search")}
        slot="check-type"
      >
        <span className="truncate font-medium">{chosen?.label}</span>
      </SearchPicker>
    </Field>
  );
}

function matchesOption(
  { group, label, lead, value }: TypeOption,
  query: string
): boolean {
  return matchesCheckType(value, [label, lead, group], query);
}

function typeRow({ label, lead }: TypeOption): ReactNode {
  return (
    <span className="col-start-2 flex min-w-0 flex-col">
      <span className="font-medium">{label}</span>
      <span className="text-muted-foreground text-xs">{lead}</span>
    </span>
  );
}

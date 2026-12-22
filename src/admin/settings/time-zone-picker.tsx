/**
 * The searchable picker over the zones, each worded in the operator's language. The form submits
 * the IANA name under `name`; the account page's "as the install" submits nothing.
 */
import { type ReactNode, useCallback, useMemo, useState } from "react";
import {
  type PickerGroup,
  SearchPicker,
} from "@/admin/shell/search-picker.tsx";
import { useMessages } from "@/shared/i18n/react.tsx";
import {
  listedZones,
  matchesZone,
  type ZoneOption,
  zoneOption,
  zoneOptions,
} from "./zones.ts";

export interface TimeZonePickerProps {
  readonly defaultValue: string;
  /** "As the install", with the zone it follows; only the account page offers it. */
  readonly follow?: { readonly label: string; readonly zone: string };
  readonly labelledBy: string;
  readonly name: string;
  readonly onZone?: (zone: string) => void;
  /** The zones listed first: the install's and the server's. */
  readonly suggested: readonly string[];
  readonly zones: readonly string[];
}

export function TimeZonePicker({
  defaultValue,
  follow,
  labelledBy,
  name,
  onZone,
  suggested,
  zones,
}: TimeZonePickerProps): ReactNode {
  const { locale, t } = useMessages();
  // Offsets are read once, when the field mounts; a clock change while it is open is not worth a re-read.
  const [now] = useState(() => Date.now());
  // Kept from the mount: a form that hands its choice back as the default would drop the stored zone from the list.
  const [stored] = useState(defaultValue);
  const all = useMemo(
    () => zoneOptions(listedZones(zones, stored), locale, now),
    [locale, now, stored, zones]
  );
  const followOption = useMemo<ZoneOption | undefined>(() => {
    if (!follow) {
      return;
    }
    const followed = zoneOption(follow.zone, locale, now);
    return {
      ...followed,
      city: follow.label,
      label: `${follow.label}: ${followed.label}`,
      value: "",
    };
  }, [follow, locale, now]);
  const groups = useMemo<PickerGroup<ZoneOption>[]>(() => {
    const first = [
      ...(followOption ? [followOption] : []),
      ...all.filter((option) => suggested.includes(option.value)),
    ];
    return [
      { items: first, label: t("setting_zone_suggested") },
      { items: all, label: t("setting_zone_all") },
    ];
  }, [all, followOption, suggested, t]);
  // The zone's name is kept, not its option, so its words follow the language the page is shown in.
  const [chosenZone, setChosenZone] = useState(stored);
  const chosen =
    (chosenZone === "" ? followOption : undefined) ??
    all.find((option) => option.value === chosenZone);
  const choose = useCallback(
    (option: ZoneOption) => {
      setChosenZone(option.value);
      onZone?.(option.value);
    },
    [onZone]
  );
  return (
    <SearchPicker
      chosen={chosen}
      empty={t("setting_zone_empty")}
      groups={groups}
      labelledBy={labelledBy}
      matches={filterZone}
      name={name}
      onChoose={choose}
      row={zoneRow}
      rowClassName="grid-cols-[1rem_auto_1fr_auto]"
      search={t("setting_zone_search")}
      slot="time-zone"
    >
      <span className="flex min-w-0 flex-1 items-baseline gap-2">
        <span className="truncate font-medium">
          {chosen?.city ?? chosen?.label}
        </span>
        {chosen?.region ? (
          <span className="truncate text-muted-foreground max-sm:hidden">
            {chosen.region}
          </span>
        ) : null}
      </span>
      <span className="shrink-0 text-muted-foreground text-xs tabular-nums">
        {chosen?.offset}
      </span>
    </SearchPicker>
  );
}

/** A zone's row: its city, its region and its offset. */
function zoneRow(option: ZoneOption): ReactNode {
  return (
    <>
      <span className="col-start-2 font-medium">
        {option.city ?? option.label}
      </span>
      <span className="truncate text-muted-foreground text-xs">
        {option.city ? option.region : ""}
      </span>
      <span className="text-muted-foreground text-xs tabular-nums">
        {option.offset}
      </span>
    </>
  );
}

function filterZone(option: ZoneOption, query: string): boolean {
  return option.value === "" ? query.trim() === "" : matchesZone(option, query);
}

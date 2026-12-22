/**
 * The one searchable picker: Base UI's combobox under a one-line field that shows the choice and
 * opens a search over the options in their groups. The form submits the chosen option's value
 * under `name`.
 */
import { Combobox } from "@base-ui/react/combobox";
import { type ReactNode, useCallback, useId } from "react";
import { cn } from "@/shared/ui/cn.ts";
import { useFieldDescribedBy } from "@/shared/ui/field.tsx";
import { CheckIcon, ChevronDownIcon } from "@/shared/ui/icons.tsx";

export interface PickerOption {
  /** Its words, which a screen reader hears. */
  readonly label: string;
  readonly value: string;
}

export interface PickerGroup<Option extends PickerOption> {
  readonly items: readonly Option[];
  readonly label: string;
}

export interface SearchPickerProps<Option extends PickerOption> {
  /** The choice as the closed field shows it, or the words that ask for one. */
  readonly children: ReactNode;
  readonly chosen: Option | undefined;
  /** What the list says when the search finds nothing. */
  readonly empty: string;
  readonly groups: readonly PickerGroup<Option>[];
  /** Marks the field refused. */
  readonly invalid?: boolean;
  readonly labelledBy: string;
  readonly matches: (option: Option, query: string) => boolean;
  readonly name: string;
  readonly onChoose: (option: Option) => void;
  /** An option's row: its cells, after the mark of the chosen one. */
  readonly row: (option: Option) => ReactNode;
  /** The row's columns, the first of them the mark's. */
  readonly rowClassName: string;
  readonly search: string;
  /** The start of the field's `data-slot`, which ends in `-picker`, and of the search's, which ends in `-search`. */
  readonly slot: string;
}

export function SearchPicker<Option extends PickerOption>({
  children,
  chosen,
  empty,
  groups,
  invalid = false,
  labelledBy,
  matches,
  name,
  onChoose,
  row,
  rowClassName,
  search,
  slot,
}: SearchPickerProps<Option>): ReactNode {
  const id = useId();
  const describedBy = useFieldDescribedBy();
  const change = useCallback(
    (option: Option | null) => {
      if (option) {
        onChoose(option);
      }
    },
    [onChoose]
  );
  return (
    <Combobox.Root<Option>
      // The first match is highlighted, so a search and Enter choose it.
      autoHighlight
      filter={matches}
      isItemEqualToValue={sameOption}
      items={groups}
      itemToStringLabel={labelOf}
      itemToStringValue={submittedOf}
      name={name}
      onValueChange={change}
      value={chosen ?? null}
    >
      <Combobox.Trigger
        aria-describedby={describedBy}
        aria-invalid={invalid ? true : undefined}
        // Named by its label and by what is chosen in it.
        aria-labelledby={`${labelledBy} ${id}`}
        className="flex h-control w-full items-center justify-between gap-3 rounded-lg border border-input bg-background px-3 text-start text-sm transition-[border-color,box-shadow] hover:border-border-strong focus-visible:border-ring disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-status-down aria-invalid:ring-4 aria-invalid:ring-status-down/15"
        data-slot={`${slot}-picker`}
        id={id}
      >
        {children}
        <ChevronDownIcon className="size-icon shrink-0 text-muted-foreground" />
      </Combobox.Trigger>
      <Combobox.Portal>
        <Combobox.Positioner align="start" className="z-50" sideOffset={4}>
          <Combobox.Popup
            aria-labelledby={labelledBy}
            className="w-[var(--anchor-width)] max-w-[var(--available-width)] origin-[var(--transform-origin)] overflow-hidden rounded-lg bg-popover text-popover-foreground shadow-md ring-(--rim) ring-1 transition-[scale,opacity] duration-100 data-ending-style:scale-95 data-starting-style:scale-95 data-ending-style:opacity-0 data-starting-style:opacity-0"
          >
            <Combobox.Input
              aria-label={search}
              className="h-control w-full border-b bg-transparent px-3 text-sm outline-none placeholder:text-muted-foreground"
              data-slot={`${slot}-search`}
              placeholder={search}
            />
            <Combobox.Empty className="px-3 py-6 text-center text-muted-foreground text-sm empty:hidden">
              {empty}
            </Combobox.Empty>
            <Combobox.List className="max-h-[min(22rem,var(--available-height))] overflow-auto overscroll-contain p-1 outline-none empty:hidden">
              {(group: PickerGroup<Option>) =>
                group.items.length === 0 ? null : (
                  <Combobox.Group
                    className="py-1"
                    items={group.items}
                    key={group.label}
                  >
                    <Combobox.GroupLabel className="px-2 py-1 text-muted-foreground text-xs">
                      {group.label}
                    </Combobox.GroupLabel>
                    <Combobox.Collection>
                      {(option: Option) => (
                        <Combobox.Item
                          className={cn(
                            "grid cursor-default select-none items-baseline gap-2 rounded-md px-2 py-1.5 text-sm outline-none data-highlighted:bg-accent",
                            rowClassName
                          )}
                          data-value={option.value}
                          key={option.value}
                          value={option}
                        >
                          <Combobox.ItemIndicator className="self-center text-action [&_svg]:size-icon-sm">
                            <CheckIcon />
                          </Combobox.ItemIndicator>
                          {row(option)}
                        </Combobox.Item>
                      )}
                    </Combobox.Collection>
                  </Combobox.Group>
                )
              }
            </Combobox.List>
          </Combobox.Popup>
        </Combobox.Positioner>
      </Combobox.Portal>
    </Combobox.Root>
  );
}

function sameOption(a: PickerOption, b: PickerOption): boolean {
  return a.value === b.value;
}

function labelOf(option: PickerOption): string {
  return option.label;
}

function submittedOf(option: PickerOption): string {
  return option.value;
}

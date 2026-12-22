/**
 * A form's save, on every create, edit and settings form: the line on
 * the start side follows the last outcome (unsaved changes, saved, a refusal
 * worded through the catalog) in one live region that stays in the page;
 * Save on the end side rests while there is nothing to save or a save runs.
 * Resting, it stays focusable and dimmed, with the reason for a screen reader
 * only: the dimmed button explains itself, so no visible line sits under it.
 */
import { useHydrated } from "@tanstack/react-router";
import {
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { joinNames } from "@/shared/i18n/format.ts";
import type { MessageId } from "@/shared/i18n/messages.ts";
import { useMessages } from "@/shared/i18n/react.tsx";
import { Button } from "@/shared/ui/button.tsx";
import { type Refused, type Stop, Stopped } from "@/shared/ui/held-page.ts";
import { CheckIcon, ExternalLinkIcon, LoaderIcon } from "@/shared/ui/icons.tsx";
import { FormFooter } from "./page.tsx";
import type { SaveLine as Line, SaveView } from "./save-flow.ts";

export interface SaveLineProps<Refusal extends string> {
  readonly line: Line<Refusal>;
  readonly refusals: Readonly<Record<Refusal, MessageId>>;
  /** The words of a save that went through. */
  readonly saved?: MessageId;
}

/** The refusals that send the operator to the fields the form marks. */
const pointing: ReadonlySet<MessageId> = new Set([
  "app_form_invalid",
  "setting_invalid",
]);

/** What a refusal says, by the form's own words; a stopped call keeps what stopped it, and one that failed says `failed`, which names no cause. */
export function wordsOf<Refusal extends string>(
  words: Readonly<Record<Refusal, MessageId>>,
  reason: Refusal | Refused["reason"],
  failed: MessageId = "app_save_failed"
): MessageId | Stopped {
  if (reason instanceof Stopped) {
    return reason;
  }
  return reason === "failed" ? failed : words[reason];
}

export interface RefusalWordsProps<Said = MessageId | Stopped> {
  readonly id: Said;
  readonly values?: Record<string, unknown>;
}

/** A refusal's words, or why the call was stopped before it could leave the page. */
export function RefusalWords({ id, values }: RefusalWordsProps): ReactNode {
  return id instanceof Stopped ? (
    <StopWords stop={id.stop} />
  ) : (
    <OwnWords id={id} values={values} />
  );
}

const stopWords: Readonly<Record<Stop, MessageId>> = {
  database: "app_stopped_database",
  role: "app_stopped_role",
  second_step: "app_stopped_second_step",
  signed_out: "app_stopped_signed_out",
  unanswered: "app_stopped_unanswered",
  updated: "app_stopped_updated",
};

/** Where the operator can mend it, in a tab beside this one: both share the session. */
const ways: Partial<Record<Stop, { href: string; words: MessageId }>> = {
  second_step: {
    href: "/admin/settings/sign-in",
    words: "app_stopped_second_step_link",
  },
  signed_out: { href: "/sign-in", words: "app_stopped_sign_in_link" },
  unanswered: { href: "/sign-in", words: "app_stopped_sign_in_link" },
};

const way =
  "inline-flex items-center gap-1 underline underline-offset-4 [&_svg]:size-3.5";
const reload = () => window.location.reload();

/** What stopped the call and the way on. Inside the live region, so a screen reader hears both together. */
function StopWords({ stop }: { readonly stop: Stop }): ReactNode {
  const { t } = useMessages();
  const elsewhere = ways[stop];
  return (
    <span data-stop={stop}>
      {t(stopWords[stop])}
      {elsewhere ? (
        <>
          {" "}
          <a
            className={way}
            href={elsewhere.href}
            rel="noreferrer"
            target="_blank"
          >
            {t(elsewhere.words)}
            <ExternalLinkIcon />
          </a>
        </>
      ) : null}
      {stop === "updated" ? (
        <>
          {" "}
          <button className={way} onClick={reload} type="button">
            {t("app_stopped_reload")}
          </button>
        </>
      ) : null}
    </span>
  );
}

/** One that points at marked fields says so plainly when the form marks none. */
function OwnWords({ id, values }: RefusalWordsProps<MessageId>): ReactNode {
  const { t } = useMessages();
  const words = useRef<HTMLSpanElement>(null);
  const [unmarked, setUnmarked] = useState(false);
  // The marks are the form's own, drawn in the same render as these words.
  useLayoutEffect(() => {
    const form = words.current?.closest("form");
    setUnmarked(
      pointing.has(id) &&
        form?.querySelector("[aria-invalid=true], [data-slot=field-error]") ===
          null
    );
  }, [id]);
  return (
    <span ref={words}>{unmarked ? t("app_form_refused") : t(id, values)}</span>
  );
}

/** The outcome line; present while empty, so what it says next is announced. */
export function SaveLine<Refusal extends string>({
  line,
  refusals,
  saved = "app_saved",
}: SaveLineProps<Refusal>): ReactNode {
  const { locale, t } = useMessages();
  return (
    <output
      aria-live="polite"
      className="flex min-w-0 items-center gap-1.5 text-sm"
      data-reason={
        line.kind === "failed" && !(line.reason instanceof Stopped)
          ? line.reason
          : undefined
      }
      data-slot="save-outcome"
      data-state={line.kind}
    >
      {line.kind === "unsaved" ? (
        <>
          <span
            aria-hidden="true"
            className="size-2 shrink-0 rounded-full bg-status-degraded"
          />
          <span className="text-muted-foreground">{t("app_unsaved")}</span>
        </>
      ) : null}
      {line.kind === "saved" ? (
        <>
          <CheckIcon className="size-4 shrink-0 text-action" />
          <span className="text-muted-foreground">{t(saved)}</span>
        </>
      ) : null}
      {line.kind === "failed" ? (
        <span className="text-destructive-text">
          {line.deleted ? (
            t("app_choice_deleted", {
              names: joinNames(locale, line.deleted),
            })
          ) : (
            <RefusalWords id={wordsOf(refusals, line.reason)} />
          )}
        </span>
      ) : null}
    </output>
  );
}

export interface SaveButtonProps<Refusal extends string> {
  /** The form cannot save for a reason said above it (an incident with no component to affect). */
  readonly disabled?: boolean;
  /** A new record: with nothing typed there is nothing to save yet, rather than no changes. */
  readonly fresh?: boolean;
  readonly label?: string;
  readonly pendingLabel?: string;
  /** The save may send something to people outside the admin, so the shortcut never presses it. */
  readonly publishes?: boolean;
  /** The button's `data-slot`, which the browser tests press. */
  readonly slot?: string;
  readonly view: SaveView<Refusal>;
}

/** Hands the form what was typed before it hydrated: React keeps such text on screen without a change event, and its next render would wipe it. */
async function adoptTyped(
  form: HTMLFormElement | null | undefined
): Promise<void> {
  // A file cannot be set, and a checkbox or a radio holds no text.
  const typed = [
    ...(form?.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
      "input:not([type=checkbox], [type=file], [type=radio]), textarea"
    ) ?? []),
  ]
    .map((field) => {
      const text = field.value;
      field.value = field.defaultValue;
      return { field, text };
    })
    // Compared as the field reads back: a browser rewrites a line ending or a colour's spelling, which nobody typed.
    .filter(({ field, text }) => field.value !== text);
  for (const { field, text } of typed) {
    // Past the setter React puts on the field itself, or it would see no change to report.
    Reflect.set(Object.getPrototypeOf(field), "value", text, field);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    // biome-ignore lint/performance/noAwaitInLoops: React renders between two events, since a handler builds on the values of the last render
    await Promise.resolve();
  }
}

/** Save itself, which Ctrl or Cmd+S presses through an empty `data-save`; a resting press does nothing, Enter in a field included. */
export function SaveButton<Refusal extends string>({
  disabled = false,
  fresh = false,
  label,
  pendingLabel,
  publishes = false,
  slot,
  view,
}: SaveButtonProps<Refusal>): ReactNode {
  const { t } = useMessages();
  const id = useId();
  // Before hydration Enter in a field would post the form natively and come back empty; only a button that is disabled for real stops it.
  const hydrated = useHydrated();
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    adoptTyped(button.current?.form).catch(() => undefined);
  }, []);
  const unchanged = !(view.changed || view.pending || disabled);
  let words: ReactNode = label ?? t("app_save");
  if (view.pending) {
    words = (
      <>
        <LoaderIcon className="motion-safe:animate-spin" />
        {pendingLabel ?? t("app_saving")}
      </>
    );
  }
  return (
    <>
      <Button
        aria-describedby={unchanged ? id : undefined}
        data-save={publishes ? "publishes" : ""}
        data-slot={slot}
        disabled={disabled || !hydrated || !view.canSave}
        focusableWhenDisabled={hydrated}
        ref={button}
        type="submit"
      >
        {words}
      </Button>
      {unchanged ? (
        <span className="sr-only" id={id}>
          {t(fresh ? "app_nothing_to_save" : "app_no_changes")}
        </span>
      ) : null}
    </>
  );
}

export type SaveFooterProps<Refusal extends string> = SaveButtonProps<Refusal> &
  Omit<SaveLineProps<Refusal>, "line"> & {
    /** Cancel, or anything else before Save. */
    readonly children?: ReactNode;
  };

/** A form's last card's footer with its save: the line, then the form's other buttons and Save. */
export function SaveFooter<Refusal extends string>({
  children,
  refusals,
  saved,
  ...button
}: SaveFooterProps<Refusal>): ReactNode {
  return (
    <FormFooter
      outcome={
        <SaveLine line={button.view.line} refusals={refusals} saved={saved} />
      }
    >
      {children}
      <SaveButton {...button} />
    </FormFooter>
  );
}

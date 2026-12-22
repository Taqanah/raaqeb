/**
 * Content in the admin (CONTEXT.md "Content"): what the operator reads of it, and the field that
 * writes it, whose optional locales wait behind a button until they hold text. The install
 * language, which install-wide content requires, comes from the admin layout.
 */
import {
  type ChangeEvent,
  createContext,
  Fragment,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useId,
  useState,
} from "react";
import { nameSeparator } from "@/shared/i18n/format.ts";
import {
  defaultLocale,
  directionOf,
  type Locale,
  locales,
} from "@/shared/i18n/locale.ts";
import { useMessages } from "@/shared/i18n/react.tsx";
import {
  type Content,
  type ContentDraft,
  contentIn,
} from "@/shared/schemas/content.ts";
import { Button } from "@/shared/ui/button.tsx";
import { cn } from "@/shared/ui/cn.ts";
import { FieldDescription, FieldError } from "@/shared/ui/field.tsx";
import { PlusIcon } from "@/shared/ui/icons.tsx";
import { Input } from "@/shared/ui/input.tsx";
import { Label } from "@/shared/ui/label.tsx";
import { localeNames } from "@/shared/ui/locale-switcher.tsx";
import { Textarea } from "@/shared/ui/textarea.tsx";

const InstallLanguage = createContext<Locale>(defaultLocale);

/** Gives every admin page the install language; the admin layout wraps them in it. */
export function InstallLanguageProvider({
  children,
  value,
}: {
  readonly children: ReactNode;
  readonly value: Locale;
}): ReactNode {
  return <InstallLanguage value={value}>{children}</InstallLanguage>;
}

/** The install language, whose text install-wide content requires. */
export function useInstallLanguage(): Locale {
  return useContext(InstallLanguage);
}

/** Reads content as the operator does: their language's text, else the install language's, else the locale that has some. */
export function useContentIn(): (content: Content | undefined) => string {
  const { locale } = useMessages();
  const install = useInstallLanguage();
  return (content) => contentIn(content, locale, install);
}

/** One piece of content as the operator reads it, isolated from the text around it; a `bdi` takes the text's own direction, so a `truncate` given here cuts it at its end. */
export function ContentText({
  className,
  content,
}: {
  readonly className?: string;
  readonly content: Content | undefined;
}): ReactNode {
  return <bdi className={className}>{useContentIn()(content)}</bdi>;
}

/** Several pieces of content as one list in the page's language ("A, B, C"), each isolated in its own direction. */
export function ContentList({
  contents,
}: {
  readonly contents: readonly Content[];
}): ReactNode {
  const { locale } = useMessages();
  const text = useContentIn();
  // The list never reorders, so a place is an identity.
  return contents.map((each, place) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: a list's items keep their order
    <Fragment key={place}>
      {place > 0 && nameSeparator[locale]}
      <bdi>{text(each)}</bdi>
    </Fragment>
  ));
}

const markWords = {
  optional: "app_optional",
  required: "app_required",
} as const;

/** What every content input shares: the content as typed, the rule it is held to and the change it reports. */
interface ContentInputProps {
  /** The inputs' ids and names are this with each locale after a dash. */
  readonly id: string;
  /** Whether each locale stands alone with none required, as a status name does. */
  readonly independent?: boolean;
  /** The most characters each locale's text may hold. */
  readonly max: number;
  readonly onChange: (value: ContentDraft) => void;
  /** Whether the content may be left empty in every locale. */
  readonly optional?: boolean;
  /** The locale whose text a save requires, shown first; optional content needs it once any locale holds text. */
  readonly required: Locale;
  readonly value: ContentDraft;
}

/** The locales in the order a form shows them, the required one first, each with whether its input breaks the rule and how it is marked: required where the field itself must be filled, optional where the locale stands aside or the field may stay empty. */
function inputsOf({
  independent = false,
  max,
  optional = false,
  required,
  value,
}: ContentInputProps): {
  readonly breaks: boolean;
  readonly locale: Locale;
  readonly mark: "optional" | "required" | undefined;
}[] {
  const written = locales.some((each) => value[each].trim() !== "");
  return [required, ...locales.filter((each) => each !== required)].map(
    (locale) => {
      const text = value[locale].trim();
      const needed = locale === required && !independent;
      const missing = needed && text === "" && (written || !optional);
      let mark: "optional" | "required" | undefined;
      if (!needed || (optional && !written)) {
        mark = "optional";
      } else if (!optional) {
        mark = "required";
      }
      return { breaks: text.length > max || missing, locale, mark };
    }
  );
}

/** The change handler of a group of inputs named `<id>-<locale>`. */
function useOnText({ id, onChange, value }: ContentInputProps) {
  return useCallback(
    (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      const locale = locales.find(
        (each) => event.currentTarget.name === `${id}-${each}`
      );
      if (locale) {
        onChange({ ...value, [locale]: event.currentTarget.value });
      }
    },
    [id, onChange, value]
  );
}

/** Which locales' inputs show: the required one, and each other from when it holds text or the operator adds it. One shown so stays, or it would leave under the operator who empties it. */
function useFolded({ id, required, value }: ContentInputProps): {
  readonly add: (locale: Locale) => void;
  readonly folded: readonly Locale[];
} {
  const [kept, setKept] = useState<readonly Locale[]>([]);
  const [added, setAdded] = useState<Locale | "">("");
  const now = locales.filter(
    (each) => kept.includes(each) || value[each] !== ""
  );
  if (now.length > kept.length) {
    setKept(now);
  }
  const add = useCallback((locale: Locale) => {
    setKept((current) => [...current, locale]);
    setAdded(locale);
  }, []);
  // The button that had the focus is gone; the input it brought takes it.
  useEffect(() => {
    if (added !== "") {
      document.getElementsByName(`${id}-${added}`)[0]?.focus();
    }
  }, [added, id]);
  return {
    add,
    folded: locales.filter((each) => each !== required && !now.includes(each)),
  };
}

/** The button that brings a folded locale's input, named with its field: several stand on one form. */
function AddLocale({
  add,
  field,
  locale,
}: {
  readonly add: (locale: Locale) => void;
  /** The field's name, or the id of the element that shows it. */
  readonly field: { readonly name: string } | { readonly labelId: string };
  readonly locale: Locale;
}): ReactNode {
  const { t } = useMessages();
  const press = useCallback(() => add(locale), [add, locale]);
  const id = useId();
  const words = t("app_content_add", { language: locale });
  return (
    <Button
      aria-label={"name" in field ? `${words} · ${field.name}` : undefined}
      aria-labelledby={
        "labelId" in field ? `${id} ${field.labelId}` : undefined
      }
      className="-my-1.5 h-6 gap-1 rounded-sm px-1 text-xs"
      data-locale={locale}
      data-slot="add-locale"
      id={id}
      onClick={press}
      type="button"
      variant="link"
    >
      <PlusIcon className="size-3" />
      {words}
    </Button>
  );
}

/** One piece of content as bare inputs stacked in a column, for a row too tight for a field's labels; each input names its locale and shows it while empty. */
export function ContentInputs(
  props: ContentInputProps & {
    readonly className?: string;
    /** Whether the row is refused; the inputs that break the rule are marked. */
    readonly invalid: boolean;
    readonly label: string;
  }
): ReactNode {
  const { t } = useMessages();
  const onText = useOnText(props);
  const { add, folded } = useFolded(props);
  const { className, id, invalid, label, required, value } = props;
  return (
    <div className={cn("flex min-w-0 flex-col gap-1", className)}>
      {inputsOf(props).map(({ breaks, locale, mark }) => {
        if (folded.includes(locale)) {
          return (
            <div key={locale}>
              <AddLocale
                add={add}
                field={{
                  name: [label, value[required]].filter(Boolean).join(" · "),
                }}
                locale={locale}
              />
            </div>
          );
        }
        const language = `${label} · ${localeNames[locale]}`;
        const named = mark ? `${language} · ${t(markWords[mark])}` : language;
        return (
          <Input
            aria-invalid={invalid && breaks ? true : undefined}
            aria-label={named}
            aria-required={mark === "required" ? true : undefined}
            dir={directionOf(locale)}
            key={locale}
            lang={locale}
            name={`${id}-${locale}`}
            onChange={onText}
            placeholder={named}
            value={value[locale]}
          />
        );
      })}
    </div>
  );
}

/** One piece of content as a field: its label over one labelled input per locale, each in its own direction, then its hint and its refusal. */
export function ContentField(
  props: ContentInputProps & {
    /** Whether each locale but the required one waits behind a button until it holds text; the inputs then share a row where the field is wide. */
    readonly folds?: boolean;
    /** Shown under the inputs. */
    readonly description?: ReactNode;
    /** The field's refusal, shown under it; the inputs that break the rule are marked. */
    readonly error?: string | undefined;
    readonly label: ReactNode;
    /** A textarea of this many rows; an input without. */
    readonly multiline?: number;
    /** What an empty input shows, by locale. */
    readonly placeholders?: Readonly<Partial<Record<Locale, string>>>;
  }
): ReactNode {
  const { t } = useMessages();
  const onText = useOnText(props);
  const { add, folded } = useFolded(props);
  const { description, error, folds, id, label, multiline, placeholders } =
    props;
  const describedBy =
    [description ? `${id}-hint` : "", error ? `${id}-error` : ""]
      .filter(Boolean)
      .join(" ") || undefined;
  const waiting = folds ? folded : [];
  const inputs = inputsOf(props).filter(
    ({ locale }) => !waiting.includes(locale)
  );
  return (
    <fieldset
      className="@container flex min-w-0 scroll-my-18 flex-col gap-3"
      data-slot="content-field"
    >
      <legend
        className="mb-2 font-medium text-sm leading-snug"
        id={`${id}-label`}
      >
        {label}
      </legend>
      <div
        className={cn(
          "flex flex-col gap-3",
          folds && inputs.length > 1 && "@md:grid @md:grid-cols-2"
        )}
      >
        {inputs.map(({ breaks, locale, mark }) => {
          const inputId = `${id}-${locale}`;
          const input = {
            "aria-describedby": describedBy,
            "aria-invalid": error && breaks ? true : undefined,
            "aria-required": mark === "required" ? true : undefined,
            dir: directionOf(locale),
            id: inputId,
            lang: locale,
            name: inputId,
            onChange: onText,
            placeholder: placeholders?.[locale],
            value: props.value[locale],
          };
          return (
            // The button is placed beside the label and comes after the input, so Tab reaches the input first.
            <div
              className="grid grid-cols-[1fr_auto] items-center gap-x-2 gap-y-1.5"
              key={locale}
            >
              <Label
                className="gap-1.5 font-normal text-muted-foreground text-xs"
                htmlFor={inputId}
              >
                <span dir={directionOf(locale)} lang={locale}>
                  {localeNames[locale]}
                </span>
                {mark ? <span>· {t(markWords[mark])}</span> : null}
              </Label>
              <div className="col-span-2 row-start-2">
                {multiline ? (
                  <Textarea {...input} rows={multiline} />
                ) : (
                  <Input {...input} />
                )}
              </div>
              {locale === props.required && waiting.length > 0 ? (
                <div className="col-start-2 row-start-1 flex">
                  {waiting.map((each) => (
                    <AddLocale
                      add={add}
                      field={{ labelId: `${id}-label` }}
                      key={each}
                      locale={each}
                    />
                  ))}
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
      {description ? (
        <FieldDescription id={`${id}-hint`}>{description}</FieldDescription>
      ) : null}
      {error ? <FieldError id={`${id}-error`}>{error}</FieldError> : null}
    </fieldset>
  );
}

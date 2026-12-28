/**
 * The export and import page. The export
 * is a plain GET form, so the browser saves the file as it streams; the page
 * says the file holds every credential in clear. The import sends the chosen
 * file as the request's body, with whether to hold notifications, and words
 * what came back.
 */
import {
  type ChangeEvent,
  type ReactNode,
  type SubmitEvent,
  useCallback,
  useRef,
  useState,
} from "react";
import { RefusalWords, wordsOf } from "@/admin/shell/save-footer.tsx";
import { formatBytes, formatNumber, joinNames } from "@/shared/i18n/format.ts";
import type { MessageId } from "@/shared/i18n/messages.ts";
import { useMessages } from "@/shared/i18n/react.tsx";
import { ruleMessages } from "@/shared/schemas/broken-rule.ts";
import {
  exportFileName,
  exportModes,
  type ImportAnswer,
  type ImportRefusal,
  importAnswerSchema,
} from "@/shared/schemas/export.ts";
import {
  type ExportRefusal,
  type ExportSizes,
  exportPath,
  importPath,
} from "@/shared/schemas/export-page.ts";
import { Alert, AlertDescription, AlertTitle } from "@/shared/ui/alert.tsx";
import { Button } from "@/shared/ui/button.tsx";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/shared/ui/card.tsx";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/shared/ui/field.tsx";
import {
  held,
  type Refused,
  refusedBy,
  Stopped,
} from "@/shared/ui/held-page.ts";
import {
  ChartLineIcon,
  ListIcon,
  TriangleAlertIcon,
} from "@/shared/ui/icons.tsx";
import {
  OptionCard,
  OptionCardBody,
  OptionCards,
} from "@/shared/ui/option-card.tsx";
import { Switch } from "@/shared/ui/switch.tsx";
import { Token } from "@/shared/ui/token.tsx";
import { TypedForm } from "@/shared/ui/typed-form.tsx";

const modeLabels: Readonly<Record<(typeof exportModes)[number], MessageId>> = {
  configuration: "setting_export_mode_configuration",
  full: "setting_export_mode_full",
};

/** What each mode's file holds, under its name. */
const modeNotes: Readonly<Record<(typeof exportModes)[number], MessageId>> = {
  configuration: "setting_export_mode_configuration_note",
  full: "setting_export_mode_full_note",
};

const exportRefusals: Readonly<Record<ExportRefusal, MessageId>> = {
  busy: "setting_export_busy",
  unavailable: "setting_export_unavailable",
  unreadable: "setting_export_unreadable",
};

/** Asks whether the operator may still export and import, and throws why not: the two addresses' own refusals name no reason. */
type Check = () => Promise<unknown>;

export interface ExportCardProps {
  readonly check: Check;
  /** The names of the monitors that cannot be read, which the file leaves out. */
  readonly leftOut: readonly string[];
  /** Why the last download could not start, from the page's search. */
  readonly record: string | undefined;
  readonly refused: ExportRefusal | undefined;
  /** Each mode's file size, read after the page opens; none while it is read. */
  readonly sizes: ExportSizes | undefined;
}

export function ExportCard({
  check,
  leftOut,
  record,
  refused,
  sizes,
}: ExportCardProps): ReactNode {
  const { locale, t } = useMessages();
  const [stopped, setStopped] = useState<Refused["reason"]>();
  const onSubmit = useCallback(
    (event: SubmitEvent<HTMLFormElement>) => {
      event.preventDefault();
      const form = event.currentTarget;
      setStopped(undefined);
      held(check()).then(
        () => form.submit(),
        (thrown: unknown) => setStopped(refusedBy(thrown).reason)
      );
    },
    [check]
  );
  const refusal = stopped ?? refused;
  // The size under each mode's line, so the choice is made knowing it; nothing when the export cannot start, which the download says.
  const sizeOf = (mode: (typeof exportModes)[number]) => {
    if (!sizes) {
      return t("setting_export_size_reading");
    }
    return sizes.ok
      ? t("setting_export_size", { size: formatBytes(locale, sizes[mode]) })
      : undefined;
  };
  return (
    <Card data-slot="export-card">
      <CardHeader divided>
        <CardTitle>{t("setting_export")}</CardTitle>
        <CardDescription>{t("setting_export_lead")}</CardDescription>
      </CardHeader>
      <CardContent>
        <form action={exportPath} method="get" onSubmit={onSubmit}>
          <FieldGroup>
            {/* Each mode a card with what the file holds. */}
            <OptionCards
              aria-label={t("setting_export")}
              className="sm:grid-cols-2"
              data-name="mode"
              defaultValue="full"
              name="mode"
            >
              {exportModes.map((mode) => (
                <OptionCard className="gap-3 pe-8" key={mode} value={mode}>
                  <OptionCardBody
                    description={
                      <>
                        {t(modeNotes[mode])}
                        <span
                          className="mt-1 block font-medium text-foreground tabular-nums"
                          data-mode={mode}
                          data-slot="export-size"
                        >
                          {sizeOf(mode)}
                        </span>
                      </>
                    }
                    icon={mode === "full" ? <ChartLineIcon /> : <ListIcon />}
                    title={t(modeLabels[mode])}
                  />
                </OptionCard>
              ))}
            </OptionCards>
            <Alert data-slot="export-secrets" variant="warning">
              <TriangleAlertIcon />
              <AlertTitle>{t("setting_export_secrets_title")}</AlertTitle>
              <AlertDescription>{t("setting_export_secrets")}</AlertDescription>
            </Alert>
            {leftOut.length > 0 ? (
              <Alert data-slot="export-left-out" variant="warning">
                <TriangleAlertIcon />
                <AlertDescription className="wrap-anywhere">
                  {t("setting_export_left_out", {
                    names: joinNames(locale, leftOut),
                  })}
                </AlertDescription>
              </Alert>
            ) : null}
            <div className="flex flex-wrap items-center gap-3">
              <Button data-slot="export-download" type="submit">
                {t("setting_export_download")}
              </Button>
              <Token>{exportFileName}</Token>
            </div>
            {refusal ? (
              <FieldError data-slot="export-refused">
                <RefusalWords
                  id={wordsOf(exportRefusals, refusal, "app_action_failed")}
                />
                {refusal === "unreadable" && record ? (
                  <>
                    {" "}
                    <Token>{record}</Token>
                  </>
                ) : null}
              </FieldError>
            ) : null}
          </FieldGroup>
        </form>
      </CardContent>
    </Card>
  );
}

const importRefusals: Readonly<
  Record<ImportRefusal | "too_large" | "no_file" | "empty_file", MessageId>
> = {
  empty_file: "setting_import_empty_file",
  invalid: "setting_import_invalid",
  line_too_large: "setting_import_line_too_large",
  no_file: "setting_import_no_file",
  not_empty: "setting_import_not_empty",
  too_large: "setting_import_too_large",
  unavailable: "setting_export_unavailable",
  version: "setting_import_version",
};

type ImportState =
  | { readonly kind: "idle" }
  | { readonly kind: "importing" }
  | { readonly kind: "done"; readonly answer: ImportAnswer }
  | {
      readonly kind: "failed";
      readonly reason:
        | "too_large"
        | "no_file"
        | "empty_file"
        | Refused["reason"];
    };

/** What the upload's answer says; throws why when it was not allowed. */
async function upload(
  file: File,
  hold: boolean,
  check: Check
): Promise<ImportState> {
  const response = await fetch(`${importPath}?hold=${hold}`, {
    body: file,
    headers: { "content-type": "application/zstd" },
    method: "POST",
  });
  if (response.status === 401 || response.status === 503) {
    await check();
  }
  if (response.status === 413) {
    return { kind: "failed", reason: "too_large" };
  }
  const answer = importAnswerSchema.safeParse(
    await response.json().catch(() => undefined)
  );
  return answer.success
    ? { answer: answer.data, kind: "done" }
    : { kind: "failed", reason: "failed" };
}

/** The answer line's state for the browser tests: the kind, or for an answer its refusal or "ok". */
function stateOf(state: ImportState): string {
  if (state.kind === "failed") {
    return state.reason instanceof Stopped ? "stopped" : state.reason;
  }
  if (state.kind !== "done") {
    return state.kind;
  }
  return state.answer.ok ? "ok" : state.answer.reason;
}

/** What an import wrote, and what its file says it leaves out. */
export function Imported({
  answer,
}: {
  readonly answer: Extract<ImportAnswer, { ok: true }>;
}): ReactNode {
  const { locale, t } = useMessages();
  return (
    <span className="text-xs">
      {t("setting_import_done", {
        monitors: formatNumber(locale, answer.monitors),
        pages: formatNumber(locale, answer.pages),
        records: formatNumber(locale, answer.records),
      })}
      {answer.leftOut ? (
        <span className="wrap-anywhere mt-1 block" data-slot="import-left-out">
          {t("setting_import_left_out", {
            names: joinNames(locale, answer.leftOut),
          })}
        </span>
      ) : null}
    </span>
  );
}

export function ImportCard({ check }: { readonly check: Check }): ReactNode {
  const { locale, t } = useMessages();
  const [state, setState] = useState<ImportState>({ kind: "idle" });
  const picker = useRef<HTMLInputElement>(null);
  const [chosen, setChosen] = useState<string>();
  // On by default: a copy of another install should not alert for it until the operator says so.
  const [hold, setHold] = useState(true);
  const choose = useCallback(() => picker.current?.click(), []);
  const onFile = useCallback((event: ChangeEvent<HTMLInputElement>) => {
    setChosen(event.currentTarget.files?.[0]?.name);
  }, []);
  const onSubmit = useCallback(
    (event: SubmitEvent<HTMLFormElement>) => {
      event.preventDefault();
      const file = new FormData(event.currentTarget).get("file");
      if (!(file instanceof File) || file.name === "") {
        setState({ kind: "failed", reason: "no_file" });
        return;
      }
      if (file.size === 0) {
        setState({ kind: "failed", reason: "empty_file" });
        return;
      }
      setState({ kind: "importing" });
      upload(file, hold, check)
        .then(setState)
        .catch((thrown: unknown) =>
          setState({ kind: "failed", reason: refusedBy(thrown).reason })
        );
    },
    [check, hold]
  );
  const answer = state.kind === "done" ? state.answer : undefined;
  return (
    <Card data-slot="import-card">
      <CardHeader divided>
        <CardTitle>{t("setting_import")}</CardTitle>
        <CardDescription>{t("setting_import_lead")}</CardDescription>
      </CardHeader>
      <CardContent>
        <TypedForm method="post" noValidate onSubmit={onSubmit}>
          <FieldGroup>
            <Field>
              <FieldLabel htmlFor="import-file">
                {t("setting_import_file")}
              </FieldLabel>
              {/* The browser's own picker words itself in the browser's language; this one follows the install's. */}
              <div className="flex flex-wrap items-center gap-3">
                <input
                  accept=".zst,application/zstd"
                  className="hidden"
                  name="file"
                  onChange={onFile}
                  ref={picker}
                  type="file"
                />
                <Button
                  id="import-file"
                  onClick={choose}
                  type="button"
                  variant="outline"
                >
                  {t("setting_import_choose")}
                </Button>
                {chosen ? (
                  <Token className="min-w-0 truncate">{chosen}</Token>
                ) : (
                  <span className="text-muted-foreground text-sm">
                    {t("setting_import_none")}
                  </span>
                )}
              </div>
              <FieldDescription>{t("setting_import_hint")}</FieldDescription>
            </Field>
            <Field orientation="horizontal">
              <Switch
                checked={hold}
                data-slot="import-hold"
                id="import-hold"
                name="hold"
                onCheckedChange={setHold}
              />
              <div className="flex flex-col gap-0.5">
                <FieldLabel htmlFor="import-hold">
                  {t("setting_import_hold")}
                </FieldLabel>
                <FieldDescription>
                  {t("setting_import_hold_hint")}
                </FieldDescription>
              </div>
            </Field>
            <div className="flex flex-col items-start gap-3">
              <Button
                data-slot="import-submit"
                disabled={state.kind === "importing"}
                type="submit"
              >
                {state.kind === "importing"
                  ? t("setting_importing")
                  : t("setting_import_submit")}
              </Button>
              <output
                aria-live="polite"
                data-slot="import-answer"
                data-state={stateOf(state)}
              >
                {answer?.ok ? <Imported answer={answer} /> : null}
                {answer && !answer.ok ? (
                  <FieldError>
                    {t(importRefusals[answer.reason])}
                    {answer.line === undefined
                      ? null
                      : ` ${t("setting_import_line", { line: formatNumber(locale, answer.line) })}`}
                    {answer.issue ? (
                      <span className="block" data-slot="import-issue">
                        <bdi className="break-all font-mono" dir="ltr">
                          {answer.issue.path.join(".")}
                        </bdi>{" "}
                        {t(
                          ruleMessages[answer.issue.code],
                          answer.issue.values
                        )}
                      </span>
                    ) : null}
                  </FieldError>
                ) : null}
                {state.kind === "failed" ? (
                  <FieldError>
                    <RefusalWords
                      id={wordsOf(
                        importRefusals,
                        state.reason,
                        "app_action_failed"
                      )}
                    />
                  </FieldError>
                ) : null}
              </output>
            </div>
          </FieldGroup>
        </TypedForm>
      </CardContent>
    </Card>
  );
}

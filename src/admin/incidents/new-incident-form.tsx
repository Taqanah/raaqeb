import { Link } from "@tanstack/react-router";
import {
  type ReactNode,
  type SubmitEvent,
  useCallback,
  useRef,
  useState,
} from "react";
import { TimeField } from "@/admin/maintenance/time-field.tsx";
import { ContentField, useInstallLanguage } from "@/admin/shell/content.tsx";
import { useDeletedChoice } from "@/admin/shell/deleted-choice.ts";
import { formWidth, Page } from "@/admin/shell/page.tsx";
import { useRefusedFields } from "@/admin/shell/refused-fields.ts";
import { useSaveFlow } from "@/admin/shell/save-flow.ts";
import { SaveFooter } from "@/admin/shell/save-footer.tsx";
import { fieldTime } from "@/shared/i18n/field-time.ts";
import type { TimeOptions } from "@/shared/i18n/format.ts";
import { useMessages } from "@/shared/i18n/react.tsx";
import type { ContentDraft } from "@/shared/schemas/content.ts";
import {
  type ImpactLevel,
  type Incident,
  type IncidentCreateInput,
  type IncidentRefusal,
  type IncidentSaveResult,
  type IncidentStatus,
  impactLevels,
  incidentCreateSchema,
  incidentMessageMaxLength,
  incidentStages,
  incidentTitleMaxLength,
  type NewIncident,
} from "@/shared/schemas/incident.ts";
import { Alert, AlertDescription } from "@/shared/ui/alert.tsx";
import { StatusDot } from "@/shared/ui/badge.tsx";
import { buttonVariants } from "@/shared/ui/button.tsx";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/shared/ui/card.tsx";
import { Checkbox } from "@/shared/ui/checkbox.tsx";
import { cn } from "@/shared/ui/cn.ts";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldLabel,
} from "@/shared/ui/field.tsx";
import { refusedBy } from "@/shared/ui/held-page.ts";
import { Segmented, SegmentedItem } from "@/shared/ui/segmented.tsx";
import { AffectedComponents } from "./affected-components.tsx";
import { BeganField } from "./began-field.tsx";
import {
  atStage,
  type IncidentFieldErrors,
  type NewIncidentDraft,
  newIncidentDraftFrom,
  newIncidentDraftOf,
  newIncidentInputOf,
  withStatuses,
} from "./incident-draft.ts";
import {
  impactVariants,
  impactWords,
  refusalWords,
} from "./incident-words.tsx";
import { StageSteps } from "./stage-steps.tsx";
import { useLinkedDraft } from "./use-linked-draft.ts";

const listPath = "/admin/incidents";

export interface NewIncidentFormProps {
  /** The operator's calendar, clock and zone, which the start is written in. */
  readonly clock: TimeOptions;
  readonly create: (
    input: IncidentCreateInput
  ) => Promise<IncidentSaveResult | undefined>;
  readonly form: NewIncident;
  /** Called with the published incident. */
  readonly onCreated: (incident: Incident) => void;
  /** Called when the server knew components the page did not, so the page reads them again. */
  readonly onStale: () => void;
}

export function NewIncidentForm({
  clock,
  create,
  form,
  onCreated,
  onStale,
}: NewIncidentFormProps): ReactNode {
  const { t } = useMessages();
  const language = useInstallLanguage();
  const [draft, setDraft] = useState(() =>
    newIncidentDraftOf(form, language, clock.timeZone)
  );
  // Until the operator chooses the impact it follows the components. The schema refuses a key it does not know, so this stays out of the draft.
  const [impactChosen, setImpactChosen] = useState(false);
  const formRef = useRef<HTMLFormElement>(null);
  const judge = useCallback(
    (current: NewIncidentDraft): IncidentFieldErrors => {
      const parsed = newIncidentInputOf(
        current,
        language,
        clock.timeZone,
        Date.now()
      );
      return parsed.ok ? {} : parsed.errors;
    },
    [clock.timeZone, language]
  );
  const { clear, errors, refuse } = useRefusedFields(formRef, draft, judge);
  const saving = useSaveFlow<NewIncidentDraft, IncidentRefusal>(draft);
  const { report } = saving;
  // The impact follows what is left, as it does when a component is unticked.
  const withoutChosen = useCallback(
    (current: NewIncidentDraft, id: string) =>
      withStatuses(
        current,
        current.statuses.filter((each) => each.componentId !== id),
        impactChosen
      ),
    [impactChosen]
  );
  const tookOut = useDeletedChoice({
    choices: form.components,
    draft,
    onStale,
    remove: withoutChosen,
    report,
    setDraft,
  });

  const onLinked = useCallback(
    (input: IncidentCreateInput) => {
      setDraft(newIncidentDraftFrom(input, clock.timeZone));
      setImpactChosen(true);
    },
    [clock.timeZone]
  );
  const linked = useLinkedDraft(incidentCreateSchema, onLinked);
  const onTitle = useCallback((title: ContentDraft) => {
    setDraft((current) => ({ ...current, title }));
  }, []);
  const onMessage = useCallback((message: ContentDraft) => {
    setDraft((current) => ({ ...current, message }));
  }, []);
  const onImpact = useCallback((value: unknown) => {
    const chosen = impactLevels.find((level) => level === value);
    if (chosen) {
      setImpactChosen(true);
      setDraft((current) => ({ ...current, impact: chosen }));
    }
  }, []);
  const onStage = useCallback(
    (value: unknown) => {
      const chosen = incidentStages.find((stage) => stage === value);
      if (chosen) {
        const now = fieldTime(Date.now(), clock.timeZone);
        setDraft((current) => atStage(current, chosen, now));
      }
    },
    [clock.timeZone]
  );
  const onNotify = useCallback((notify: boolean) => {
    setDraft((current) => ({ ...current, notify }));
  }, []);
  const onBegan = useCallback((began: string | undefined) => {
    setDraft((current) => ({ ...current, began }));
  }, []);
  const onEnded = useCallback((_: string, ended: string) => {
    setDraft((current) => ({ ...current, ended }));
  }, []);
  const onStatuses = useCallback(
    (statuses: IncidentStatus[]) => {
      setDraft((current) => withStatuses(current, statuses, impactChosen));
    },
    [impactChosen]
  );

  const onSubmit = useCallback(
    async (event: SubmitEvent<HTMLFormElement>) => {
      event.preventDefault();
      const parsed = newIncidentInputOf(
        draft,
        language,
        clock.timeZone,
        Date.now()
      );
      if (!parsed.ok) {
        refuse(parsed.errors);
        report({ draft, kind: "failed", reason: "invalid" });
        return;
      }
      clear();
      if (!report({ draft, kind: "pending" })) {
        return;
      }
      const result = await create(parsed.input).catch(refusedBy);
      if (!result) {
        report({ draft, kind: "failed", reason: "unavailable" });
        return;
      }
      if (tookOut(result, parsed.input)) {
        return;
      }
      if (!result.ok) {
        report({ draft, kind: "failed", reason: result.reason });
        return;
      }
      report({ draft, kind: "saved" });
      onCreated(result.incident);
    },
    [
      clear,
      clock.timeZone,
      create,
      draft,
      language,
      onCreated,
      refuse,
      report,
      tookOut,
    ]
  );

  return (
    <Page
      parent={{ label: t("incident_list_title"), to: "/admin/incidents" }}
      title={t("incident_new_title")}
    >
      <form
        className={cn("flex flex-col gap-6", formWidth)}
        data-slot="new-incident-form"
        method="post"
        noValidate
        onSubmit={onSubmit}
        ref={formRef}
      >
        {/* Said before anything is written: an incident needs a component. */}
        {form.components.length === 0 ? (
          <Alert data-slot="needs-component">
            <AlertDescription>
              {t("incident_needs_component")}{" "}
              <Link
                className="underline underline-offset-4"
                to="/admin/components/new"
              >
                {t("component_add")}
              </Link>
            </AlertDescription>
          </Alert>
        ) : null}
        {linked ? (
          <Alert data-slot="incident-drafted">
            <AlertDescription>{t(linked)}</AlertDescription>
          </Alert>
        ) : null}
        {form.prefill ? (
          <Alert data-slot="incident-prefilled">
            <AlertDescription>
              {form.prefill.statuses.length > 0
                ? t("incident_prefilled")
                : t("incident_prefilled_unlinked")}
            </AlertDescription>
          </Alert>
        ) : null}
        <Card>
          <CardHeader divided>
            <CardTitle>{t("incident_section_details")}</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-5">
            <ContentField
              error={errors.title && t(errors.title.id, errors.title.values)}
              id="title"
              label={t("incident_field_title")}
              max={incidentTitleMaxLength}
              onChange={onTitle}
              required={language}
              value={draft.title}
            />
            <ImpactChoice impact={draft.impact} onImpact={onImpact} />
            <Field>
              <FieldLabel>{t("incident_field_stage")}</FieldLabel>
              <StageSteps
                label={t("incident_field_stage")}
                onStage={onStage}
                stages={incidentStages}
                value={draft.stage}
              />
            </Field>
            <BeganField
              clock={clock}
              error={errors.began && t(errors.began.id)}
              latest={Date.now}
              onBegan={onBegan}
              over={draft.stage === "resolved"}
              value={draft.began}
            />
            {draft.ended === undefined ? null : (
              <TimeField
                clock={clock}
                error={errors.ended && t(errors.ended.id)}
                label={t("incident_field_ended")}
                name="ended"
                // The Hijri years offered start at this one's, and an end may lie in the year before.
                now={Date.parse(draft.ended) - 366 * 86_400_000}
                onChange={onEnded}
                value={draft.ended}
              />
            )}
            <ContentField
              description={t("incident_field_message_hint")}
              error={
                errors.message && t(errors.message.id, errors.message.values)
              }
              id="message"
              label={t("incident_field_message")}
              max={incidentMessageMaxLength}
              multiline={5}
              onChange={onMessage}
              optional={draft.stage === "resolved"}
              required={language}
              value={draft.message}
            />
            <NotifyChoice notify={draft.notify} onNotify={onNotify} />
          </CardContent>
        </Card>
        <Card>
          <CardHeader divided>
            <CardTitle>{t("incident_section_components")}</CardTitle>
            <CardDescription>
              {t("incident_section_components_hint")}
            </CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-3">
            <AffectedComponents
              components={form.components}
              locked={[]}
              onChange={onStatuses}
              statuses={draft.statuses}
            />
            {errors.components ? (
              <FieldError>
                {t(errors.components.id, errors.components.values)}
              </FieldError>
            ) : null}
          </CardContent>
          <SaveFooter
            disabled={form.components.length === 0}
            fresh
            label={t("incident_create")}
            pendingLabel={t("incident_creating")}
            publishes
            refusals={refusalWords}
            slot="create-incident"
            view={saving}
          >
            <Link
              className={buttonVariants({ variant: "outline" })}
              to={listPath}
            >
              {t("app_cancel")}
            </Link>
          </SaveFooter>
        </Card>
      </form>
    </Page>
  );
}

/** Whether the subscribers of the pages the incident reaches are told of this write. */
export function NotifyChoice({
  notify,
  onNotify,
}: {
  readonly notify: boolean;
  readonly onNotify: (notify: boolean) => void;
}): ReactNode {
  const { t } = useMessages();
  return (
    <Field className="w-auto" orientation="horizontal">
      <Checkbox
        checked={notify}
        data-slot="incident-notify"
        id="notify"
        name="notify"
        onCheckedChange={onNotify}
      />
      <FieldLabel htmlFor="notify">{t("incident_field_notify")}</FieldLabel>
    </Field>
  );
}

/** The impact level, a choice of four shown as their badges. */
export function ImpactChoice({
  impact,
  onImpact,
}: {
  readonly impact: ImpactLevel;
  readonly onImpact: (value: unknown) => void;
}): ReactNode {
  const { t } = useMessages();
  return (
    <Field className="@container">
      <FieldLabel>{t("incident_field_impact")}</FieldLabel>
      {/* One row in severity order where it fits; two by two in the narrow side card, so none is left alone on a row. */}
      <Segmented
        aria-label={t("incident_field_impact")}
        className="@md:flex grid grid-cols-2"
        data-slot="incident-impact-choice"
        name="impact"
        onValueChange={onImpact}
        value={impact}
      >
        {impactLevels.map((level) => (
          <SegmentedItem key={level} value={level}>
            <StatusDot variant={impactVariants[level]} />
            {t(impactWords[level])}
          </SegmentedItem>
        ))}
      </Segmented>
      <FieldDescription>{t("incident_field_impact_hint")}</FieldDescription>
    </Field>
  );
}

/**
 * The incident forms' drafts, pure: each turns into what its server function posts through the shared
 * schema, with the rule each refused field broke. An update names every component the incident affects
 * and may add one, which can be taken out again before posting.
 */
import type { z } from "zod";
import {
  firstOfEach,
  incidentStage,
  latestStatuses,
  publishedOver,
} from "@/shared/domain/incidents.ts";
import { minuteMs } from "@/shared/domain/maintenance.ts";
import { worstStatus } from "@/shared/domain/status.ts";
import {
  type FieldReading,
  fieldTime,
  readField,
} from "@/shared/i18n/field-time.ts";
import type { Locale } from "@/shared/i18n/locale.ts";
import type { MessageId } from "@/shared/i18n/messages.ts";
import {
  type BrokenRule,
  broken,
  brokenRule,
} from "@/shared/schemas/broken-rule.ts";
import {
  type Content,
  type ContentDraft,
  contentDraftOf,
  draftWrittenIn,
} from "@/shared/schemas/content.ts";
import {
  type ImpactLevel,
  type Incident,
  type IncidentCreateInput,
  type IncidentEdit,
  type IncidentStage,
  type IncidentStatus,
  type IncidentUpdateInput,
  incidentCreateSchema,
  incidentEditInputSchema,
  incidentUpdateSchema,
  type NewIncident,
  updateFixSchema,
} from "@/shared/schemas/incident.ts";
import type { StatusLevel } from "@/shared/schemas/status.ts";

export interface NewIncidentDraft {
  /** When the problem began, as a time field's text in the operator's time zone (field-time.ts); nothing when it began as the incident is published. */
  readonly began: string | undefined;
  /** When a problem already over ended, written the same way; nothing at an open stage. */
  readonly ended: string | undefined;
  readonly impact: ImpactLevel;
  readonly message: ContentDraft;
  /** Whether the pages' subscribers are told. */
  readonly notify: boolean;
  /** Resolved for a problem that is already over, which needs when it began and ended. */
  readonly stage: IncidentStage;
  /** The affected components with their status, in the order they were added. */
  readonly statuses: readonly IncidentStatus[];
  readonly title: ContentDraft;
}

export interface UpdateDraft {
  /** On resolving: components set by hand keep the status the incident set rather than return to the status they had before. */
  readonly keep: boolean;
  readonly message: ContentDraft;
  /** Whether the pages' subscribers are told. */
  readonly notify: boolean;
  readonly stage: IncidentStage;
  readonly statuses: readonly IncidentStatus[];
}

/** The refusal of each field that did not fit. */
export type IncidentFieldErrors = Readonly<
  Partial<
    Record<"began" | "components" | "ended" | "message" | "title", BrokenRule>
  >
>;

export type DraftParse<Input> =
  | { readonly ok: true; readonly input: Input }
  | { readonly ok: false; readonly errors: IncidentFieldErrors };

/** Content with no text in any locale. */
const emptyText = contentDraftOf(undefined);

const suggested: Readonly<Record<StatusLevel, ImpactLevel>> = {
  degraded_performance: "minor",
  major_outage: "critical",
  operational: "none",
  partial_outage: "major",
  under_maintenance: "none",
};

/** The impact level a status suggests, the summary's mapping read backwards: degraded performance is minor, partial outage major, major outage critical, anything else none. */
export function impactFor(level: StatusLevel): ImpactLevel {
  return suggested[level];
}

/** Filled from an "open incident" link when it came from one, with the impact its components' worst status suggests. */
export function newIncidentDraftOf(
  form: NewIncident,
  language: Locale,
  timeZone: string
): NewIncidentDraft {
  const statuses = form.prefill?.statuses ?? [];
  return {
    began: wallTimeOf(form.prefill?.beganAt, timeZone),
    ended: undefined,
    impact: impactOf(statuses),
    message: emptyText,
    notify: true,
    stage: "investigating",
    statuses,
    title: { ...emptyText, [language]: form.prefill?.title ?? "" },
  };
}

/** A new incident's draft as an agent's link filled it in. */
export function newIncidentDraftFrom(
  input: IncidentCreateInput,
  timeZone: string
): NewIncidentDraft {
  const { impact, message, notify = true, stage, statuses, title } = input;
  return {
    began: wallTimeOf(input.beganAt, timeZone),
    ended: wallTimeOf(
      input.stage === "resolved" ? input.resolvedAt : undefined,
      timeZone
    ),
    impact,
    message: contentDraftOf(message),
    notify,
    stage,
    statuses: firstOfEach(statuses),
    title: contentDraftOf(title),
  };
}

/** An update's draft as an agent's link filled it in, the affected components it leaves out at their latest status. */
export function updateDraftFrom(
  input: IncidentUpdateInput,
  incident: Incident
): UpdateDraft {
  const named = "statuses" in input ? input.statuses : [];
  return {
    keep: "keep" in input && input.keep,
    message: contentDraftOf(input.message),
    notify: input.notify ?? true,
    stage: input.stage,
    statuses: firstOfEach(named).reduce(
      (statuses, { componentId, status }) =>
        withStatus(statuses, componentId, status),
      latestStatuses(incident)
    ),
  };
}

/** The impact level the worst of the statuses suggests. */
function impactOf(statuses: readonly IncidentStatus[]): ImpactLevel {
  return impactFor(worstStatus(statuses.map((each) => each.status)));
}

/** The draft affecting these components, its impact following their worst status unless the operator chose one. */
export function withStatuses(
  draft: NewIncidentDraft,
  statuses: readonly IncidentStatus[],
  impactChosen = false
): NewIncidentDraft {
  return {
    ...draft,
    impact: impactChosen ? draft.impact : impactOf(statuses),
    statuses,
  };
}

/** The draft at another stage. One already over shows its start and end at once, both now until the operator moves them. */
export function atStage(
  draft: NewIncidentDraft,
  stage: IncidentStage,
  now: string
): NewIncidentDraft {
  if (stage === "resolved") {
    return {
      ...draft,
      began: draft.began ?? now,
      ended: draft.ended ?? now,
      stage,
    };
  }
  // Times nobody moved go with the stage that asked for them.
  const began = draft.began === draft.ended ? undefined : draft.began;
  return { ...draft, began, ended: undefined, stage };
}

function timeOf(written: string | undefined, timeZone: string): FieldReading {
  return written === undefined ? {} : readField(written, timeZone);
}

function wallTimeOf(
  ms: number | undefined,
  timeZone: string
): string | undefined {
  return ms === undefined ? undefined : fieldTime(ms, timeZone);
}

/** The title and the text need the install language's; a problem already over may be published with no text. */
export function newIncidentInputOf(
  draft: NewIncidentDraft,
  language: Locale,
  timeZone: string,
  now: number
): DraftParse<IncidentCreateInput> {
  const { began, ended, ...fields } = draft;
  const over = draft.stage === "resolved";
  const start = timeOf(began, timeZone);
  const end = over ? timeOf(ended, timeZone) : {};
  const { at: beganAt } = start;
  const { at: resolvedAt } = end;
  return parsed(
    // The server refuses a key a stage does not have, even one with no value.
    incidentCreateSchema.safeParse({
      ...fields,
      ...(began === undefined ? {} : { beganAt }),
      ...(over ? { resolvedAt } : {}),
    }),
    draft,
    language,
    {
      began: beganRefusal(began, start, now, over),
      ended:
        unread(end.refusal) ??
        (over && (resolvedAt === undefined || resolvedAt > now)
          ? broken("end_future")
          : undefined),
      optionalMessage: over,
    }
  );
}

/** A time a clock change repeats or skips, refused in its own words. */
function unread(refusal: MessageId | undefined): BrokenRule | undefined {
  return refusal && { ...broken("required"), id: refusal };
}

function beganRefusal(
  began: string | undefined,
  { at, refusal }: FieldReading,
  firstUpdate: number,
  needed: boolean
): BrokenRule | undefined {
  if (began === undefined) {
    return needed ? broken("required") : undefined;
  }
  return (
    unread(refusal) ??
    (at === undefined || at > firstUpdate ? broken("began_late") : undefined)
  );
}

/** An update's draft: the incident's stage and its latest statuses, keeping nothing. */
export function updateDraftOf(incident: Incident): UpdateDraft {
  return {
    keep: false,
    message: emptyText,
    notify: true,
    stage: incidentStage(incident),
    statuses: latestStatuses(incident),
  };
}

/** What the update editor posts: the statuses at an open stage, the keep choice on resolving. */
export function updateInputOf(
  draft: UpdateDraft,
  language: Locale
): DraftParse<IncidentUpdateInput> {
  return parsed(
    incidentUpdateSchema.safeParse(
      draft.stage === "resolved"
        ? {
            keep: draft.keep,
            message: draft.message,
            notify: draft.notify,
            stage: draft.stage,
          }
        : {
            message: draft.message,
            notify: draft.notify,
            stage: draft.stage,
            statuses: draft.statuses,
          }
    ),
    draft,
    language
  );
}

export interface FieldsDraft {
  /** When the problem began, as on the new incident's draft. */
  readonly began: string | undefined;
  readonly impact: ImpactLevel;
  readonly title: ContentDraft;
}

export function fieldsDraftOf(
  incident: Pick<Incident, "beganAt" | "impact" | "title">,
  timeZone: string
): FieldsDraft {
  return {
    began: wallTimeOf(incident.beganAt, timeZone),
    impact: incident.impact,
    title: contentDraftOf(incident.title),
  };
}

/** The start is posted only once changed: the field holds whole minutes, and the stored time its seconds. */
export function fieldsInputOf(
  draft: FieldsDraft,
  stored: Incident,
  language: Locale,
  timeZone: string
): DraftParse<IncidentEdit> {
  const { began, ...fields } = draft;
  const start = timeOf(began, timeZone);
  const { at: beganAt } = start;
  const over = publishedOver(stored);
  const changed = began !== wallTimeOf(stored.beganAt, timeZone);
  return parsed(
    incidentEditInputSchema.safeParse({
      ...fields,
      ...(changed ? { beganAt: beganAt ?? null } : {}),
    }),
    draft,
    language,
    {
      began: changed
        ? (beganRefusal(began, start, stored.createdAt, over) ??
          (over && (stored.resolvedAt ?? 0) - (beganAt ?? 0) < minuteMs
            ? broken("end_order")
            : undefined))
        : undefined,
    }
  );
}

/** A fix of one update's text, or its refusal. */
export function fixInputOf(
  message: ContentDraft,
  language: Locale
): DraftParse<Content> {
  const fixed = parsed(
    updateFixSchema.pick({ message: true }).safeParse({ message }),
    { message },
    language
  );
  return fixed.ok ? { input: fixed.input.message, ok: true } : fixed;
}

/** The draft without one component, deleted since it was chosen. */
export function withoutStatus<
  Draft extends { readonly statuses: readonly IncidentStatus[] },
>(draft: Draft, id: string): Draft {
  return {
    ...draft,
    statuses: draft.statuses.filter((each) => each.componentId !== id),
  };
}

/** The statuses with one component's status set, added at the end when it was not there. */
export function withStatus(
  statuses: readonly IncidentStatus[],
  componentId: string,
  status: IncidentStatus["status"]
): IncidentStatus[] {
  return statuses.some((each) => each.componentId === componentId)
    ? statuses.map((each) =>
        each.componentId === componentId ? { componentId, status } : each
      )
    : [...statuses, { componentId, status }];
}

/** The statuses without one component, unless the incident already affects it: an update never takes one out. */
export function withoutComponent(
  statuses: readonly IncidentStatus[],
  componentId: string,
  affected: readonly string[]
): IncidentStatus[] {
  return affected.includes(componentId)
    ? [...statuses]
    : statuses.filter((each) => each.componentId !== componentId);
}

/** A parse's input, or one refusal per field its issues name and per text without the install language's. */
function parsed<Input>(
  result: z.ZodSafeParseResult<Input>,
  draft: { readonly message?: ContentDraft; readonly title?: ContentDraft },
  language: Locale,
  rules: {
    readonly began?: BrokenRule;
    readonly ended?: BrokenRule;
    readonly optionalMessage?: boolean;
  } = {}
): DraftParse<Input> {
  const errors: Partial<Record<keyof IncidentFieldErrors, BrokenRule>> = {
    ...(rules.began ? { began: rules.began } : {}),
    ...(rules.ended ? { ended: rules.ended } : {}),
  };
  for (const issue of result.error?.issues ?? []) {
    const [part] = issue.path;
    const field = part === "statuses" ? "components" : part;
    // The times are judged as they were typed; only the order of two that fit is the schema's.
    if (part === "resolvedAt" && !(errors.began || errors.ended)) {
      errors.ended = brokenRule(issue, draft);
    }
    if (field === "components" || field === "message" || field === "title") {
      errors[field] ??= brokenRule(issue, draft);
    }
  }
  if (draft.title && !draftWrittenIn(draft.title, language, true)) {
    errors.title ??= broken("install_language_text");
  }
  if (
    draft.message &&
    !draftWrittenIn(draft.message, language, !rules.optionalMessage)
  ) {
    errors.message ??= broken("install_language_text");
  }
  return result.success && Object.keys(errors).length === 0
    ? { input: result.data, ok: true }
    : { errors, ok: false };
}

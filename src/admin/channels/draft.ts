/**
 * The channel form's draft: what the operator has typed, the
 * input it posts, and one catalog message per refused field. The fields
 * come from the type's declaration, so a new channel type needs no change
 * here. A typed secret left empty keeps the stored one when there is one;
 * a generated field is never typed.
 */
import { normalizeDigits } from "@/shared/i18n/format.ts";
import { isLocale, type Locale } from "@/shared/i18n/locale.ts";
import type { MessageId } from "@/shared/i18n/messages.ts";
import {
  type Channel,
  type ChannelField,
  type ChannelForm,
  type ChannelInput,
  type ChannelType,
  channelDeclarations,
  channelNameMaxLength,
  channelRefusal,
  fieldsFor,
  keepsSecrets,
} from "@/shared/schemas/channel.ts";
import {
  type MonitorEventKind,
  monitorEventKinds,
} from "@/shared/schemas/monitor.ts";
import { wakesSomeone } from "./types.ts";

/** What a new channel that wakes someone takes: an outage and its end. */
const wakingEvents: readonly MonitorEventKind[] = ["down", "recovered"];

export interface ChannelDraft {
  readonly appliesToNew: boolean;
  /** The monitor events it takes, in the canonical order. */
  readonly events: readonly MonitorEventKind[];
  /** Empty follows the install language. */
  readonly locale: Locale | "";
  readonly name: string;
  /** Whether saving gives every generated field a new value. */
  readonly renewGenerated: boolean;
  /** None until the operator chooses one. */
  readonly type: ChannelType | undefined;
  /** Each typed field's text, by field name. */
  readonly values: Readonly<Record<string, string>>;
}

/** The first refusal of each field: `name`, `type`, or a declared field's name. */
export type ChannelFieldErrors = Readonly<Partial<Record<string, MessageId>>>;

export type ChannelDraftParse =
  | {
      readonly ok: true;
      readonly input: ChannelInput & Required<Pick<ChannelInput, "values">>;
    }
  | { readonly ok: false; readonly errors: ChannelFieldErrors };

/** The fields the operator types, which is every declared field but the generated ones. */
function typedFields(type: ChannelType | undefined): readonly ChannelField[] {
  return type === undefined
    ? []
    : channelDeclarations[type].fields.filter(
        (field) => field.kind !== "generated"
      );
}

/** A new channel's draft of the type, each field at its initial value, or the draft of the stored one: its typed values empty when secret, as stored otherwise. */
export function channelDraftOf(
  form: ChannelForm | undefined,
  newType?: ChannelType
): ChannelDraft {
  const channel = form?.channel;
  const type = channel?.type ?? newType;
  const values: Record<string, string> = {};
  for (const field of typedFields(type)) {
    // A field the stored channel has no value for starts where a new one would, so a channel stored before a field existed opens at its default.
    values[field.name] = field.secret
      ? ""
      : (channel?.config[field.name] ?? field.initial ?? "");
  }
  const wakes = type !== undefined && wakesSomeone(type);
  return {
    appliesToNew: channel?.appliesToNew ?? !wakes,
    events: channel?.events ?? (wakes ? wakingEvents : monitorEventKinds),
    locale: channel?.locale ?? "",
    name: channel?.name ?? "",
    renewGenerated: false,
    type,
    values,
  };
}

/** The draft a save leaves on the page: every value as saved, each typed secret emptied (empty keeps it), and no renewal pending. */
export function savedChannelDraft(draft: ChannelDraft): ChannelDraft {
  const values = { ...draft.values };
  for (const field of typedFields(draft.type)) {
    if (field.secret) {
      values[field.name] = "";
    }
  }
  return { ...draft, renewGenerated: false, values };
}

/** The stored secrets an empty field keeps at the address typed now; none while no type is chosen. */
export function keptIn(
  draft: ChannelDraft,
  config: Channel["config"],
  stored: readonly string[]
): readonly string[] {
  return draft.type !== undefined &&
    keepsSecrets(channelDeclarations[draft.type], config, draft.values)
    ? stored
    : [];
}

/** What the form posts, or the refusal of every field that does not fit. Only the fields that apply to the typed values are posted; `kept` names the secrets an empty field keeps, `moved` the stored ones it no longer does. */
export function channelInputOf(
  draft: ChannelDraft,
  kept: readonly string[],
  moved: readonly string[] = []
): ChannelDraftParse {
  const errors: Record<string, MessageId> = {};
  const name = draft.name.trim();
  if (name === "" || name.length > channelNameMaxLength) {
    errors.name = "channel_refused_name";
  }
  if (draft.type === undefined) {
    errors.type = "channel_refused_type";
    return { errors, ok: false };
  }
  const values: Record<string, string> = {};
  const applying = fieldsFor(channelDeclarations[draft.type], draft.values);
  for (const field of applying.filter((each) => each.kind !== "generated")) {
    const typed = (draft.values[field.name] ?? "").trim();
    if (typed === "") {
      // An optional secret typed for another address: empty means none there.
      if (field.optional && moved.includes(field.name)) {
        values[field.name] = "";
      }
      if (!(field.optional || (field.secret && kept.includes(field.name)))) {
        errors[field.name] = "channel_refused_required";
      }
      continue;
    }
    if (!field.value.safeParse(typed).success) {
      errors[field.name] = channelRefusal(field);
      continue;
    }
    values[field.name] = typed;
  }
  if (Object.keys(errors).length > 0) {
    return { errors, ok: false };
  }
  const input = {
    appliesToNew: draft.appliesToNew,
    events: [...draft.events],
    name,
    type: draft.type,
    values,
    ...(draft.locale === "" ? {} : { locale: draft.locale }),
  };
  return { input, ok: true };
}

/** The draft with the field an input names set to what was typed: `name`, `locale`, or a declared field. A name the form does not have changes nothing. */
export function withChannelField(
  draft: ChannelDraft,
  name: string,
  value: string
): ChannelDraft {
  if (name === "name") {
    return { ...draft, name: value };
  }
  if (name === "locale") {
    return value === "" || isLocale(value)
      ? { ...draft, locale: value }
      : draft;
  }
  const field = typedFields(draft.type).find((each) => each.name === name);
  if (field) {
    // Western digits in every field but a secret, whose characters are the operator's own.
    const typed = field.secret ? value : normalizeDigits(value);
    return { ...draft, values: { ...draft.values, [name]: typed } };
  }
  return draft;
}

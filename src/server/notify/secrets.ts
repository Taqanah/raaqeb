/**
 * A channel's values at rest: the secret fields sealed with the install key, the rest in clear. A typed
 * secret a save leaves out keeps the stored one, and an empty one clears it.
 */
import { z } from "zod";
import { decrypt, encrypt, type InstallKey } from "@/server/boot/installkey.ts";
import {
  type Channel,
  type ChannelDeclaration,
  type ChannelField,
  channelRefusal,
  fieldsFor,
  keepsSecrets,
} from "@/shared/schemas/channel.ts";
import { type Invalid, type Issue, invalidAt } from "@/shared/schemas/issue.ts";
import type { SendFailure } from "@/shared/schemas/notification.ts";
import { sentNames } from "@/shared/schemas/rule.ts";

/** What an edit does beside the typed values. */
export interface MergeOptions {
  /** Makes a generated field's value, by field name. */
  readonly generate: Readonly<Record<string, () => string>>;
  /** Every generated field gets a new value. */
  readonly renew: boolean;
}

/** The values to store, or a refusal naming each field at fault. A secret left out keeps the stored one while its address does; a field that does not apply is dropped. */
export function valuesOrIssues(
  declaration: ChannelDeclaration,
  typed: Readonly<Record<string, string>>,
  stored: Readonly<Record<string, string>> | undefined,
  options: MergeOptions
): { readonly ok: true; readonly values: Record<string, string> } | Invalid {
  const values: Record<string, string> = {};
  const issues: Issue[] = [];
  const unknown = Object.keys(typed).filter(
    (name) => !declaration.fields.some((field) => field.name === name)
  );
  // Dropped, a misspelled secret would keep the stored one, so alerts would go to the old address.
  if (unknown.length > 0) {
    const keys = sentNames(unknown);
    issues.push({ code: "unknown_key", path: ["values"], values: { keys } });
  }
  const keeps = keepsSecrets(declaration, stored ?? {}, typed);
  for (const field of fieldsFor(declaration, typed)) {
    const path = ["values", field.name];
    if (
      !keeps &&
      field.secret &&
      field.kind !== "generated" &&
      typed[field.name] === undefined &&
      stored?.[field.name] !== undefined
    ) {
      issues.push({ code: "secret_not_stored", path });
      continue;
    }
    const value = fieldValue(field, typed, stored, options);
    if (value === undefined && field.optional) {
      continue;
    }
    if (value === undefined) {
      issues.push({ code: "required", path });
    } else if (field.value.safeParse(value).success) {
      values[field.name] = value;
    } else if (field.options) {
      const offered = field.options.map((option) => option.value).join(", ");
      const refused = { options: offered };
      issues.push({ code: "unknown_option", path, values: refused });
    } else {
      issues.push({ code: "channel_value", id: channelRefusal(field), path });
    }
  }
  return issues.length > 0 ? invalidAt(...issues) : { ok: true, values };
}

/** The values to store, or nothing when a required value is missing or a value does not fit its field; `valuesOrIssues` says which. */
export function mergeValues(
  declaration: ChannelDeclaration,
  typed: Readonly<Record<string, string>>,
  stored: Readonly<Record<string, string>> | undefined,
  options: MergeOptions
): Record<string, string> | undefined {
  const merged = valuesOrIssues(declaration, typed, stored, options);
  return merged.ok ? merged.values : undefined;
}

/** One field's value to store, or nothing when it has none. */
function fieldValue(
  field: ChannelField,
  typed: Readonly<Record<string, string>>,
  stored: Readonly<Record<string, string>> | undefined,
  options: MergeOptions
): string | undefined {
  if (field.kind === "generated") {
    const kept = options.renew ? undefined : stored?.[field.name];
    return kept ?? options.generate[field.name]?.();
  }
  const posted = typed[field.name]?.trim();
  if (posted === undefined && field.secret) {
    // Only a secret keeps its stored value; a field in clear is read back, so one left out means empty.
    return stored?.[field.name];
  }
  return posted || undefined;
}

/** The values split into what is stored in clear and what is sealed. */
export function splitValues(
  declaration: ChannelDeclaration,
  values: Readonly<Record<string, string>>
): {
  readonly config: Record<string, string>;
  readonly secrets: Record<string, string>;
} {
  const config: Record<string, string> = {};
  const secrets: Record<string, string> = {};
  for (const field of declaration.fields) {
    const value = values[field.name];
    if (value !== undefined) {
      (field.secret ? secrets : config)[field.name] = value;
    }
  }
  return { config, secrets };
}

/** The ciphertext of the secrets, or nothing when there are none. */
export function sealSecrets(
  key: InstallKey,
  secrets: Readonly<Record<string, string>>
): Promise<string | undefined> {
  if (Object.keys(secrets).length === 0) {
    return Promise.resolve(undefined);
  }
  return encrypt(key, JSON.stringify(secrets));
}

/** A record of strings, which is what a channel's secrets and config are. */
export const valuesSchema = z.record(z.string(), z.string());

/** The secrets behind a ciphertext, or nothing when the key cannot open it or it holds something else than a record of strings. */
export async function openSecrets(
  key: InstallKey,
  sealed: string
): Promise<Record<string, string> | undefined> {
  const text = await decrypt(key, sealed);
  if (text === undefined) {
    return;
  }
  const parsed = valuesSchema.safeParse(parseJson(text));
  return parsed.success ? parsed.data : undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    // Not JSON: the caller reads it as no secrets.
  }
}

/** What an attempt records when the install key cannot open the channel's secrets; typing them again repairs the channel. */
export const unreadableSecrets: SendFailure = {
  error: "the install key cannot open this channel's secrets",
  params: { reason: "unknown" },
  reason: "unknown",
};

/** Every value of a stored channel, its secrets opened; nothing when the key cannot open them. */
export async function channelValues(
  key: InstallKey,
  channel: Pick<Channel, "config">,
  sealed: string | undefined
): Promise<Record<string, string> | undefined> {
  if (sealed === undefined) {
    return { ...channel.config };
  }
  const secrets = await openSecrets(key, sealed);
  return secrets && { ...channel.config, ...secrets };
}

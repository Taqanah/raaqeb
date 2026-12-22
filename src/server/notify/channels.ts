/**
 * Lists, reads, creates, edits, deletes and tests notification channels (CONTEXT.md "Notification
 * channel"). Every function answers a result and never throws; secrets are sealed here with the
 * install key.
 */

import {
  authEmailChannelOf,
  keepAuthEmailChannel,
} from "@/server/auth/mail.ts";
import type { InstallKey } from "@/server/boot/installkey.ts";
import { error as logError } from "@/server/log.ts";
import { readPublicAddress } from "@/server/settings/address.ts";
import { readClock } from "@/server/settings/clock.ts";
import { readInstallLanguage } from "@/server/settings/language.ts";
import { ChannelShapeError } from "@/server/storage/channels.ts";
import type { Storage } from "@/server/storage/storage.ts";
import {
  type Channel,
  type ChannelDeleteResult,
  type ChannelFields,
  type ChannelFormResult,
  type ChannelInput,
  type ChannelListResult,
  type ChannelOffer,
  type ChannelSaveResult,
  type ChannelTestResult,
  channelDeclarations,
} from "@/shared/schemas/channel.ts";
import { invalidAt } from "@/shared/schemas/issue.ts";
import type { NotificationPayload } from "@/shared/schemas/notification.ts";
import { type DeliverIo, deliver } from "./channel.ts";
import { previewNotifications } from "./preview.ts";
import { sendsKept } from "./queue.ts";
import { notificationChannels } from "./registry.ts";
import {
  channelValues,
  sealSecrets,
  splitValues,
  unreadableSecrets,
  valuesOrIssues,
} from "./secrets.ts";

export type ChannelStorage = Pick<
  Storage,
  "channels" | "notifications" | "settings"
>;

/** The channel page shows this many recent sends. */
export const recentShown = 20;

const unavailable = { ok: false, reason: "unavailable" } as const;
const notFound = { ok: false, reason: "not_found" } as const;

export async function listChannels(
  storage: ChannelStorage,
  key: InstallKey
): Promise<ChannelListResult> {
  try {
    const [channels, latest] = await Promise.all([
      storage.channels.list(),
      storage.notifications.latest(),
    ]);
    const items = await Promise.all(
      channels.map(async (channel) => ({
        channel,
        last: latest.get(channel.id),
        summary: await summaryOf(storage, key, channel),
      }))
    );
    return { channels: items, ok: true };
  } catch (error) {
    if (error instanceof ChannelShapeError) {
      return { id: error.channelId, ok: false, reason: "corrupt" };
    }
    return unavailable;
  }
}

/** What the new channel's form offers beside the channel; a failed read offers nothing. */
export async function readChannelOffer(
  storage: Pick<Storage, "channels" | "monitors">
): Promise<ChannelOffer> {
  try {
    const [channels, monitors] = await Promise.all([
      storage.channels.list(),
      storage.monitors.countWithoutChannel(),
    ]);
    return { first: channels.length === 0, monitors };
  } catch {
    return { first: false, monitors: 0 };
  }
}

/** The channel page's read: the channel, its generated values, the names of its kept secrets, its notification preview at `now`, its recent sends and whether sign-in mail goes through it. */
export async function readChannelForm(
  storage: ChannelStorage,
  key: InstallKey,
  id: string,
  now: number
): Promise<ChannelFormResult> {
  try {
    const channel = await storage.channels.find(id);
    if (!channel) {
      return notFound;
    }
    const { fields } = channelDeclarations[channel.type];
    const [values, recent, locale, time, publicAddress, signIn] =
      await Promise.all([
        storedValues(storage, key, channel),
        storage.notifications.recent(id, recentShown),
        readInstallLanguage(storage),
        readClock(storage),
        readPublicAddress(storage),
        authEmailChannelOf(storage),
      ]);
    const preview = await previewNotifications(
      channel.type,
      { locale: channel.locale ?? locale, publicAddress, time },
      now
    );
    const generated: Record<string, string> = {};
    const kept: string[] = [];
    for (const field of fields) {
      const value = values?.[field.name];
      if (value === undefined) {
        continue;
      }
      if (field.kind === "generated") {
        generated[field.name] = value;
      } else if (field.secret) {
        kept.push(field.name);
      }
    }
    return {
      form: {
        channel,
        generated,
        kept,
        locked: false,
        preview,
        recent,
        signIn: signIn?.id === id,
        summary: values
          ? channelDeclarations[channel.type].summary(values)
          : "",
        withheld: [],
      },
      ok: true,
    };
  } catch (error) {
    if (error instanceof ChannelShapeError) {
      return { id: error.channelId, ok: false, reason: "corrupt" };
    }
    return unavailable;
  }
}

/**
 * The channel page's read as the signed-in operator may see it. A generated
 * value such as the webhook's signing secret lets whoever holds it sign what
 * the receiver trusts, so it is shown only to a role that edits channels;
 * another sees that one is stored. `locked` marks the channel auth mail goes
 * through for a role that may not change it.
 */
export function channelFormFor(
  result: ChannelFormResult,
  access: { readonly locked: boolean; readonly reveal: boolean }
): ChannelFormResult {
  if (!result.ok) {
    return result;
  }
  const { form } = result;
  return {
    form: {
      ...form,
      generated: access.reveal ? form.generated : {},
      locked: access.locked,
      withheld: access.reveal ? [] : Object.keys(form.generated),
    },
    ok: true,
  };
}

/** The values a save leaves, or a refusal naming each field where the save sent it: in `values`, or in the `config` a read answered. */
function valuesOf(
  { config = {}, type, values = {} }: ChannelInput,
  stored: Readonly<Record<string, string>> | undefined,
  renew: boolean
): ReturnType<typeof valuesOrIssues> {
  const declaration = channelDeclarations[type];
  // Refused, never read: `config` is what a record shows and the audit log keeps.
  const secret = declaration.fields.find(
    (field) => field.secret && field.name in config
  );
  if (secret) {
    return invalidAt({
      code: "unknown_key",
      path: ["config"],
      values: { keys: secret.name },
    });
  }
  const { generate } = notificationChannels[type];
  // A stored value of a field the type no longer has comes back with a read, and means nothing.
  const known = Object.entries(config).filter(
    ([name]) =>
      stored?.[name] === undefined ||
      declaration.fields.some((field) => field.name === name)
  );
  const sent = { ...Object.fromEntries(known), ...values };
  const options = { generate, renew };
  const merged = valuesOrIssues(declaration, sent, stored, options);
  if (merged.ok) {
    return merged;
  }
  const issues = merged.issues.map((issue) => {
    const [, name = ""] = issue.path;
    return name in config && !(name in values)
      ? { ...issue, path: ["config", name] }
      : issue;
  });
  return { ...merged, issues };
}

/** Stores a new channel; its generated fields get their first values. */
export async function createChannel(
  storage: ChannelStorage,
  key: InstallKey,
  input: ChannelInput,
  { forSilentMonitors = false }: { readonly forSilentMonitors?: boolean } = {}
): Promise<ChannelSaveResult> {
  const declaration = channelDeclarations[input.type];
  const merged = valuesOf(input, undefined, false);
  if (!merged.ok) {
    return merged;
  }
  try {
    const { config, secrets } = splitValues(declaration, merged.values);
    const channel = await storage.channels.create(
      fieldsOf(input, config),
      await sealSecrets(key, secrets),
      forSilentMonitors
    );
    if (channel.type === "email") {
      // The channel is made; a failed record leaves no choice, which fails closed and the next start records.
      await keepAuthEmailChannel(storage).catch(() =>
        logError("the email channel sign-in mail goes through was not recorded")
      );
    }
    return { channel, ok: true };
  } catch {
    return unavailable;
  }
}

/** How an edit treats what the input does not carry. */
export interface ChannelEditOptions {
  /** Every generated field gets a new value. */
  readonly renewGenerated?: boolean;
}

/** Replaces the channel's fields; a secret left out keeps the stored one. The type cannot change: that is a new channel. */
export async function editChannel(
  storage: ChannelStorage,
  key: InstallKey,
  id: string,
  input: ChannelInput,
  options: ChannelEditOptions = {}
): Promise<ChannelSaveResult> {
  try {
    const found = await storage.channels.findSealed(id);
    if (!found) {
      return notFound;
    }
    const { channel: existing, credentials } = found;
    if (existing.type !== input.type) {
      return invalidAt({
        code: "channel_type_change",
        path: ["type"],
      });
    }
    const declaration = channelDeclarations[input.type];
    // Secrets this key cannot open read as none: typing them again replaces them.
    const stored = (await channelValues(key, existing, credentials)) ?? {
      ...existing.config,
    };
    const merged = valuesOf(input, stored, options.renewGenerated ?? false);
    if (!merged.ok) {
      return merged;
    }
    const { config, secrets } = splitValues(declaration, merged.values);
    const channel = await storage.channels.update(
      id,
      fieldsOf(input, config),
      await sealSecrets(key, secrets)
    );
    return channel ? { channel, ok: true } : notFound;
  } catch {
    return unavailable;
  }
}

/** Deletes the channel, its selection by every monitor and its notifications. */
export async function deleteChannel(
  storage: ChannelStorage,
  id: string
): Promise<ChannelDeleteResult> {
  try {
    return (await storage.channels.remove(id)) ? { ok: true } : notFound;
  } catch {
    return unavailable;
  }
}

/** "Send test": one `channel.test` attempt through the channel's delivery path, recorded as a finished test notification. */
export async function sendTest(
  storage: ChannelStorage,
  key: InstallKey,
  io: DeliverIo,
  id: string
): Promise<ChannelTestResult> {
  try {
    const channel = await storage.channels.find(id);
    if (!channel) {
      return notFound;
    }
    const queuedAt = io.now();
    const payload: NotificationPayload = {
      data: { channel: { id: channel.id, name: channel.name } },
      timestamp: new Date(queuedAt).toISOString(),
      type: "channel.test",
    };
    const [values, locale, time] = await Promise.all([
      storedValues(storage, key, channel),
      readInstallLanguage(storage),
      readClock(storage),
    ]);
    // The recorded row's id is the one the receiver sees, so it is drawn first.
    const notificationId = Bun.randomUUIDv7();
    const outcome = values
      ? await deliver(
          notificationChannels[channel.type],
          values,
          {
            id: notificationId,
            locale: channel.locale ?? locale,
            notification: payload,
            time,
          },
          io
        )
      : { failure: unreadableSecrets, ok: false as const };
    const at = io.now();
    const send = await storage.notifications.record({
      channelId: channel.id,
      id: notificationId,
      kind: "test",
      payload,
      queuedAt,
      settlement: outcome.ok
        ? { at, attempts: 1, status: "sent" }
        : { at, attempts: 1, failure: outcome.failure, status: "failed" },
    });
    await storage.notifications.prune(channel.id, sendsKept);
    const tested = values && channelDeclarations[channel.type].summary(values);
    return { ok: true, send, tested };
  } catch {
    return unavailable;
  }
}

/** Every value of a stored channel, or nothing when the install key cannot open its secrets. */
async function storedValues(
  storage: ChannelStorage,
  key: InstallKey,
  channel: Channel
): Promise<Record<string, string> | undefined> {
  return channelValues(
    key,
    channel,
    await storage.channels.credentialsOf(channel.id)
  );
}

/** What the list shows of a channel: its type's summary of its values, or nothing readable when the key cannot open them. */
async function summaryOf(
  storage: ChannelStorage,
  key: InstallKey,
  channel: Channel
): Promise<string> {
  const values = await storedValues(storage, key, channel);
  return values ? channelDeclarations[channel.type].summary(values) : "";
}

function fieldsOf(
  input: ChannelInput,
  config: Record<string, string>
): ChannelFields {
  return {
    appliesToNew: input.appliesToNew,
    config,
    locale: input.locale,
    name: input.name,
    type: input.type,
  };
}

/**
 * Applying a file of monitors: compared with what the install holds, and written as one transaction.
 * A secret left out is refused, never kept, so whoever may apply a file moves none it did not bring.
 */
import type { InstallKey } from "@/server/boot/installkey.ts";
import { readClock } from "@/server/settings/clock.ts";
import type { ManagedChanges } from "@/server/storage/monitors.ts";
import type { Storage } from "@/server/storage/storage.ts";
import { unchangedIf } from "@/shared/domain/audit.ts";
import type { Credentials } from "@/shared/schemas/credentials.ts";
import { type Invalid, type Issue, invalidAt } from "@/shared/schemas/issue.ts";
import {
  isReadable,
  type ManagedBy,
  type MonitorFields,
  mainLocation,
  monitorFieldsSchema,
  type StoredMonitor,
} from "@/shared/schemas/monitor.ts";
import type {
  ApplyRecord,
  FieldChange,
  FileMonitor,
  ManagedChange,
  MonitorsFile,
} from "@/shared/schemas/monitors-file.ts";
import { isEmpty, openCredentials, sealCredentials } from "./credentials.ts";
import {
  credentialsFor,
  type MonitorStorage,
  patternRefusal,
  staleAfter,
  storedFields,
  tlsRefusal,
} from "./monitors.ts";

export type ApplyResult =
  | { readonly ok: true; readonly plan: ApplyRecord }
  | Invalid
  | {
      readonly ok: false;
      /** `deletes`: the file no longer holds monitors of its source and was not told to delete them; `changed`: one of its monitors changed while it was planned. */
      readonly reason: "changed" | "deletes" | "unavailable";
    };

export interface ApplyOptions {
  readonly delete: boolean;
  readonly dryRun: boolean;
}

type Path = Issue["path"];

/** One of the file's monitors, ready to be compared: what it stores, and the monitor it is about. */
interface Wanted {
  readonly credentials: Credentials;
  readonly fields: MonitorFields;
  /** Its own, or the one a new monitor will have. */
  readonly id: string;
  readonly managed: ManagedBy;
  readonly now: StoredMonitor | undefined;
}

/** What the install holds that a file is read against. */
interface Held {
  readonly channels: ReadonlyMap<string, readonly string[]>;
  readonly monitors: readonly StoredMonitor[];
  readonly names: ReadonlyMap<string, string>;
  readonly probes: ReadonlyMap<string, readonly string[]>;
  /** Each monitor's sealed credentials by id, read with its address. */
  readonly sealed: ReadonlyMap<string, string>;
}

export async function applyMonitors(
  storage: MonitorStorage,
  key: InstallKey,
  file: MonitorsFile,
  options: ApplyOptions
): Promise<ApplyResult> {
  try {
    const held = await heldBy(storage);
    const read = wantedOf(file, held);
    if (!read.ok) {
      return read;
    }
    const { wanted } = read;
    const names = new Map([
      ...held.names,
      ...held.monitors.map(
        ({ id, managed, name }) =>
          [id, managed?.source === file.source ? managed.key : name] as const
      ),
      ...wanted.map(({ id, managed }) => [id, managed.key] as const),
    ]);
    const kept = new Set(wanted.flatMap(({ now }) => (now ? [now.id] : [])));
    const left = held.monitors.filter(({ id }) => !kept.has(id));
    const gone = left.filter(({ managed }) => managed?.source === file.source);
    const compared = await Promise.all(
      wanted.map((each) => compare(each, left, names, key, held.sealed))
    );
    const changes = [
      ...compared.flatMap((each) => (each ? [each] : [])),
      ...gone.map(deletionOf),
    ];
    const plan = {
      applied: false,
      changes,
      same: compared.filter((each) => !each).length,
    };
    if (options.dryRun || changes.length === 0) {
      return { ok: true, plan, ...unchangedIf(changes.length === 0) };
    }
    if (gone.length > 0 && !options.delete) {
      return { ok: false, reason: "deletes" };
    }
    const written = await write(
      storage,
      key,
      wanted.filter((_, index) => compared[index]),
      gone
    );
    return written
      ? { ok: true, plan: { ...plan, applied: true } }
      : { ok: false, reason: "changed" };
  } catch {
    return { ok: false, reason: "unavailable" };
  }
}

async function heldBy(storage: MonitorStorage): Promise<Held> {
  const [channels, probes, { credentials, monitors }] = await Promise.all([
    storage.channels.list(),
    storage.probes.list(),
    storage.monitors.listSealed(),
  ]);
  return {
    channels: idsByName(channels),
    monitors,
    names: new Map([...channels, ...probes].map(({ id, name }) => [id, name])),
    probes: idsByName(probes),
    sealed: credentials,
  };
}

function idsByName(
  records: readonly { readonly id: string; readonly name: string }[]
): Map<string, string[]> {
  const ids = new Map<string, string[]>();
  for (const { id, name } of records) {
    ids.set(name, [...(ids.get(name) ?? []), id]);
  }
  return ids;
}

/** The file's monitors with names turned to ids, or every part of it that cannot be. */
function wantedOf(
  { monitors, source }: MonitorsFile,
  held: Held
): { readonly ok: true; readonly wanted: readonly Wanted[] } | Invalid {
  const issues: Issue[] = [];
  const wanted: Wanted[] = [];
  const keys = new Set<string>();
  const taken = new Set<string>();
  const entries = monitors.map((entry) => {
    const now = monitorOf(entry, source, held.monitors);
    const id = typeof now === "object" ? now.id : Bun.randomUUIDv7();
    return { entry, id, now };
  });
  const byKey = idsByName(
    entries.map(({ entry, id }) => ({ id, name: entry.key }))
  );
  for (const [index, { entry, id, now }] of entries.entries()) {
    const at = (...path: Path) => ["monitors", index, ...path];
    const { id: _, key, ...input } = entry;
    if (keys.has(key)) {
      issues.push({ code: "duplicate", path: at("key") });
    }
    keys.add(key);
    if (now === "unknown") {
      issues.push({ code: "unknown_name", path: at("id") });
      continue;
    }
    if (now === "managed" || (now && taken.has(now.id))) {
      issues.push({ code: "already_managed", path: at("id") });
      continue;
    }
    if (now) {
      taken.add(now.id);
    }
    const channels = resolve(input.channels, held.channels, at("channels"));
    const locations = resolve(
      input.locations ?? [mainLocation],
      new Map([...held.probes, [mainLocation, [mainLocation]]]),
      at("locations")
    );
    const dependsOn = resolve(input.dependsOn ?? [], byKey, at("dependsOn"));
    const credentials = credentialsFor(input);
    const secrets =
      "ok" in credentials
        ? credentials.issues
        : refusedParts(input, credentials);
    issues.push(
      ...channels.issues,
      ...locations.issues,
      ...dependsOn.issues,
      ...secrets.map((issue) => ({ ...issue, path: at(...issue.path) }))
    );
    if (!("ok" in credentials)) {
      wanted.push({
        credentials,
        fields: storedFields(
          {
            ...input,
            channels: channels.ids,
            // The store never keeps a monitor as its own.
            dependsOn: dependsOn.ids.filter((each) => each !== id),
            locations: locations.ids,
          },
          credentials
        ),
        id,
        managed: { key, source },
        now,
      });
    }
  }
  return issues.length > 0 ? invalidAt(...issues) : { ok: true, wanted };
}

/** The monitor an entry is about: the one its id names, else its key's; nothing for a new one. An id may give a monitor of the same source a new key, never one that is another's. */
function monitorOf(
  { id, key }: FileMonitor,
  source: string,
  monitors: readonly StoredMonitor[]
): StoredMonitor | "managed" | "unknown" | undefined {
  const byKey = monitors.find(
    ({ managed }) => managed?.source === source && managed.key === key
  );
  if (id === undefined || byKey?.id === id) {
    return byKey;
  }
  const byId = monitors.find((each) => each.id === id);
  if (!byId) {
    return "unknown";
  }
  return byKey || (byId.managed && byId.managed.source !== source)
    ? "managed"
    : byId;
}

/** Each name's one id; an issue where none or several have it. */
function resolve(
  names: readonly string[],
  ids: ReadonlyMap<string, readonly string[]>,
  path: Path
): { readonly ids: string[]; readonly issues: readonly Issue[] } {
  const found: string[] = [];
  const issues: Issue[] = [];
  for (const [index, name] of names.entries()) {
    const [id, ...others] = ids.get(name) ?? [];
    if (id === undefined || others.length > 0) {
      issues.push({ code: "unknown_name", path: [...path, index] });
    } else {
      found.push(id);
    }
  }
  return { ids: found, issues };
}

/** A certificate, key or pattern the server cannot use, at its place. */
function refusedParts(
  { config }: Pick<MonitorFields, "config">,
  credentials: Credentials
): readonly Issue[] {
  switch (tlsRefusal(config, credentials)) {
    case "ca_certificates":
      return [{ code: "pem_certificate", path: ["config", "caCertificates"] }];
    case "client_certificate":
      return [{ code: "pem_key", path: ["credentials", "clientKey"] }];
    default:
      return patternRefusal(config)?.issues ?? [];
  }
}

/** What the file changes about one monitor, or nothing when the install already holds it so. */
async function compare(
  { credentials, fields, managed, now }: Wanted,
  left: readonly StoredMonitor[],
  names: ReadonlyMap<string, string>,
  key: InstallKey,
  sealed: ReadonlyMap<string, string>
): Promise<ManagedChange | undefined> {
  const { name } = fields;
  if (!now) {
    const namesake = namesakeOf(name, managed.source, left);
    return {
      action: "create",
      key: managed.key,
      name,
      ...(namesake && {
        namesake: { id: namesake.id, source: namesake.managed?.source },
      }),
    };
  }
  const stored = sealed.get(now.id);
  const before =
    stored === undefined ? { headers: [] } : await openCredentials(key, stored);
  const same = Bun.deepEquals(
    before && JSON.parse(JSON.stringify(before)),
    JSON.parse(JSON.stringify(credentials))
  );
  const changes = fieldChanges(
    { ...storedFlat(now, fields, names), managed: now.managed },
    { ...flat(fields, names), managed }
  );
  if (same && changes.length === 0) {
    return;
  }
  return {
    action: "update",
    ...(!(same && isEmpty(credentials)) && {
      credentials: credentialsChange(same, credentials),
    }),
    fields: changes,
    id: now.id,
    key: managed.key,
    name,
  };
}

function credentialsChange(same: boolean, credentials: Credentials) {
  if (same) {
    return "same";
  }
  return isEmpty(credentials) ? "removed" : "changed";
}

/** The monitor a new one of the file may be meant for, of those the file does not name: one it is about to delete, else one made by hand, else another source's. */
function namesakeOf(
  name: string,
  source: string,
  left: readonly StoredMonitor[]
): StoredMonitor | undefined {
  const same = left.filter((each) => each.name === name);
  return (
    same.find(({ managed }) => managed?.source === source) ??
    same.find(({ managed }) => !managed) ??
    same[0]
  );
}

const deletionOf = ({ id, managed, name }: StoredMonitor): ManagedChange => ({
  action: "delete",
  id,
  key: managed?.key ?? "",
  name,
});

/** A monitor's own fields with the config's beside them, in the one form both sides take: a list whose order says nothing in order, a value the store leaves out left out, channels, probes and the monitors it depends on by name. */
function flat(
  monitor: MonitorFields,
  names: ReadonlyMap<string, string>
): Record<string, unknown> {
  const { channels, config, dependsOn, locations, tags, ...rest } =
    monitorFieldsSchema.parse(monitor);
  // What the store reads as left out, spelt out in a file.
  const unlessOne = (count: number | undefined) =>
    count === 1 ? undefined : count;
  const named = (ids: readonly string[]) =>
    ids.map((id) => names.get(id) ?? id).toSorted();
  return {
    ...rest,
    ...Object.fromEntries(
      Object.entries(config).map(([field, value]) => [`config.${field}`, value])
    ),
    channels: named(channels),
    confirmations: unlessOne(rest.confirmations),
    dependsOn: dependsOn?.length ? named(dependsOn) : undefined,
    failureThreshold: unlessOne(rest.failureThreshold),
    locations: named(locations ?? [mainLocation]),
    shareCredentials: rest.shareCredentials || undefined,
    successThreshold: unlessOne(rest.successThreshold),
    tags: [...new Set(tags)].toSorted(),
  };
}

/** The stored monitor's fields as `flat` gives them; one that cannot be read has no config, so all of the file's is a change. */
function storedFlat(
  now: StoredMonitor,
  { config }: MonitorFields,
  names: ReadonlyMap<string, string>
): Record<string, unknown> {
  if (isReadable(now)) {
    return flat(now, names);
  }
  return Object.fromEntries(
    Object.entries(flat({ ...now, config }, names)).filter(
      ([field]) => !field.startsWith("config.")
    )
  );
}

function fieldChanges(
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>>
): FieldChange[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])]
    .filter((field) => !Bun.deepEquals(before[field], after[field]))
    .toSorted((a, b) => a.localeCompare(b))
    .map((field) => ({
      field,
      from: JSON.stringify(before[field]),
      to: JSON.stringify(after[field]),
    }));
}

/** Writes the plan whole, or nothing of it. */
async function write(
  storage: MonitorStorage & Pick<Storage, "bump">,
  key: InstallKey,
  wanted: readonly Wanted[],
  gone: readonly StoredMonitor[]
): Promise<boolean> {
  const ready = await Promise.all(
    wanted.map(async ({ credentials, fields, id, managed, now }) => ({
      credentials: await sealCredentials(key, credentials),
      fields,
      id,
      managed,
      now,
    }))
  );
  const update = ready.flatMap(({ now, ...each }) =>
    now
      ? [
          {
            ...each,
            seenAt: now.updatedAt,
            stale: staleAfter(now, each.fields),
          },
        ]
      : []
  );
  const { timeZone } = await readClock(storage);
  const changes: ManagedChanges = {
    create: ready.filter(({ now }) => !now),
    timeZone,
    remove: gone.map(({ id, updatedAt }) => ({ id, seenAt: updatedAt })),
    update,
  };
  const written = await storage.monitors.applyManaged(changes);
  if (written) {
    await storage.bump();
  }
  return written;
}

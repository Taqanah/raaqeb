/**
 * The monitors repository (CONTEXT.md "Monitor", "Group", "Tag"
 * organization, 5.2): one aggregate, three tables. A group or a tag exists
 * while a monitor carries its name; saving a monitor with a new name creates
 * the row, and the last monitor to drop a name removes it, so the list's
 * filters never offer an empty one. The channels a monitor selects are its
 * own rows beside it; deleting either side drops the link. Rows never leave this file: every answer
 * is a `Monitor` of shared/schemas.
 */
import { inArray, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { gapLimitMs } from "@/server/checks/heartbeat.ts";
import { targetOf } from "@/shared/domain/monitors.ts";
import { issueOf } from "@/shared/schemas/broken-rule.ts";
import {
  checkTypeSchema,
  type GapLimit,
  gapLimitSchema,
  isCalled,
  isReadable,
  type ManagedBy,
  type Monitor,
  type MonitorChoice,
  type MonitorConfig,
  type MonitorFields,
  mainLocation,
  monitorConfigSchema,
  monitorDefaults,
  monitorEventKinds,
  monitorFieldsSchema,
  pastGapLimitsKept,
  type StoredMonitor,
  tagsMax,
} from "@/shared/schemas/monitor.ts";
import { alertsRepository } from "./alerts.ts";
import { certificatesRepository } from "./certificates.ts";
import type { Executor } from "./connection.ts";
import {
  dropChannels,
  forget,
  lastWordDown,
  lastWordSlow,
} from "./notifications.ts";
import { endedFrom } from "./outages.ts";
import { registrationsRepository } from "./registrations.ts";
import { tellsNoOne } from "./told.ts";

/** What a file writes: its monitors to add, to change and to delete, each changed or deleted one as it was read. */
export interface ManagedChanges {
  /** Each with the id it will have, which others of the file may name in `dependsOn`. */
  readonly create: readonly (ManagedWrite & Pick<Monitor, "id">)[];
  readonly remove: readonly SeenMonitor[];
  readonly update: readonly (ManagedWrite & SeenMonitor)[];
}
interface SeenMonitor {
  readonly id: string;
  /** Its `updatedAt` as the plan read it: one changed since is not written over. */
  readonly seenAt: number;
}
/** What was read of a monitor as it was, which a save drops when it says nothing of it as it will be. */
export type Stale = "alerts" | "certificate" | "registration";
interface ManagedWrite {
  readonly credentials: string | undefined;
  readonly fields: MonitorFields;
  readonly managed: ManagedBy;
  readonly stale?: readonly Stale[];
}

/** Thrown by a change by hand to a monitor a file manages, with nothing written; the id names the first. */
export class ManagedMonitorError extends Error {
  readonly monitorId: string;
  constructor(id: string) {
    super(`a file manages the monitor ${id}`);
    this.name = "ManagedMonitorError";
    this.monitorId = id;
  }
}

/** Thrown inside a file's transaction, which it rolls back, when a monitor it planned on changed since. */
class ChangedSince extends Error {}

interface SaveOptions {
  readonly renewHeartbeatToken?: boolean;
  readonly stale?: readonly Stale[];
}

/** A change to stored monitors but a pause, a resume and a file's throws `ManagedMonitorError` for one a file manages. */
export interface MonitorsRepository {
  /** Selects the channel for those of these monitors that lack it; answers how many gained it, or nothing when no channel has that id. Unknown monitor ids are skipped. */
  addChannel: (
    ids: readonly string[],
    channelId: string
  ) => Promise<number | undefined>;
  /** Attaches the tag to those of these monitors that lack it, creating it on first use; answers how many gained it, or nothing, with nothing written, when one of them already carries as many tags as a monitor may. */
  addTag: (ids: readonly string[], name: string) => Promise<number | undefined>;
  /** Writes a file's changes as one transaction; false, with nothing written, when a monitor changed since it was read or its key was taken. */
  applyManaged: (changes: ManagedChanges) => Promise<boolean>;
  /** Every monitor's id, name and target, in creation order: one query with no join, for the command palette. */
  choices: () => Promise<MonitorChoice[]>;
  /** Stores a new monitor, active, with its sealed credentials and, for a heartbeat or external alert monitor, a new token; answers it with its id. */
  create: (input: MonitorFields, credentials?: string) => Promise<Monitor>;
  /** The monitor's sealed credentials, or nothing when it has none or does not exist. */
  credentialsOf: (id: string) => Promise<string | undefined>;
  /** The monitor with that id, or nothing. */
  find: (id: string) => Promise<StoredMonitor | undefined>;
  /** The monitor's config, absent when this version cannot read it, and its sealed credentials, from one read of its row: read apart, a save landing between would pair one address with the secret of another. Nothing when the id is unknown. */
  findSealed: (id: string) => Promise<
    | {
        readonly config: MonitorConfig | undefined;
        readonly credentials: string | undefined;
      }
    | undefined
  >;
  /** A heartbeat or external alert monitor's token, or nothing for another check type or an unknown id. */
  heartbeatTokenOf: (id: string) => Promise<string | undefined>;
  /** The id of the monitor whose unique URL carries this token, or nothing: one seek of its unique index. */
  idOfToken: (token: string) => Promise<string | undefined>;
  /** Every monitor, with its group and tags, in creation order. */
  list: () => Promise<StoredMonitor[]>;
  /** `list` with the sealed credentials of those that have any, by id, from the same read of each row, as in `findSealed`. */
  listSealed: () => Promise<{
    readonly credentials: ReadonlyMap<string, string>;
    readonly monitors: StoredMonitor[];
  }>;
  /** The group and tag names in use, each list in code point order. */
  organization: () => Promise<{ groups: string[]; tags: string[] }>;
  /** Stops the checks of these monitors, for `durationMs` or, with none, until a resume; answers how many rows changed. One already paused keeps when it was paused and takes the new end. Unknown ids are skipped. */
  pause: (ids: readonly string[], durationMs?: number) => Promise<number>;
  /** Dates each change later than now to now, since no outage opens for a monitor changed after its check started: a clock set back would keep them shut until it caught up. Answers how many. */
  pullBack: () => Promise<number>;
  /** Lets go of the file that manages it, so it is changed by hand; false when none does. */
  release: (id: string) => Promise<boolean>;
  /** Deletes these monitors and answers how many existed. Unknown ids are skipped. */
  remove: (ids: readonly string[]) => Promise<number>;
  /** Drops the channel from those of these monitors that select it; answers how many did. */
  removeChannel: (ids: readonly string[], channelId: string) => Promise<number>;
  /** Drops the tag from those of these monitors that carry it, and the tag when no monitor carries it any more; answers how many did. */
  removeTag: (ids: readonly string[], name: string) => Promise<number>;
  /** Lets the checks of these monitors run again; answers how many rows changed state. */
  resume: (ids: readonly string[]) => Promise<number>;
  /** Resumes every monitor whose pause has reached its end; answers how many. */
  resumeDue: () => Promise<number>;
  /** Moves these monitors into the group, creating it on first use, or with no name out of theirs, and drops a group left empty; answers how many changed group. With `existing`, one unknown id moves none and answers nothing. */
  setGroup: (
    ids: readonly string[],
    name: string | undefined,
    existing?: boolean
  ) => Promise<number | undefined>;
  /** The ids of the monitors that tell no one when they go down: none of their channels takes Down. With `unmanagedOnly`, only those no file manages, which may be given a channel. */
  tellingNoOne: (unmanagedOnly?: boolean) => Promise<string[]>;
  /** Replaces every field but the paused state; credentials left out are cleared. A changed gap limit is kept. */
  update: (
    id: string,
    input: MonitorFields,
    credentials?: string,
    options?: SaveOptions
  ) => Promise<Monitor | undefined>;
}

/** How long before a pause a run may have arrived with no check to judge it: a few of the scheduler's ticks. An earlier one left the job down, as a run over its longest time does. */
const unjudgedMs = 5000;

/** A monitor row joined with its group's name. */
interface MonitorRow {
  check_type: string;
  config: string;
  confirmations: number;
  created_at: number;
  /** Read by `listSealed` alone. */
  credentials?: string | null;
  degraded_ms: number | null;
  description: string | null;
  events: string;
  failure_threshold: number;
  from_main: number;
  group_name: string | null;
  id: string;
  interval_ms: number;
  name: string;
  past_gap_limits: string;
  paused: number;
  paused_at: number | null;
  reminder_ms: number | null;
  resume_at: number | null;
  retention_days: number | null;
  retries: number;
  share_credentials: number;
  source: string | null;
  source_key: string | null;
  success_threshold: number;
  target: string | null;
  timeout_ms: number;
  updated_at: number;
}

/**
 * Ids are UUIDv7 text generated here; `newId` is a parameter so a
 * test can fix them. Every write that touches more than one table runs as
 * one transaction, so a failure half way leaves no orphan group, tag or
 * link behind.
 */
export function monitorsRepository(
  executor: Executor,
  now: () => number,
  newId: () => string = () => Bun.randomUUIDv7(),
  newToken: () => string = newHeartbeatToken
): MonitorsRepository {
  const {
    channels,
    groups,
    heartbeats,
    monitorChannels,
    monitorDependencies,
    monitorProbes,
    monitorTags,
    monitors,
    outages,
    probes,
    tags,
  } = executor.tables;
  const column = (name: string) => sql.identifier(name);

  const selectMonitors = (
    run: Executor,
    where: ReturnType<typeof sql>,
    sealed = false
  ) =>
    run.rows<MonitorRow>(
      sql`SELECT ${monitors.id} AS id, ${monitors.name} AS name, ${monitors.description} AS description, ${monitors.checkType} AS check_type, ${monitors.target} AS target, ${monitors.config} AS config, ${monitors.intervalMs} AS interval_ms, ${monitors.timeoutMs} AS timeout_ms, ${monitors.retries} AS retries, ${monitors.degradedMs} AS degraded_ms, ${monitors.retentionDays} AS retention_days, ${monitors.events} AS events, ${monitors.reminderMs} AS reminder_ms, ${monitors.paused} AS paused, ${monitors.pausedAt} AS paused_at, ${monitors.resumeAt} AS resume_at, ${monitors.fromMain} AS from_main, ${monitors.confirmations} AS confirmations, ${monitors.failureThreshold} AS failure_threshold, ${monitors.successThreshold} AS success_threshold, ${monitors.shareCredentials} AS share_credentials, ${monitors.createdAt} AS created_at, ${monitors.updatedAt} AS updated_at, ${monitors.source} AS source, ${monitors.sourceKey} AS source_key, ${monitors.pastGapLimits} AS past_gap_limits, ${groups.name} AS group_name${sealed ? sql`, ${monitors.credentials} AS credentials` : sql``} FROM ${monitors} LEFT JOIN ${groups} ON ${groups.id} = ${monitors.groupId} ${where} ORDER BY ${monitors.createdAt}, ${monitors.id}`
    );

  /** The tags of these monitors, by monitor id, in code point order. */
  const tagsOf = async (
    run: Executor,
    ids: readonly string[]
  ): Promise<Map<string, string[]>> => {
    const byMonitor = new Map<string, string[]>();
    if (ids.length === 0) {
      return byMonitor;
    }
    const rows = await run.rows<{ monitor_id: string; name: string }>(
      sql`SELECT ${monitorTags.monitorId} AS monitor_id, ${tags.name} AS name FROM ${monitorTags} JOIN ${tags} ON ${tags.id} = ${monitorTags.tagId} WHERE ${inArray(monitorTags.monitorId, [...ids])}`
    );
    for (const row of rows) {
      const names = byMonitor.get(row.monitor_id) ?? [];
      names.push(row.name);
      byMonitor.set(row.monitor_id, names);
    }
    for (const names of byMonitor.values()) {
      names.sort(compareCodePoints);
    }
    return byMonitor;
  };

  /** The channels these monitors select, by monitor id, in id order. */
  const channelsOf = async (
    run: Executor,
    ids: readonly string[]
  ): Promise<Map<string, string[]>> => {
    const byMonitor = new Map<string, string[]>();
    if (ids.length === 0) {
      return byMonitor;
    }
    const rows = await run.rows<{ channel_id: string; monitor_id: string }>(
      sql`SELECT ${monitorChannels.monitorId} AS monitor_id, ${monitorChannels.channelId} AS channel_id FROM ${monitorChannels} WHERE ${inArray(monitorChannels.monitorId, [...ids])}`
    );
    for (const row of rows) {
      const selected = byMonitor.get(row.monitor_id) ?? [];
      selected.push(row.channel_id);
      byMonitor.set(row.monitor_id, selected);
    }
    for (const selected of byMonitor.values()) {
      selected.sort(compareCodePoints);
    }
    return byMonitor;
  };

  /** The probes these monitors are checked from, by monitor id, in the order the probes were made. */
  const probesOf = async (
    run: Executor,
    ids: readonly string[]
  ): Promise<Map<string, string[]>> => {
    const byMonitor = new Map<string, string[]>();
    if (ids.length === 0) {
      return byMonitor;
    }
    const rows = await run.rows<{ monitor_id: string; probe_id: string }>(
      sql`SELECT ${monitorProbes.monitorId} AS monitor_id, ${monitorProbes.probeId} AS probe_id FROM ${monitorProbes} JOIN ${probes} ON ${probes.id} = ${monitorProbes.probeId} WHERE ${inArray(monitorProbes.monitorId, [...ids])} ORDER BY ${probes.createdAt}, ${probes.id}`
    );
    for (const row of rows) {
      const selected = byMonitor.get(row.monitor_id) ?? [];
      selected.push(row.probe_id);
      byMonitor.set(row.monitor_id, selected);
    }
    return byMonitor;
  };

  /** The monitors these monitors depend on, by monitor id, in id order. */
  const dependenciesOf = async (
    run: Executor,
    ids: readonly string[]
  ): Promise<Map<string, string[]>> => {
    const byMonitor = new Map<string, string[]>();
    if (ids.length === 0) {
      return byMonitor;
    }
    const rows = await run.rows<{ depends_on_id: string; monitor_id: string }>(
      sql`SELECT ${monitorDependencies.monitorId} AS monitor_id, ${monitorDependencies.dependsOnId} AS depends_on_id FROM ${monitorDependencies} WHERE ${inArray(monitorDependencies.monitorId, [...ids])} ORDER BY ${monitorDependencies.dependsOnId}`
    );
    for (const row of rows) {
      const named = byMonitor.get(row.monitor_id) ?? [];
      named.push(row.depends_on_id);
      byMonitor.set(row.monitor_id, named);
    }
    return byMonitor;
  };

  const read = async (
    run: Executor,
    where: ReturnType<typeof sql>
  ): Promise<StoredMonitor[]> =>
    monitorsOf(run, await selectMonitors(run, where));

  const monitorsOf = async (
    run: Executor,
    rows: readonly MonitorRow[]
  ): Promise<StoredMonitor[]> => {
    const ids = rows.map((row) => row.id);
    const [tagNames, selected, checkedFrom, dependsOn] = await Promise.all([
      tagsOf(run, ids),
      channelsOf(run, ids),
      probesOf(run, ids),
      dependenciesOf(run, ids),
    ]);
    return rows.map((row) => {
      const named = dependsOn.get(row.id);
      return {
        ...toMonitor(
          row,
          tagNames.get(row.id) ?? [],
          selected.get(row.id) ?? [],
          checkedFrom.get(row.id) ?? [],
          now()
        ),
        // Absent when it depends on none, as the schema reads it.
        ...(named && { dependsOn: named }),
      };
    });
  };

  const findOne = async (
    run: Executor,
    id: string
  ): Promise<StoredMonitor | undefined> => {
    const [found] = await read(run, sql`WHERE ${monitors.id} = ${id}`);
    return found;
  };

  /** The monitor a write in this transaction left. */
  const written = async (run: Executor, id: string): Promise<Monitor> => {
    const found = await findOne(run, id);
    if (!(found && isReadable(found))) {
      throw new Error(`the monitor ${id} was not stored`);
    }
    return found;
  };

  /** The group's id, creating the row on its first use. */
  const groupIdFor = async (run: Executor, name: string | undefined) => {
    if (name === undefined) {
      return null;
    }
    const named = sql`SELECT ${groups.id} AS id FROM ${groups} WHERE ${groups.name} = ${name}`;
    const [found] = await run.rows<{ id: string }>(named);
    if (found) {
      return found.id;
    }
    // Another write may make the same group at this moment.
    await run.run(
      sql`INSERT INTO ${groups} (${column("id")}, ${column("name")}, ${column("created_at")}) VALUES (${newId()}, ${name}, ${now()}) ON CONFLICT (${column("name")}) DO NOTHING`
    );
    const [made] = await run.rows<{ id: string }>(named);
    return made?.id ?? null;
  };

  /** Replaces the monitor's tag links with these names, creating tag rows on first use. */
  const linkTags = async (
    run: Executor,
    monitorId: string,
    names: readonly string[]
  ) => {
    await run.run(
      sql`DELETE FROM ${monitorTags} WHERE ${monitorTags.monitorId} = ${monitorId}`
    );
    const wanted = [...new Set(names)];
    if (wanted.length === 0) {
      return;
    }
    await run.run(
      sql`INSERT INTO ${tags} (${column("id")}, ${column("name")}) VALUES ${sql.join(
        wanted.map((name) => sql`(${newId()}, ${name})`),
        sql`, `
      )} ON CONFLICT (${column("name")}) DO NOTHING`
    );
    const rows = await run.rows<{ id: string }>(
      sql`SELECT ${tags.id} AS id FROM ${tags} WHERE ${inArray(tags.name, wanted)}`
    );
    await run.run(
      sql`INSERT INTO ${monitorTags} (${column("monitor_id")}, ${column("tag_id")}) VALUES ${sql.join(
        rows.map((row) => sql`(${monitorId}, ${row.id})`),
        sql`, `
      )}`
    );
  };

  /** Makes the monitor's channel selection these; one it keeps still knows what it was told, and one that no longer exists is skipped. */
  const linkChannels = async (
    run: Executor,
    monitorId: string,
    ids: readonly string[]
  ) => {
    const wanted = [...new Set(ids)];
    const own = sql`${monitorChannels.monitorId} = ${monitorId}`;
    await dropChannels(
      run,
      wanted.length === 0
        ? own
        : sql`${own} AND NOT ${inArray(monitorChannels.channelId, wanted)}`
    );
    if (wanted.length === 0) {
      return;
    }
    await run.run(
      sql`INSERT INTO ${monitorChannels} (${column("monitor_id")}, ${column("channel_id")}, ${column("told_down")}, ${column("told_slow")}) SELECT ${monitorId}, ${channels.id}, ${lastWordDown(run, monitorId, channels.id)}, ${lastWordSlow(run, monitorId, channels.id)} FROM ${channels} WHERE ${inArray(channels.id, wanted)} ON CONFLICT DO NOTHING`
    );
  };

  /** Replaces the probes the monitor is checked from; a probe that no longer exists is skipped. */
  const linkProbes = async (
    run: Executor,
    monitorId: string,
    locations: readonly string[] | undefined
  ) => {
    await run.run(
      sql`DELETE FROM ${monitorProbes} WHERE ${monitorProbes.monitorId} = ${monitorId}`
    );
    const wanted = [
      ...new Set((locations ?? []).filter((id) => id !== mainLocation)),
    ];
    if (wanted.length === 0) {
      return;
    }
    await run.run(
      sql`INSERT INTO ${monitorProbes} (${column("monitor_id")}, ${column("probe_id")}) SELECT ${monitorId}, ${probes.id} FROM ${probes} WHERE ${inArray(probes.id, wanted)}`
    );
  };

  /** Replaces the monitors the monitor depends on; one that no longer exists, and the monitor itself, are skipped. */
  const linkDependencies = async (
    run: Executor,
    monitorId: string,
    dependsOn: readonly string[] | undefined
  ) => {
    await run.run(
      sql`DELETE FROM ${monitorDependencies} WHERE ${monitorDependencies.monitorId} = ${monitorId}`
    );
    const wanted = [...new Set(dependsOn ?? [])].filter(
      (id) => id !== monitorId
    );
    if (wanted.length === 0) {
      return;
    }
    await run.run(
      sql`INSERT INTO ${monitorDependencies} (${column("monitor_id")}, ${column("depends_on_id")}) SELECT ${monitorId}, ${monitors.id} FROM ${monitors} WHERE ${inArray(monitors.id, wanted)}`
    );
  };

  /** Drops every group and tag no monitor carries any more. */
  const pruneEmpty = async (run: Executor) => {
    await run.run(
      sql`DELETE FROM ${groups} WHERE ${groups.id} NOT IN (SELECT ${monitors.groupId} FROM ${monitors} WHERE ${monitors.groupId} IS NOT NULL)`
    );
    await run.run(
      sql`DELETE FROM ${tags} WHERE ${tags.id} NOT IN (SELECT ${monitorTags.tagId} FROM ${monitorTags})`
    );
  };

  /** Writes one new monitor inside a transaction. */
  const insertOne = async (
    tx: Executor,
    input: MonitorFields,
    credentials: string | undefined,
    id = newId(),
    managed?: ManagedBy
  ): Promise<Monitor> => {
    const time = now();
    const groupId = await groupIdFor(tx, input.group);
    const placed = placementOf(input);
    const added = await tx.run(
      sql`INSERT INTO ${monitors} (${column("id")}, ${column("name")}, ${column("description")}, ${column("check_type")}, ${column("target")}, ${column("config")}, ${column("interval_ms")}, ${column("timeout_ms")}, ${column("retries")}, ${column("degraded_ms")}, ${column("retention_days")}, ${column("events")}, ${column("reminder_ms")}, ${column("from_main")}, ${column("confirmations")}, ${column("failure_threshold")}, ${column("success_threshold")}, ${column("share_credentials")}, ${column("credentials")}, ${column("heartbeat_token")}, ${column("paused")}, ${column("group_id")}, ${column("created_at")}, ${column("updated_at")}, ${column("source")}, ${column("source_key")}) VALUES (${id}, ${input.name}, ${input.description ?? null}, ${input.config.type}, ${targetOf(input.config) ?? null}, ${JSON.stringify(input.config)}, ${input.intervalMs}, ${input.timeoutMs}, ${input.retries}, ${input.degradedMs ?? null}, ${input.retentionDays ?? null}, ${JSON.stringify(input.events)}, ${input.reminderMs ?? null}, ${placed.fromMain}, ${placed.confirmations}, ${input.failureThreshold ?? 1}, ${input.successThreshold ?? 1}, ${placed.share}, ${credentials ?? null}, ${isCalled(input.config.type) ? newToken() : null}, ${0}, ${groupId}, ${time}, ${time}, ${managed?.source ?? null}, ${managed?.key ?? null}) ON CONFLICT (${column("source")}, ${column("source_key")}) DO NOTHING`
    );
    // Another apply of the file added the key first.
    if (added === 0) {
      throw new ChangedSince();
    }
    await linkTags(tx, id, input.tags);
    await linkChannels(tx, id, input.channels);
    await linkProbes(tx, id, input.locations);
    await linkDependencies(tx, id, input.dependsOn);
    return written(tx, id);
  };

  const drops: Readonly<
    Record<Stale, (tx: Executor, id: string) => Promise<unknown>>
  > = {
    alerts: (tx, id) => alertsRepository(tx).close(id),
    certificate: (tx, id) => certificatesRepository(tx).remove(id),
    registration: (tx, id) => registrationsRepository(tx).remove(id),
  };

  /** A write that changes nothing, which counts the monitors that exist and holds them until the transaction ends. */
  const hold = (tx: Executor, ids: readonly string[]) =>
    tx.run(
      sql`UPDATE ${monitors} SET ${column("updated_at")} = ${monitors.updatedAt} WHERE ${inArray(monitors.id, [...ids])}`
    );

  /** Runs a change by hand once none of the monitors is a file's, held so that no file takes one meanwhile. */
  const byHand = <T>(
    ids: readonly string[],
    change: (tx: Executor, held: number) => Promise<T>
  ): Promise<T> =>
    executor.transaction(async (tx) => {
      const held = await hold(tx, ids);
      const [managed] = await tx.rows<{ id: string }>(
        sql`SELECT ${monitors.id} AS id FROM ${monitors} WHERE ${inArray(monitors.id, [...ids])} AND ${monitors.source} IS NOT NULL LIMIT 1`
      );
      if (managed) {
        throw new ManagedMonitorError(managed.id);
      }
      return await change(tx, held);
    });

  /** Writes one monitor's fields inside a transaction; nothing when there is no such monitor. */
  const updateOne = async (
    tx: Executor,
    id: string,
    input: MonitorFields,
    credentials: string | undefined,
    options: SaveOptions = {}
  ): Promise<Monitor | undefined> => {
    const [existing] = await tx.rows<
      Pick<
        MonitorRow,
        | "config"
        | "created_at"
        | "interval_ms"
        | "past_gap_limits"
        | "paused"
        | "paused_at"
        | "resume_at"
      > & { token: string | null }
    >(
      sql`SELECT ${monitors.heartbeatToken} AS token, ${monitors.createdAt} AS created_at, ${monitors.paused} AS paused, ${monitors.pausedAt} AS paused_at, ${monitors.resumeAt} AS resume_at, ${monitors.config} AS config, ${monitors.intervalMs} AS interval_ms, ${monitors.pastGapLimits} AS past_gap_limits FROM ${monitors} WHERE ${monitors.id} = ${id}`
    );
    if (!existing) {
      return;
    }
    // A heartbeat or external alert monitor keeps its URL unless asked to renew it; any other check type has none.
    let token: string | null = null;
    if (isCalled(input.config.type)) {
      token =
        existing.token === null || options.renewHeartbeatToken
          ? newToken()
          : existing.token;
    }
    const groupId = await groupIdFor(tx, input.group);
    const placed = placementOf(input);
    const time = now();
    const past = pastGapLimitsAfter(existing, input, time);
    const kept = keptBySave(existing, time);
    await tx.run(
      sql`UPDATE ${monitors} SET ${column("name")} = ${input.name}, ${column("description")} = ${input.description ?? null}, ${column("check_type")} = ${input.config.type}, ${column("target")} = ${targetOf(input.config) ?? null}, ${column("config")} = ${JSON.stringify(input.config)}, ${column("interval_ms")} = ${input.intervalMs}, ${column("timeout_ms")} = ${input.timeoutMs}, ${column("retries")} = ${input.retries}, ${column("degraded_ms")} = ${input.degradedMs ?? null}, ${column("retention_days")} = ${input.retentionDays ?? null}, ${column("events")} = ${JSON.stringify(input.events)}, ${column("reminder_ms")} = ${input.reminderMs ?? null}, ${column("from_main")} = ${placed.fromMain}, ${column("confirmations")} = ${placed.confirmations}, ${column("failure_threshold")} = ${input.failureThreshold ?? 1}, ${column("success_threshold")} = ${input.successThreshold ?? 1}, ${column("share_credentials")} = ${placed.share}, ${column("credentials")} = ${credentials ?? null}, ${column("heartbeat_token")} = ${token}, ${column("group_id")} = ${groupId}, ${column("past_gap_limits")} = ${JSON.stringify(past)}, ${column("created_at")} = ${kept.created_at}, ${column("paused")} = ${kept.paused}, ${column("paused_at")} = ${kept.paused_at}, ${column("resume_at")} = ${kept.resume_at}, ${column("updated_at")} = ${time} WHERE ${monitors.id} = ${id}`
    );
    for (const each of options.stale ?? []) {
      // biome-ignore lint/performance/noAwaitInLoops: one statement after another on the transaction's connection
      await drops[each](tx, id);
    }
    await linkTags(tx, id, input.tags);
    await linkChannels(tx, id, input.channels);
    await linkProbes(tx, id, input.locations);
    await linkDependencies(tx, id, input.dependsOn);
    await pruneEmpty(tx);
    return written(tx, id);
  };

  /** Whether it is as it was read. A damaged time says nothing of a change: one below zero or past every whole number, as SQLite sorts text, or a fraction. */
  const unchanged = ({ id, seenAt }: SeenMonitor) =>
    sql`${monitors.id} = ${id} AND (${monitors.updatedAt} = ${seenAt} OR ${monitors.updatedAt} NOT BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER} OR ${monitors.updatedAt} <> CAST(${monitors.updatedAt} AS BIGINT))`;

  /** Holds a monitor a file changes as it was read, and marks it the file's; throws when it changed since. */
  const claim = async (
    tx: Executor,
    seen: SeenMonitor,
    { key, source }: ManagedBy
  ) => {
    const claimed = await tx.run(
      sql`UPDATE ${monitors} SET ${column("source")} = ${source}, ${column("source_key")} = ${key} WHERE ${unchanged(seen)} AND NOT EXISTS (SELECT 1 FROM ${monitors} WHERE ${monitors.source} = ${source} AND ${monitors.sourceKey} = ${key} AND ${monitors.id} <> ${seen.id})`
    );
    if (claimed === 0) {
      throw new ChangedSince();
    }
  };

  /** Holds these monitors for their deletion, then their open outages, before what tells of them: a write that opens or ends an outage takes the three in this order. */
  const holdDeleted = async (tx: Executor, ids: readonly string[]) => {
    if (tx.backend === "postgres" && ids.length > 0) {
      await tx.rows(
        sql`SELECT ${monitors.id} FROM ${monitors} WHERE ${inArray(monitors.id, [...ids])} ORDER BY ${monitors.id} FOR UPDATE`
      );
      await tx.rows(
        sql`SELECT ${outages.monitorId} FROM ${outages} WHERE ${inArray(outages.monitorId, [...ids])} AND ${outages.endedAt} IS NULL ORDER BY ${outages.monitorId} FOR UPDATE`
      );
    }
  };

  const applyManaged = async ({ create, remove, update }: ManagedChanges) => {
    try {
      await executor.transaction(async (tx) => {
        await holdDeleted(
          tx,
          remove.map(({ id }) => id)
        );
        for (const each of remove) {
          // biome-ignore lint/performance/noAwaitInLoops: one statement after another on the transaction's connection
          await dropChannels(
            tx,
            sql`${monitorChannels.monitorId} = ${each.id}`
          );
          const gone = await tx.run(
            sql`DELETE FROM ${monitors} WHERE ${unchanged(each)}`
          );
          if (gone === 0) {
            throw new ChangedSince();
          }
        }
        for (const each of update) {
          // biome-ignore lint/performance/noAwaitInLoops: as above
          await claim(tx, each, each.managed);
          await updateOne(tx, each.id, each.fields, each.credentials, {
            stale: each.stale,
          });
        }
        for (const each of create) {
          // biome-ignore lint/performance/noAwaitInLoops: as above
          await insertOne(
            tx,
            each.fields,
            each.credentials,
            each.id,
            each.managed
          );
        }
        // Once all of them are there: one may depend on another written after it.
        for (const { fields, id } of [...update, ...create]) {
          if (fields.dependsOn) {
            // biome-ignore lint/performance/noAwaitInLoops: as above
            await linkDependencies(tx, id, fields.dependsOn);
          }
        }
        await pruneEmpty(tx);
      });
      return true;
    } catch (error) {
      if (error instanceof ChangedSince) {
        return false;
      }
      throw error;
    }
  };

  /** Pauses the named monitors, or gives those already paused their new end, and ends their open outages; answers how many changed. */
  const pause = (ids: readonly string[], durationMs?: number) =>
    executor.transaction(async (tx) => {
      if (ids.length === 0) {
        return 0;
      }
      const time = now();
      const resumeAt = durationMs === undefined ? null : time + durationMs;
      const rows = await tx.rows<{ id: string }>(
        sql`SELECT ${monitors.id} AS id FROM ${monitors} WHERE ${inArray(monitors.id, [...ids])} AND (${monitors.paused} = 0 OR ${resumeAt === null ? sql`${monitors.resumeAt} IS NOT NULL` : sql`1 = 1`})`
      );
      if (rows.length === 0) {
        return 0;
      }
      const changed = rows.map((row) => row.id);
      await tx.run(
        sql`UPDATE ${monitors} SET ${column("paused")} = 1, ${column("paused_at")} = COALESCE(${monitors.pausedAt}, ${time}), ${column("resume_at")} = ${resumeAt}, ${column("updated_at")} = ${time} WHERE ${inArray(monitors.id, changed)}`
      );
      // Paused time is never downtime: the open outage ends when the row says the monitor was paused, in the same write.
      const closed = await tx.rows<{ announced: number | null; id: string }>(
        sql`UPDATE ${outages} SET ${column("ended_at")} = ${endedFrom(outages.startedAt, time)} WHERE ${inArray(outages.monitorId, changed)} AND ${outages.endedAt} IS NULL RETURNING ${outages.monitorId} AS id, ${outages.announcedAt} AS announced`
      );
      await forget(
        tx,
        changed,
        new Set(
          closed.flatMap(({ announced, id }) =>
            announced === null ? [] : [id]
          )
        )
      );
      return changed.length;
    });

  /** Lets the paused monitors the condition holds for run again; answers how many. */
  const resume = (when: SQL) =>
    executor.transaction(async (tx) => {
      const time = now();
      // A write that names the rows first: on Postgres a second resume waits here, then finds them running.
      const rows = await tx.rows<{ id: string }>(
        sql`UPDATE ${monitors} SET ${column("updated_at")} = ${time} WHERE ${monitors.paused} = 1 AND ${when} RETURNING ${monitors.id} AS id`
      );
      if (rows.length === 0) {
        return 0;
      }
      const resumed = inArray(
        monitors.id,
        rows.map(({ id }) => id)
      );
      // The pause closed the outage of a job that was down, and no check follows at once to open one. None opens for a job that ran since, or so shortly before that no check had judged the run.
      await tx.run(
        sql`INSERT INTO ${outages} (${column("monitor_id")}, ${column("started_at")}, ${column("reason")}) SELECT ${outages.monitorId}, ${time}, ${outages.reason} FROM ${outages} JOIN ${monitors} ON ${monitors.id} = ${outages.monitorId} WHERE ${resumed} AND ${monitors.checkType} = ${"heartbeat"} AND ${outages.endedAt} = ${monitors.pausedAt} AND NOT EXISTS (SELECT 1 FROM ${heartbeats} WHERE ${heartbeats.monitorId} = ${monitors.id} AND ${heartbeats.arrivedAt} >= ${monitors.pausedAt} - ${unjudgedMs} AND ${heartbeats.failed} = 0) ON CONFLICT DO NOTHING`
      );
      await tx.run(
        sql`UPDATE ${monitors} SET ${column("paused")} = 0, ${column("paused_at")} = NULL, ${column("resume_at")} = NULL WHERE ${resumed}`
      );
      return rows.length;
    });

  /** Moves the update time of those of these monitors the condition holds for; answers how many, the monitors a change reaches. */
  const touch = (run: Executor, ids: readonly string[], when: SQL) =>
    run.run(
      sql`UPDATE ${monitors} SET ${column("updated_at")} = ${now()} WHERE ${inArray(monitors.id, [...ids])} AND ${when}`
    );
  const selects = (channelId: string) =>
    sql`EXISTS (SELECT 1 FROM ${monitorChannels} WHERE ${monitorChannels.monitorId} = ${monitors.id} AND ${monitorChannels.channelId} = ${channelId})`;
  const carries = (tagId: string) =>
    sql`EXISTS (SELECT 1 FROM ${monitorTags} WHERE ${monitorTags.monitorId} = ${monitors.id} AND ${monitorTags.tagId} = ${tagId})`;
  const tagIdOf = async (run: Executor, name: string) => {
    const [row] = await run.rows<{ id: string }>(
      sql`SELECT ${tags.id} AS id FROM ${tags} WHERE ${tags.name} = ${name}`
    );
    return row?.id;
  };

  return {
    addChannel: (ids, channelId) =>
      byHand(ids, async (tx) => {
        const [channel] = await tx.rows<{ id: string }>(
          sql`SELECT ${channels.id} AS id FROM ${channels} WHERE ${channels.id} = ${channelId}`
        );
        if (!channel) {
          return;
        }
        const lacks = sql`NOT ${selects(channelId)}`;
        const count = await touch(tx, ids, lacks);
        await tx.run(
          sql`INSERT INTO ${monitorChannels} (${column("monitor_id")}, ${column("channel_id")}, ${column("told_down")}, ${column("told_slow")}) SELECT ${monitors.id}, ${channelId}, ${lastWordDown(tx, monitors.id, channelId)}, ${lastWordSlow(tx, monitors.id, channelId)} FROM ${monitors} WHERE ${inArray(monitors.id, [...ids])} AND ${lacks}`
        );
        return count;
      }),
    addTag: (ids, name) =>
      byHand(ids, async (tx) => {
        const lacks = sql`NOT EXISTS (SELECT 1 FROM ${monitorTags} JOIN ${tags} ON ${tags.id} = ${monitorTags.tagId} WHERE ${monitorTags.monitorId} = ${monitors.id} AND ${tags.name} = ${name})`;
        const [full] = await tx.rows<{ id: string }>(
          sql`SELECT ${monitors.id} AS id FROM ${monitors} WHERE ${inArray(monitors.id, [...ids])} AND ${lacks} AND (SELECT COUNT(*) FROM ${monitorTags} WHERE ${monitorTags.monitorId} = ${monitors.id}) >= ${tagsMax}`
        );
        if (full) {
          return;
        }
        const count = await touch(tx, ids, lacks);
        if (count === 0) {
          return 0;
        }
        const tagId = (await tagIdOf(tx, name)) ?? newId();
        await tx.run(
          sql`INSERT INTO ${tags} (${column("id")}, ${column("name")}) VALUES (${tagId}, ${name}) ON CONFLICT (${column("name")}) DO NOTHING`
        );
        await tx.run(
          sql`INSERT INTO ${monitorTags} (${column("monitor_id")}, ${column("tag_id")}) SELECT ${monitors.id}, ${tagId} FROM ${monitors} WHERE ${inArray(monitors.id, [...ids])} AND NOT ${carries(tagId)}`
        );
        return count;
      }),
    applyManaged,
    tellingNoOne: async (unmanagedOnly = false) =>
      (
        await executor.rows<{ id: string }>(
          sql`SELECT ${monitors.id} AS id FROM ${monitors} WHERE ${await tellsNoOne(executor)}${unmanagedOnly ? sql` AND ${monitors.source} IS NULL` : sql``}`
        )
      ).map(({ id }) => id),
    choices: async () => {
      const rows = await executor.rows<{
        id: string;
        name: string;
        target: string | null;
      }>(
        sql`SELECT ${monitors.id} AS id, ${monitors.name} AS name, ${monitors.target} AS target FROM ${monitors} ORDER BY ${monitors.createdAt}, ${monitors.id}`
      );
      return rows.map((row) => ({
        id: row.id,
        name: row.name,
        target: row.target ?? undefined,
      }));
    },
    create: (input, credentials) =>
      executor.transaction((tx) => insertOne(tx, input, credentials)),
    credentialsOf: async (id) => {
      const [row] = await executor.rows<{ credentials: string | null }>(
        sql`SELECT ${monitors.credentials} AS credentials FROM ${monitors} WHERE ${monitors.id} = ${id}`
      );
      return row?.credentials ?? undefined;
    },
    find: (id) => findOne(executor, id),
    findSealed: async (id) => {
      const [row] = await executor.rows<{
        config: string;
        credentials: string | null;
      }>(
        sql`SELECT ${monitors.config} AS config, ${monitors.credentials} AS credentials FROM ${monitors} WHERE ${monitors.id} = ${id}`
      );
      return (
        row && {
          config: monitorConfigSchema.safeParse(parseJson(row.config)).data,
          credentials: row.credentials ?? undefined,
        }
      );
    },
    heartbeatTokenOf: async (id) => {
      const [row] = await executor.rows<{ token: string | null }>(
        sql`SELECT ${monitors.heartbeatToken} AS token FROM ${monitors} WHERE ${monitors.id} = ${id}`
      );
      return row?.token ?? undefined;
    },
    idOfToken: async (token) => {
      const [row] = await executor.rows<{ id: string }>(
        sql`SELECT ${monitors.id} AS id FROM ${monitors} WHERE ${monitors.heartbeatToken} = ${token} LIMIT 1`
      );
      return row?.id;
    },
    list: () => read(executor, sql``),
    listSealed: async () => {
      const rows = await selectMonitors(executor, sql``, true);
      return {
        credentials: new Map(
          rows.flatMap(({ credentials, id }) =>
            credentials ? [[id, credentials]] : []
          )
        ),
        monitors: await monitorsOf(executor, rows),
      };
    },
    organization: async () => {
      const [groupRows, tagRows] = await Promise.all([
        executor.rows<{ name: string }>(
          sql`SELECT ${groups.name} AS name FROM ${groups}`
        ),
        executor.rows<{ name: string }>(
          sql`SELECT ${tags.name} AS name FROM ${tags}`
        ),
      ]);
      const names = (rows: { name: string }[]) =>
        rows.map((row) => row.name).sort(compareCodePoints);
      return { groups: names(groupRows), tags: names(tagRows) };
    },
    pause,
    release: async (id) =>
      (await executor.run(
        sql`UPDATE ${monitors} SET ${column("source")} = NULL, ${column("source_key")} = NULL, ${column("updated_at")} = ${now()} WHERE ${monitors.id} = ${id} AND ${monitors.source} IS NOT NULL`
      )) > 0,
    remove: (ids) =>
      byHand(ids, async (tx) => {
        if (ids.length === 0) {
          return 0;
        }
        const existing = await tx.rows<{ id: string }>(
          sql`SELECT ${monitors.id} AS id FROM ${monitors} WHERE ${inArray(monitors.id, [...ids])}`
        );
        if (existing.length === 0) {
          return 0;
        }
        await holdDeleted(tx, ids);
        await dropChannels(tx, inArray(monitorChannels.monitorId, [...ids]));
        await tx.run(
          sql`DELETE FROM ${monitors} WHERE ${inArray(
            monitors.id,
            existing.map((row) => row.id)
          )}`
        );
        await pruneEmpty(tx);
        return existing.length;
      }),
    removeChannel: (ids, channelId) =>
      byHand(ids, async (tx) => {
        const count = await touch(tx, ids, selects(channelId));
        await dropChannels(
          tx,
          sql`${monitorChannels.channelId} = ${channelId} AND ${inArray(monitorChannels.monitorId, [...ids])}`
        );
        return count;
      }),
    removeTag: (ids, name) =>
      byHand(ids, async (tx) => {
        const tagId = await tagIdOf(tx, name);
        if (tagId === undefined) {
          return 0;
        }
        const count = await touch(tx, ids, carries(tagId));
        await tx.run(
          sql`DELETE FROM ${monitorTags} WHERE ${monitorTags.tagId} = ${tagId} AND ${inArray(monitorTags.monitorId, [...ids])}`
        );
        await pruneEmpty(tx);
        return count;
      }),
    resume: (ids) =>
      ids.length === 0
        ? Promise.resolve(0)
        : resume(inArray(monitors.id, [...ids])),
    pullBack: () => {
      const time = now();
      return executor.run(
        sql`UPDATE ${monitors} SET ${column("updated_at")} = ${time} WHERE ${monitors.updatedAt} > ${time}`
      );
    },
    resumeDue: () => resume(sql`${monitors.resumeAt} <= ${now()}`),
    setGroup: (ids, name, existing = false) =>
      byHand(ids, async (tx, held) => {
        if (existing && held < new Set(ids).size) {
          return;
        }
        const groupId = await groupIdFor(tx, name);
        const elsewhere =
          groupId === null
            ? sql`${monitors.groupId} IS NOT NULL`
            : sql`(${monitors.groupId} IS NULL OR ${monitors.groupId} <> ${groupId})`;
        const count = await tx.run(
          sql`UPDATE ${monitors} SET ${column("group_id")} = ${groupId}, ${column("updated_at")} = ${now()} WHERE ${inArray(monitors.id, [...ids])} AND ${elsewhere}`
        );
        await pruneEmpty(tx);
        return count;
      }),
    update: (id, input, credentials, options) =>
      byHand([id], (tx) => updateOne(tx, id, input, credentials, options)),
  };
}

/** A heartbeat monitor's token: 16 random bytes as base64url. */
export function newHeartbeatToken(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString(
    "base64url"
  );
}

/** The location columns of a monitor saved with these fields: the main location checks it unless its locations leave it out, one confirmation and no sharing by default. */
function placementOf(
  input: Pick<MonitorFields, "confirmations" | "locations" | "shareCredentials">
) {
  return {
    confirmations: input.confirmations ?? 1,
    fromMain:
      input.locations === undefined || input.locations.includes(mainLocation)
        ? 1
        : 0,
    share: input.shareCredentials ? 1 : 0,
  };
}

/** A monitor's locations as stored: absent when it is the main location alone, which a monitor whose last probe was deleted falls back to. */
function locationsFrom(
  fromMain: boolean,
  probeIds: readonly string[]
): string[] | undefined {
  if (probeIds.length === 0) {
    return;
  }
  return fromMain ? [mainLocation, ...probeIds] : [...probeIds];
}

/** Without the default a posted monitor has, which would read events that are not JSON as every event. */
const storedEvents = monitorFieldsSchema.shape.events.unwrap();
const storedGapLimits = z.array(gapLimitSchema);
const storedPart = monitorFieldsSchema
  .pick({ config: true })
  .extend({ events: storedEvents, pastGapLimits: storedGapLimits });

/** The parts of a row that holds a damaged one, each read by itself, so damage elsewhere never leaves a repaired monitor silent; damaged itself, every event is on. */
const partsAlone = (stored: {
  readonly events: unknown;
  readonly pastGapLimits: unknown;
}) => ({
  events: storedEvents.safeParse(stored.events).data ?? [...monitorEventKinds],
  pastGapLimits: storedGapLimits.safeParse(stored.pastGapLimits).data ?? [],
});

/** Past gap limits but those a clock since set back ended after `now`, which would hold over the checks to come. */
const pastAt = (limits: readonly GapLimit[], now: number) =>
  limits.filter((each) => each.until <= now);

const cronOf = (config: MonitorFields["config"]) =>
  config.type === "heartbeat" && config.schedule.kind === "cron"
    ? config.schedule.expression
    : undefined;

/** The past gap limits of a monitor saved with these fields at `now`: the one it had joins them when it changes. */
function pastGapLimitsAfter(
  row: Pick<MonitorRow, "config" | "interval_ms" | "past_gap_limits">,
  input: Pick<MonitorFields, "config" | "intervalMs">,
  now: number
): GapLimit[] {
  const past = pastAt(
    storedGapLimits.safeParse(parseJson(row.past_gap_limits)).data ?? [],
    now
  );
  const config = monitorFieldsSchema.shape.config.safeParse(
    parseJson(row.config)
  );
  const interval = positive.safeParse(row.interval_ms);
  if (!(config.success && interval.success)) {
    // How long its checks were apart is not known; the save is how an operator repairs it.
    return past;
  }
  const limitMs = gapLimitMs({
    config: config.data,
    intervalMs: interval.data,
  });
  // Moved days off leave the longest silence as it was, and change where it lies.
  return limitMs === gapLimitMs(input) &&
    cronOf(config.data) === cronOf(input.config)
    ? past
    : [...past, { limitMs, until: now }].slice(-pastGapLimitsKept);
}

const whole = z.int().min(0);
const positive = z.int().min(1);
const flag = whole.max(1);

/** What each number column may hold, which SQLite does not hold a hand write to: whole, above zero for the two a check waits by, and 0 or 1 for a flag. */
const storedNumbers = z.object({
  confirmations: whole,
  created_at: whole,
  degraded_ms: whole.nullable(),
  failure_threshold: whole,
  from_main: flag,
  interval_ms: positive,
  paused: flag,
  paused_at: whole.nullable(),
  reminder_ms: whole.nullable(),
  resume_at: whole.nullable(),
  retention_days: whole.nullable(),
  retries: whole,
  share_credentials: flag,
  success_threshold: whole,
  timeout_ms: positive,
  updated_at: whole,
});

/** The same for a row read in part. Built once: built for each row, it takes longer than the read. */
const someNumbers = storedNumbers.partial();

/** What a damaged one of them reads as: as on a new monitor, so a repaired one runs, and no secret goes to a probe. */
const newNumbers = (now: number): z.infer<typeof storedNumbers> => ({
  confirmations: 1,
  created_at: now,
  degraded_ms: null,
  failure_threshold: 1,
  from_main: 1,
  interval_ms: monitorDefaults.intervalMs,
  paused: 0,
  paused_at: null,
  reminder_ms: null,
  resume_at: null,
  retention_days: null,
  retries: monitorDefaults.retries,
  share_credentials: 0,
  success_threshold: 1,
  timeout_ms: monitorDefaults.timeoutMs,
  updated_at: now,
});

/** The row with each damaged number read as above, and what the first such column breaks. */
function withNumbers<Row extends object>(row: Row, now: number) {
  const { error } = someNumbers.safeParse(row);
  if (!error) {
    return { issue: undefined, row };
  }
  const damaged = new Set(error.issues.map(({ path }) => path[0]));
  const read = Object.entries(newNumbers(now)).filter(([column]) =>
    damaged.has(column)
  );
  return {
    issue: issueOf(error.issues[0], row),
    row: { ...row, ...Object.fromEntries(read) },
  };
}

/** The columns a save leaves as they are, but for one that holds no number, which it repairs: a monitor that runs has no pause. */
function keptBySave(
  row: Pick<MonitorRow, "created_at" | "paused" | "paused_at" | "resume_at">,
  now: number
) {
  const kept = withNumbers(row, now).row;
  return kept.paused ? kept : { ...kept, paused_at: null, resume_at: null };
}

function toMonitor(
  stored: MonitorRow,
  tagNames: string[],
  channelIds: string[],
  probeIds: string[],
  now: number
): StoredMonitor {
  const { issue, row } = withNumbers(stored, now);
  const input = {
    config: parseJson(row.config),
    events: parseJson(row.events),
    pastGapLimits: parseJson(row.past_gap_limits),
  };
  const parts = storedPart.safeParse(input);
  const { events, pastGapLimits } = parts.data ?? partsAlone(input);
  const gapLimits = pastAt(pastGapLimits, now);
  const rest = {
    confirmations: row.confirmations === 1 ? undefined : row.confirmations,
    createdAt: row.created_at,
    degradedMs: row.degraded_ms ?? undefined,
    description: row.description ?? undefined,
    events,
    failureThreshold:
      row.failure_threshold === 1 ? undefined : row.failure_threshold,
    group: row.group_name ?? undefined,
    id: row.id,
    intervalMs: row.interval_ms,
    managed:
      row.source === null || row.source_key === null
        ? undefined
        : { key: row.source_key, source: row.source },
    locations: locationsFrom(row.from_main !== 0, probeIds),
    name: row.name,
    pastGapLimits: gapLimits.length === 0 ? undefined : gapLimits,
    paused: row.paused !== 0,
    pausedAt: row.paused_at ?? undefined,
    reminderMs: row.reminder_ms ?? undefined,
    resumeAt: row.resume_at ?? undefined,
    retentionDays: row.retention_days ?? undefined,
    retries: row.retries,
    channels: channelIds,
    shareCredentials: row.share_credentials === 0 ? undefined : true,
    successThreshold:
      row.success_threshold === 1 ? undefined : row.success_threshold,
    tags: tagNames,
    target: row.target ?? undefined,
    timeoutMs: row.timeout_ms,
    updatedAt: row.updated_at,
  };
  if (parts.success && !issue) {
    return { ...rest, config: parts.data.config };
  }
  return {
    ...rest,
    config: {
      checkType: checkTypeSchema.safeParse(row.check_type).data,
      // A number is named as the API names it: `interval_ms` is `intervalMs`.
      issue: issue
        ? { ...issue, path: issue.path.map((name) => camelCase(`${name}`)) }
        : issueOf(parts.error?.issues[0], input),
      type: "unreadable",
    },
  };
}

const camelCase = (name: string) =>
  name.replace(/_(.)/g, (_, letter: string) => letter.toUpperCase());

/** Plain code unit order: the same on both backends and in the browser, whatever the database collation. */
function compareCodePoints(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

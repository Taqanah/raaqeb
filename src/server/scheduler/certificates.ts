/**
 * The pass that reads due certificates and raises their warnings. A warning is remembered only once
 * its notification is queued, so one that was not is raised again at the next pass, and one held
 * back by a missing channel or a maintenance window still goes later.
 */

import {
  certificateReadDue,
  certificateTarget,
  readCertificate,
  type TlsIo,
} from "@/server/checks/certificate.ts";
import { error as logError, reasonOf } from "@/server/log.ts";
import type { CertificatesRepository } from "@/server/storage/certificates.ts";
import {
  certificateWarningsDue,
  type DueWarning,
  expiryDaysOf,
} from "@/shared/domain/certificates.ts";
import type { CertificateRecord } from "@/shared/schemas/certificate.ts";
import type { Monitor } from "@/shared/schemas/monitor.ts";
import type { MonitorEvent } from "./schedule.ts";

/** What the pass needs of storage; the storage module satisfies it. */
export interface CertificatePassStorage {
  readonly certificates: Pick<
    CertificatesRepository,
    "find" | "list" | "replace" | "warned"
  >;
}

/** What the pass needs of a monitor. */
export type CertificateMonitor = Pick<
  Monitor,
  "channels" | "config" | "events" | "id" | "paused"
>;

/** The pass runs this often; a read is due every 12 hours, so a minute's granularity is plenty. */
export const certificatePeriodMs = 60_000;

/** A read that failed is tried again this long after, so a host that is down costs one connection an hour, not one a pass. */
export const certificateRetryIntervalMs = 60 * 60 * 1000;

export interface CertificatePass {
  /** Waits for the write under way, if any; once the scheduler stops, the last thing the pass does to storage. Never waits for a read. */
  flush: () => Promise<void>;
  /** Resolves once no pass is under way. */
  idle: () => Promise<void>;
  /** On the tick: starts a pass over the monitors as the tick read them when none is under way and the last started a period ago. Never waits for it and never throws; a pass that fails is logged. */
  run: (now: number, monitors: readonly CertificateMonitor[]) => void;
}

export interface CertificatePassOptions {
  /** Whether a maintenance window in progress covers the monitor now: its warning is neither raised nor remembered, so it goes once the window ends; absent, none is covered. */
  readonly covers?: (monitorId: string) => boolean;
  /** Whether the scheduler has stopped; the pass ends at the next monitor and writes nothing more. */
  readonly isStopped: () => boolean;
  /** Called with each certificate warning that falls due, before the record remembers it was sent, so a warning is sent at least once. */
  readonly onExpiring?: (
    event: Extract<MonitorEvent, { kind: "certificate_expiring" }>
  ) => Promise<void>;
  /** How often a pass starts. */
  readonly periodMs?: number;
  /** Whether any of the channels takes the warning; one none takes is neither raised nor remembered. Absent, every channel does. */
  readonly takes?: (channelIds: readonly string[]) => Promise<boolean>;
}

export function createCertificatePass(
  storage: CertificatePassStorage,
  io: TlsIo,
  options: CertificatePassOptions
): CertificatePass {
  const period = options.periodMs ?? certificatePeriodMs;
  let startedAt: number | undefined;
  let pass: Promise<void> | undefined;
  let write: Promise<void> | undefined;
  /** Each monitor whose last read failed, and when. */
  const attempts = new Map<string, number>();

  async function readDue(
    now: number,
    monitors: readonly CertificateMonitor[]
  ): Promise<void> {
    const records = await storage.certificates.list();
    const seen = new Map(records.map((record) => [record.monitorId, record]));
    const due = monitors.filter(
      (monitor) =>
        !monitor.paused &&
        certificateTarget(monitor) !== undefined &&
        certificateReadDue(seen.get(monitor.id), now) &&
        !triedLately(attempts.get(monitor.id), now)
    );
    for (const monitor of due) {
      if (options.isStopped()) {
        return;
      }
      // biome-ignore lint/performance/noAwaitInLoops: one connection at a time, so a pass never opens every socket at once
      const record = await readCertificate(monitor, io);
      if (!record) {
        attempts.set(monitor.id, io.now());
        continue;
      }
      // A read that ends after stop writes nothing to a storage about to close.
      if (options.isStopped()) {
        return;
      }
      attempts.delete(monitor.id);
      write = storage.certificates.replace(record);
      try {
        await write;
      } finally {
        write = undefined;
      }
      // Read back with the warnings the repository kept; none when the monitor was deleted meanwhile.
      const stored = await storage.certificates.find(monitor.id);
      if (stored) {
        seen.set(monitor.id, stored);
      }
    }
    await warnDue(now, monitors, seen);
  }

  /** Raises each certificate warning that fell due, then remembers it on the record, so a warning whose notification failed is raised again at the next pass. */
  async function warnDue(
    now: number,
    monitors: readonly CertificateMonitor[],
    seen: ReadonlyMap<string, CertificateRecord>
  ): Promise<void> {
    const { onExpiring } = options;
    if (!onExpiring) {
      return;
    }
    for (const monitor of monitors) {
      const record = seen.get(monitor.id);
      // A covered monitor's warning is neither raised nor remembered, so it goes once the window ends.
      const due =
        record && !options.covers?.(monitor.id)
          ? warningsOf(monitor, record, now)
          : [];
      if (
        !record ||
        due.length === 0 ||
        // biome-ignore lint/performance/noAwaitInLoops: asked only where a warning is due, which is rare
        (await options.takes?.(monitor.channels)) === false
      ) {
        continue;
      }
      for (const each of due) {
        // biome-ignore lint/performance/noAwaitInLoops: each is remembered before the next
        await warn(onExpiring, record, each, now);
      }
    }
  }

  /** Raises one warning and remembers it; neither once the scheduler has stopped. */
  async function warn(
    onExpiring: NonNullable<CertificatePassOptions["onExpiring"]>,
    { fingerprint, monitorId }: CertificateRecord,
    { intermediate, validTo, warning }: DueWarning,
    at: number
  ): Promise<void> {
    if (options.isStopped()) {
      return;
    }
    const event = {
      at,
      intermediate: intermediate?.subject,
      kind: "certificate_expiring",
      monitorId,
      validTo,
      warning,
    } as const;
    if (!(await raised(onExpiring, event)) || options.isStopped()) {
      return;
    }
    write = storage.certificates
      .warned(monitorId, intermediate ?? { fingerprint }, warning)
      .then(() => undefined);
    try {
      await write;
    } finally {
      write = undefined;
    }
  }

  return {
    flush: async () => {
      // The pass logs a write that failed; flush only waits for it.
      await write?.catch(() => undefined);
    },
    idle: async () => {
      await pass;
    },
    run: (now, monitors) => {
      if (
        pass !== undefined ||
        (startedAt !== undefined && now - startedAt < period)
      ) {
        return;
      }
      startedAt = now;
      pass = readDue(now, monitors)
        .catch((error: unknown) => {
          logError(`the certificate pass failed: ${reasonOf(error)}`);
        })
        .finally(() => {
          pass = undefined;
        });
    },
  };
}

/** Hands the warning to the scheduler; answers whether its notification is queued, and logs when it is not. */
async function raised(
  onExpiring: NonNullable<CertificatePassOptions["onExpiring"]>,
  event: Parameters<NonNullable<CertificatePassOptions["onExpiring"]>>[0]
): Promise<boolean> {
  try {
    await onExpiring(event);
    return true;
  } catch (error) {
    logError(
      `the certificate warning of the monitor ${event.monitorId} is raised again at the next pass: ${reasonOf(error)}`
    );
    return false;
  }
}

/** The warnings due for an unpaused monitor with the expiry option, with the event on and a channel selected, at its own threshold; nothing for any other. */
function warningsOf(
  monitor: CertificateMonitor,
  record: CertificateRecord,
  now: number
): DueWarning[] {
  const days = expiryDaysOf(monitor.config);
  // A warning switched off, or with no channel to take it, is neither raised nor remembered, so switching it on or selecting a channel later still sends it.
  if (
    monitor.paused ||
    !monitor.events.includes("certificate_expiring") ||
    monitor.channels.length === 0 ||
    days === undefined
  ) {
    return [];
  }
  return certificateWarningsDue(record, days, now);
}

function triedLately(triedAt: number | undefined, now: number): boolean {
  return triedAt !== undefined && triedAt + certificateRetryIntervalMs > now;
}

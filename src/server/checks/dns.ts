import type { DnsConfig, DnsRecordType } from "@/shared/schemas/monitor.ts";
import { observedMaxLength } from "@/shared/schemas/reason.ts";
import {
  type AttemptIo,
  checkOf,
  failed,
  type MonitorOf,
  up,
} from "./attempts.ts";
import { codeOf, reasonForDnsError } from "./errors.ts";

/** One query as the resolver runs it; `resolver` absent means the system's. */
export interface DnsQuery {
  readonly name: string;
  readonly recordType: DnsRecordType;
  readonly resolver: string | undefined;
  readonly timeoutMs: number;
}

/** The answers of a query, each record as one line of text (`textOfRecords`). */
export type Resolve = (query: DnsQuery) => Promise<readonly string[]>;

/** The I/O a DNS check borrows; tests hand in fakes. */
export interface DnsIo extends AttemptIo {
  readonly resolve: Resolve;
}

export type DnsMonitor = MonitorOf<DnsConfig>;

/** A mail exchange record as the resolver answers it. */
export interface MxRecord {
  readonly exchange: string;
  readonly priority: number;
}

/** What the resolver answers per record type: addresses and names as text, MX as records, TXT as chunk lists. */
export type DnsRecords =
  | readonly string[]
  | readonly MxRecord[]
  | readonly (readonly string[])[];

/** Each record as one line of text: the address or name as is, an MX as its exchange, a TXT as its chunks joined. */
export function textOfRecords(
  recordType: DnsRecordType,
  records: DnsRecords
): string[] {
  const lines: string[] = [];
  for (const record of records) {
    if (typeof record === "string") {
      lines.push(record);
    } else if (recordType === "TXT" && Array.isArray(record)) {
      lines.push(record.join(""));
    } else if ("exchange" in record) {
      lines.push(record.exchange);
    }
  }
  return lines;
}

/** The response code behind each code of c-ares; it names a NOERROR answer with no record of the type no data. */
const responseCodes: Partial<Record<string, string>> = {
  ENODATA: "NOERROR",
  ENOTFOUND: "NXDOMAIN",
  EREFUSED: "REFUSED",
  ESERVFAIL: "SERVFAIL",
};

const mismatch = (expected: string, observed: string) =>
  failed({
    expected: expected.slice(0, observedMaxLength),
    observed: observed.slice(0, observedMaxLength),
    reason: "dns_mismatch",
  });

export const runDnsCheck = checkOf<DnsConfig, DnsIo>(
  async ({ config, timeoutMs }, io) => {
    const { expected, name, recordType, resolver, responseCode } = config;
    const records = await io.resolve({ name, recordType, resolver, timeoutMs });
    if (responseCode !== undefined) {
      return mismatch(responseCode, records.join(", "));
    }
    if (records.length === 0) {
      return failed({ host: name, reason: "dns_failed" });
    }
    return expected === undefined ||
      records.some((record) => sameRecord(recordType, record, expected))
      ? up
      : mismatch(expected, records.join(", "));
  },
  (error, { config: { name, responseCode }, timeoutMs }) => {
    const answered = responseCodes[codeOf(error) ?? ""];
    if (responseCode === undefined || answered === undefined) {
      return reasonForDnsError(error, { name, timeoutMs });
    }
    return answered === responseCode ? up : mismatch(responseCode, answered);
  }
);

/** Names and addresses compare without case, and a trailing dot on either side is not a difference; a TXT record is compared as written. */
function sameRecord(
  recordType: DnsRecordType,
  record: string,
  expected: string
): boolean {
  return recordType === "TXT"
    ? record === expected
    : canonical(record) === canonical(expected);
}

const trailingDot = /\.$/;

function canonical(text: string): string {
  return text.trim().toLowerCase().replace(trailingDot, "");
}

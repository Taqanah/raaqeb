/**
 * Whether a check takes a server's certificate, and the reader of the certificate record, which
 * connects apart from the checks: a failed read leaves the record as it was and is no check's reason.
 */
import {
  type CertificateLife,
  expiryDaysOf,
} from "@/shared/domain/certificates.ts";
import type {
  CertificateRecord,
  IntermediateCertificate,
} from "@/shared/schemas/certificate.ts";
import type {
  IpVersion,
  Monitor,
  StartTlsProtocol,
} from "@/shared/schemas/monitor.ts";
import { observedMaxLength } from "@/shared/schemas/reason.ts";
import { aboutCertificate } from "./errors.ts";

/** Where a certificate is read; `startTls` is the protocol asked to upgrade a plain connection first. */
export interface TlsTarget {
  readonly host: string;
  /** The IP version the monitor keeps to, whose address is read. */
  readonly ipVersion?: IpVersion | undefined;
  readonly port: number;
  readonly startTls?: StartTlsProtocol | undefined;
  readonly timeoutMs: number;
}

/** A distinguished name as the platform hands it over: attribute to value, or values when repeated. */
export type DistinguishedName = Readonly<
  Record<string, string | readonly string[] | undefined>
>;

/** The leaf certificate as the platform hands it over after the handshake; the fields this reader keeps. */
export interface PeerCertificate {
  /** Upper-case hex pairs joined by colons. */
  readonly fingerprint256: string;
  readonly issuer: DistinguishedName;
  /** The next certificate of the chain, as the server sent it or as the platform found its root. */
  readonly issuerCertificate?: PeerCertificate | undefined;
  readonly subject: DistinguishedName;
  /** `DNS:a.example, IP Address:192.0.2.1`; absent when the certificate has none. */
  readonly subjectaltname?: string | undefined;
  /** OpenSSL's text, `Jul 29 22:10:08 2026 GMT`. */
  readonly valid_from: string;
  readonly valid_to: string;
}

/** A completed handshake: the leaf certificate, and what the platform's verification of the chain and the name found, nothing when it passed. */
export interface TlsHandshake {
  readonly peer: PeerCertificate;
  readonly verifyError: unknown;
}

/** Why a check refuses the certificate, as the error the connection then fails with, or nothing: its own dates first, which no setting waives, then what the verification found, unless the monitor trusts any issuer. */
export function certificateError(
  { peer, verifyError }: TlsHandshake,
  trustAnyIssuer: boolean | undefined,
  now: number
): unknown {
  if (now >= Date.parse(peer.valid_to)) {
    return Object.assign(new Error("the certificate has expired"), {
      code: "CERT_HAS_EXPIRED",
    });
  }
  if (now < Date.parse(peer.valid_from)) {
    return Object.assign(new Error("the certificate is not valid yet"), {
      code: "CERT_NOT_YET_VALID",
    });
  }
  // Trusting any issuer skips who signed the certificate, never whether the handshake completed.
  return trustAnyIssuer && aboutCertificate(verifyError)
    ? undefined
    : verifyError;
}

/** Connects with TLS, completes the handshake without verifying, and answers the peer's leaf certificate with its chain; rejects with the runtime error. */
export type ReadTls = (target: TlsTarget) => Promise<PeerCertificate>;

/** The I/O the reader borrows; tests hand in fakes. */
export interface TlsIo {
  readonly now: () => number;
  readonly readTls: ReadTls;
}

/** A record is read again this long after it was last seen (every 12 hours), or sooner for a short certificate. */
export const certificateReadIntervalMs = 12 * 60 * 60 * 1000;

/** The reader's own timeout for one connection and handshake. */
export const certificateReadTimeoutMs = 10_000;

/** Where the monitor's certificate is read, or nothing: the monitor connects without TLS, or its expiry option is off. */
export function certificateTarget(
  monitor: Pick<Monitor, "config">
): TlsTarget | undefined {
  const { config } = monitor;
  if (expiryDaysOf(config) === undefined) {
    return;
  }
  const timeoutMs = certificateReadTimeoutMs;
  if (config.type === "tcp") {
    const { host, ipVersion, port, startTls } = config;
    return { host, ipVersion, port, startTls, timeoutMs };
  }
  if (config.type !== "http") {
    return;
  }
  const url = new URL(config.url);
  // The URL keeps an IPv6 literal in brackets; the socket wants it bare.
  const host = url.hostname.replace(bracketed, "$1");
  return {
    host,
    ipVersion: config.ipVersion,
    port: url.port ? Number(url.port) : 443,
    timeoutMs,
  };
}

const bracketed = /^\[(.*)\]$/;
const ipv4 = /^\d+(\.\d+){3}$/;

export function isIpLiteral(host: string): boolean {
  return host.includes(":") || ipv4.test(host);
}

/** Whether the reader is due: no record, or the record was last seen the read interval ago or longer. A certificate renewed at two thirds of its life is read before the warning at three quarters: a twelfth of that life lies between. */
export function certificateReadDue(
  record: (CertificateLife & Pick<CertificateRecord, "lastSeenAt">) | undefined,
  now: number
): boolean {
  return (
    record === undefined ||
    now - record.lastSeenAt >=
      Math.min(
        certificateReadIntervalMs,
        (record.validTo - record.validFrom) / 12
      )
  );
}

/** The record a leaf certificate makes: names split and stripped of their prefixes, dates as milliseconds, distinguished names as text. */
export function certificateRecordOf(
  monitorId: string,
  peer: PeerCertificate,
  now: number
): CertificateRecord {
  const intermediate = firstIntermediateToExpire(peer);
  return {
    fingerprint: peer.fingerprint256,
    ...(intermediate && { intermediate }),
    issuer: textOfName(peer.issuer),
    lastSeenAt: now,
    monitorId,
    names: namesOf(peer.subjectaltname),
    subject: textOfName(peer.subject),
    validFrom: Date.parse(peer.valid_from),
    validTo: Date.parse(peer.valid_to),
  };
}

/** The certificate that expires first between the leaf and the root. A root is self-signed and left out: a client trusts its own copy and never looks at the one sent. One signed by another root, which a newer client may skip and an older one cannot, counts. */
function firstIntermediateToExpire(
  leaf: PeerCertificate
): IntermediateCertificate | undefined {
  const seen = new Set([leaf.fingerprint256]);
  let first: IntermediateCertificate | undefined;
  for (
    let next = leaf.issuerCertificate;
    next && !seen.has(next.fingerprint256);
    next = next.issuerCertificate
  ) {
    seen.add(next.fingerprint256);
    const subject = textOfName(next.subject);
    const validFrom = Date.parse(next.valid_from);
    const validTo = Date.parse(next.valid_to);
    if (
      validFrom < validTo &&
      subject !== textOfName(next.issuer) &&
      validTo < (first?.validTo ?? Number.POSITIVE_INFINITY)
    ) {
      first = {
        subject: subject.slice(0, observedMaxLength),
        validFrom,
        validTo,
      };
    }
  }
  return first;
}

/** `C=US, O=Example, CN=status.raaqeb.dev`, in the certificate's own order; a repeated attribute repeats its key. */
function textOfName(name: DistinguishedName): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(name)) {
    if (typeof value === "string") {
      parts.push(`${key}=${value}`);
    } else if (value) {
      parts.push(...value.map((one) => `${key}=${one}`));
    }
  }
  return parts.join(", ");
}

/** Each alternative name without its `DNS:` or `IP Address:` prefix; an IPv6 address keeps its own colons. */
function namesOf(subjectaltname: string | undefined): string[] {
  if (!subjectaltname) {
    return [];
  }
  return subjectaltname.split(", ").map((entry) => {
    const colon = entry.indexOf(":");
    return colon === -1 ? entry : entry.slice(colon + 1);
  });
}

/** Reads the monitor's certificate now, or answers nothing when the monitor has no target or the read failed. */
export async function readCertificate(
  monitor: Pick<Monitor, "id" | "config">,
  io: TlsIo
): Promise<CertificateRecord | undefined> {
  const target = certificateTarget(monitor);
  if (!target) {
    return;
  }
  try {
    const peer = await io.readTls(target);
    const record = certificateRecordOf(monitor.id, peer, io.now());
    // A date the platform printed in a form Date.parse does not read would store NaN; no record beats a wrong one.
    return Number.isNaN(record.validFrom) || Number.isNaN(record.validTo)
      ? undefined
      : record;
  } catch {
    // A failed read is not a check and has no reason to record; the record stays as it was.
  }
}

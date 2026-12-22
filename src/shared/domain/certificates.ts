/**
 * The certificate record's pure rules: whether a
 * certificate is within a warning threshold, which warning is due, and the
 * whole days it has left. No I/O; `now` is a parameter.
 */
import type {
  CertificateRecord,
  CertificateWarning,
  IntermediateCertificate,
} from "@/shared/schemas/certificate.ts";
import type {
  HttpConfig,
  MonitorConfig,
  TcpConfig,
} from "@/shared/schemas/monitor.ts";

/** Whether the monitor reaches a server that presents a certificate: an https address, or TCP over TLS. */
export function hasCertificate(
  config: MonitorConfig
): config is HttpConfig | TcpConfig {
  return (
    (config.type === "http" && config.url.toLowerCase().startsWith("https:")) ||
    (config.type === "tcp" && config.tls === true)
  );
}

/** The days before expiry the monitor's certificate warns at, or nothing: the expiry option is off, or the monitor reaches no certificate. */
export function expiryDaysOf(config: MonitorConfig): number | undefined {
  return hasCertificate(config) ? config.tlsExpiryDays : undefined;
}

/** From when to when a certificate is valid, UTC milliseconds. */
export type CertificateLife = Pick<CertificateRecord, "validFrom" | "validTo">;

/** A quarter: a server's certificate is renewed with a third of its life left. */
const ownShare = 1 / 4;
/** An eighth: a private CA replaces its intermediate late, Caddy's with a fifth of its week left. */
export const intermediateShare = 1 / 8;

/** How long before expiry a certificate warns when asked to at `days`: that long, or the last share of its life when that is shorter, so one renewed in time never does. */
export function expiryWarningMs(
  { validFrom, validTo }: CertificateLife,
  days: number,
  share = ownShare
): number {
  return Math.min(days * 86_400_000, (validTo - validFrom) * share);
}

/** Whether the certificate is due the warning asked for at `days`, or has expired. */
export function certificateExpiresWithin(
  certificate: CertificateLife,
  days: number,
  now: number,
  share?: number
): boolean {
  return certificate.validTo - now <= expiryWarningMs(certificate, days, share);
}

/** The warning due at `now`, or nothing. Each goes once for a certificate, and none for the threshold follows the last day's. */
export function certificateWarningDue(
  record: CertificateLife & {
    readonly warned?: CertificateWarning | undefined;
  },
  thresholdDays: number,
  now: number,
  share?: number
): CertificateWarning | undefined {
  if (record.warned === "last_day") {
    return;
  }
  if (certificateExpiresWithin(record, 1, now, share)) {
    return "last_day";
  }
  if (
    record.warned === undefined &&
    certificateExpiresWithin(record, thresholdDays, now, share)
  ) {
    return "threshold";
  }
}

/** A warning due, with the intermediate it is about; none is the monitor's own certificate. */
export interface DueWarning {
  readonly intermediate?: IntermediateCertificate | undefined;
  readonly validTo: number;
  readonly warning: CertificateWarning;
}

/** Every warning due at `now`: the certificate's own, and its intermediate's, each remembered apart so neither silences the other. */
export function certificateWarningsDue(
  record: CertificateRecord,
  thresholdDays: number,
  now: number
): DueWarning[] {
  const { intermediate, validTo } = record;
  const own = certificateWarningDue(record, thresholdDays, now);
  const other =
    intermediate &&
    certificateWarningDue(intermediate, thresholdDays, now, intermediateShare);
  return [
    ...(own ? [{ validTo, warning: own }] : []),
    ...(other
      ? [{ intermediate, validTo: intermediate.validTo, warning: other }]
      : []),
  ];
}

/** Whole days left before expiry, rounded down; negative once expired. */
export function daysLeft(validTo: number, now: number): number {
  return Math.floor((validTo - now) / 86_400_000);
}

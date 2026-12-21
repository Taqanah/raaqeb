/**
 * The TLS check (CONTEXT.md "Check", "Check type"; TLS): the host and port
 * complete a TLS handshake, from the first byte or after the protocol's
 * STARTTLS, and present a certificate that is within its dates and
 * verifies. A monitor that trusts any issuer skips the verification of the
 * chain and the name, never the dates. One call is one check with its
 * retries and the degraded threshold over the time to the completed
 * handshake. It does no I/O beyond the injected `handshakeTls`, takes `now`
 * and `sleep` as parameters, and never throws. Warning before the
 * certificate expires is the certificate reader's (certificate.ts).
 */
import type { CheckOutcome } from "@/shared/schemas/check.ts";
import type { Monitor, TlsConfig } from "@/shared/schemas/monitor.ts";
import { type Attempt, type AttemptIo, runAttempts } from "./attempts.ts";
import {
  type PeerCertificate,
  type TlsTarget,
  tlsTarget,
} from "./certificate.ts";
import { codeOf, reasonForError } from "./errors.ts";
import { startTlsRefusedCode } from "./starttls.ts";

/** A completed handshake: the leaf certificate, and what the platform's verification of the chain and the name found, nothing when it passed. */
export interface TlsHandshake {
  readonly peer: PeerCertificate;
  readonly verifyError: unknown;
}

/** Completes a handshake without refusing an unverified peer; rejects with the runtime error, a refused STARTTLS's carrying `startTlsRefusedCode`. */
export type HandshakeTls = (target: TlsTarget) => Promise<TlsHandshake>;

/** The I/O a TLS check borrows; tests hand in fakes. */
export interface TlsCheckIo extends AttemptIo {
  readonly handshakeTls: HandshakeTls;
}

/** What the TLS check needs of a monitor. */
export type TlsMonitor = Pick<
  Monitor,
  "id" | "timeoutMs" | "retries" | "degradedMs"
> & { readonly config: TlsConfig };

/** Runs one check of the monitor now: attempts until one succeeds or the retries are spent. */
export function runTlsCheck(
  monitor: TlsMonitor,
  io: TlsCheckIo
): Promise<CheckOutcome> {
  return runAttempts(monitor, io, () => attemptOnce(monitor, io));
}

/** One handshake judged, or the error it met. */
async function attemptOnce(
  monitor: TlsMonitor,
  io: TlsCheckIo
): Promise<Attempt> {
  const target = tlsTarget(monitor.config, monitor.timeoutMs);
  const start = io.now();
  const elapsed = () => Math.min(io.now() - start, monitor.timeoutMs);
  try {
    const { peer, verifyError } = await io.handshakeTls(target);
    const waived = monitor.config.trustAnyIssuer ? undefined : verifyError;
    const failure = failureOf(peer, waived, target, io.now());
    if (failure) {
      return { ...failure, responseMs: elapsed(), succeeded: false };
    }
    return {
      params: { reason: "ok" },
      reason: "ok",
      responseMs: elapsed(),
      succeeded: true,
    };
  } catch (error) {
    const mapped = reasonForError(error, target);
    // The connection opened and the server would not upgrade it: its own words are the error text.
    const refused: Pick<Attempt, "params" | "reason"> | undefined =
      codeOf(error) === startTlsRefusedCode
        ? {
            params: { code: startTlsRefusedCode, reason: "connection_failed" },
            reason: "connection_failed",
          }
        : undefined;
    return { ...mapped, ...refused, responseMs: elapsed(), succeeded: false };
  }
}

/** Why the certificate fails the check, or nothing: its own dates first, which no setting waives, then what the platform's verification found. */
function failureOf(
  peer: PeerCertificate,
  verifyError: unknown,
  target: TlsTarget,
  now: number
): Pick<Attempt, "error" | "params" | "reason"> | undefined {
  if (now >= Date.parse(peer.valid_to)) {
    return {
      params: { reason: "certificate_expired" },
      reason: "certificate_expired",
    };
  }
  if (now < Date.parse(peer.valid_from)) {
    return {
      params: { code: "CERT_NOT_YET_VALID", reason: "certificate_invalid" },
      reason: "certificate_invalid",
    };
  }
  return verifyError === undefined
    ? undefined
    : reasonForError(verifyError, target);
}

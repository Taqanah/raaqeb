/** Sent only while checks are being recorded: a call from a timer alone would prove the timer, not the monitoring. */
import { error as logError } from "@/server/log.ts";
import { attempt, type DeliverIo } from "@/server/notify/channel.ts";
import { userAgent } from "@/server/release/version.ts";

const everyMs = 60_000;
const logPeriodMs = 3_600_000;

export interface OutgoingHeartbeat {
  /** Resolves once no call is out; tests wait on it. */
  readonly idle: () => Promise<void>;
  /** On the tick, with checks being recorded: calls the URL when a minute has passed since the last call and none is out. Never waits and never throws. */
  readonly run: (url: string, monotonicNow: number) => void;
}

export function createOutgoingHeartbeat(io: DeliverIo): OutgoingHeartbeat {
  let call: Promise<void> | undefined;
  let calledAt = Number.NEGATIVE_INFINITY;
  let loggedAt = Number.NEGATIVE_INFINITY;

  return {
    idle: async () => {
      await call;
    },
    run: (url, monotonicNow) => {
      if (call || monotonicNow - calledAt < everyMs) {
        return;
      }
      calledAt = monotonicNow;
      call = attempt(io, [url], (transport) =>
        transport.post(url, {
          headers: { "user-agent": userAgent },
          method: "GET",
        })
      )
        .then((outcome) => {
          if (!outcome.ok && monotonicNow - loggedAt >= logPeriodMs) {
            loggedAt = monotonicNow;
            // The reason alone: what the receiver or the runtime says may repeat the URL.
            logError(
              `the outgoing heartbeat was not received (${outcome.failure.reason}); said at most once an hour`
            );
          }
        })
        .finally(() => {
          call = undefined;
        });
    },
  };
}

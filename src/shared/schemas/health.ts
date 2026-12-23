/**
 * The JSON body of `GET /health`: onboarding, or
 * whether the database answered, the scheduler ticked and the checks are recorded. No version
 * number. The OpenAPI document reads the same schema.
 */
import { z } from "zod";

export const healthReportSchema = z.union([
  z.object({
    ok: z.literal(true).describe("Always true in onboarding."),
    onboarding: z
      .literal(true)
      .describe("The install is in onboarding: no database is open yet."),
  }),
  z.object({
    channels: z
      .enum(["ok", "failing"])
      .describe(
        "Whether the notification channels deliver: failing once one has refused everything for twelve and a half minutes, until it has taken everything for as long or a test sent to it goes through. It never says which. The answer stays 200."
      ),
    checks: z
      .enum(["ok", "failing", "no_network"])
      .describe(
        "Whether the checks are recorded: failing once every due check was refused for two minutes; no_network while the install's own network is gone: status pages are unconfirmed, and for ten minutes at most a check that gets no answer is not judged. The answer stays 200."
      ),
    database: z
      .enum(["ok", "unreachable"])
      .describe("Whether the database answered one question."),
    ok: z
      .boolean()
      .describe("Whether the database and the scheduler are both ok."),
    scheduler: z
      .enum(["ok", "stale"])
      .describe("Whether the scheduler's last tick is under two minutes old."),
  }),
]);
export type HealthReport = z.infer<typeof healthReportSchema>;

/** How the checks stand, as the answer names it. */
export type ChecksVerdict = Extract<
  HealthReport,
  { checks: unknown }
>["checks"];

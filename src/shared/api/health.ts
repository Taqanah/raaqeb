import { z } from "zod";

/** The one field it needs: a page left open over an upgrade asks a server that names more, or fewer. */
const databaseHealth = z.object({ database: z.string() });

/** An operator waits for the answer beside Save. */
const answerWithinMs = 5000;

/** Whether the server's database is away, which the redirect to sign-in does not tell from a session that ended; nothing when the answer is not the server's own, as from a proxy. */
export async function isDatabaseAway(): Promise<boolean | undefined> {
  const answer = await fetch("/health", {
    signal: AbortSignal.timeout(answerWithinMs),
  });
  const health = databaseHealth.safeParse(
    await answer.json().catch(() => undefined)
  );
  return health.success ? health.data.database === "unreachable" : undefined;
}

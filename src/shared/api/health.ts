import { z } from "zod";

/** The one field it needs: a page left open over an upgrade asks a server that names more, or fewer. */
const databaseHealth = z.object({ database: z.string() });

const databaseAway = "the database is not answering";

/** What a call behind the admin's guard throws when the session could not be read. */
export const awayError = () => new Error(databaseAway);

/** Whether that is why a read or a call failed. By its message, all that Start hands the browser of an error. */
export const saysDatabaseAway = (thrown: unknown): boolean =>
  thrown instanceof Error && thrown.message === databaseAway;

/** An operator waits for the answer beside Save. */
const answerWithinMs = 5000;

/** Whether the server's database is away by now, asked once a call was sent to sign in; nothing when the answer is not the server's own, as from a proxy. */
export async function isDatabaseAway(): Promise<boolean | undefined> {
  const answer = await fetch("/health", {
    signal: AbortSignal.timeout(answerWithinMs),
  });
  const health = databaseHealth.safeParse(
    await answer.json().catch(() => undefined)
  );
  return health.success ? health.data.database === "unreachable" : undefined;
}

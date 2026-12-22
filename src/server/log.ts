/**
 * The logging convention: plain text lines, one per event, to
 * standard output, errors to standard error. No level, no timestamp, no JSON;
 * journald and `docker logs` add time and rotation. A line never carries the
 * value of a boot setting, only its name and length. A line break
 * inside a line, as an error's message may hold, becomes a space, and a control character is removed.
 */

const lineBreak = /[\r\n\u2028\u2029]/;
const blanks = /\s+/g;

// What is left of a line's control characters, ANSI escapes included, would rewrite a terminal or a log viewer.
const control = /\p{Cc}/gu;

/** A line as written: one line, with no control character. */
export function plain(line: string): string {
  // Each run of blanks is read once and then asked for a break: one pattern for both takes the square of a long run.
  return line
    .replaceAll(blanks, (run) => (lineBreak.test(run) ? " " : run))
    .replaceAll(control, "");
}

// The paths whose next segment is a secret: a heartbeat or external alert monitor's token, a subscription's token, a password reset token.
const tokenSegment =
  /^(\/+api\/+heartbeat|\/+api\/+webhook|\/+subscriptions|\/+api\/+auth\/+reset-password)\/+[^/]+/i;

const percentEscape = /%[0-9a-f]{2}/gi;

/** A request's path as a line names it: no query, and no token a path carries, however its words are escaped. */
export function loggedPath(url: string): string {
  const { pathname } = new URL(url);
  // Each escape read as the byte it names: a word spelled with escapes is still the word, and its token a secret, whether a route answers it or not.
  const read = pathname.replaceAll(percentEscape, (each) =>
    String.fromCharCode(Number.parseInt(each.slice(1), 16))
  );
  return tokenSegment.test(read)
    ? read.replace(tokenSegment, "$1/<token>")
    : pathname;
}

/** Writes one line to standard output. */
export function info(line: string): void {
  process.stdout.write(`raaqeb: ${plain(line)}\n`);
}

/** Writes one line to standard error. */
export function error(line: string): void {
  process.stderr.write(`raaqeb: ${plain(line)}\n`);
}

/** An error as a line names it. A refused query's message lists every bound value (a capture's headers and body, a token, an address), so a query's failure is its driver's own message, which names the table or the constraint alone. */
export function reasonOf(thrown: unknown): string {
  if (!(thrown instanceof Error)) {
    return "an error that is not an Error";
  }
  if (!thrown.message.startsWith("Failed query")) {
    return thrown.message;
  }
  return thrown.cause instanceof Error ? thrown.cause.message : thrown.name;
}

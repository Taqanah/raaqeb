/**
 * The commands that open the install, and the Bun.serve entry (ADR-0002). Built beside the handler into
 * dist/server/main.js, so the two share one module tree; from source, the handler is a separate copy.
 */
import type { ServerEntry } from "@tanstack/react-start/server-entry";
import { authFor, mailSettled, resetLinkAccount } from "./server/auth/auth.ts";
import {
  needsTerminal,
  processTerminal,
  type ResetPasswordOptions,
  resetPasswordCommand,
  type Terminal,
} from "./server/auth/command.ts";
import { knownBrowsersOf } from "./server/auth/known-browsers.ts";
import { keepAuthEmailChannel } from "./server/auth/mail.ts";
import {
  carriesSession,
  isOperator,
  sessionState,
} from "./server/auth/session.ts";
import { ssoCallbackPath } from "./server/auth/sso.ts";
import { bodyItemsMax, itemsIn, serverFunctions } from "./server/body.ts";
import {
  type CommandLine,
  parseCommandLine,
} from "./server/boot/commandline.ts";
import type { InstallKey } from "./server/boot/installkey.ts";
import {
  clientAddress,
  clientAddressHeader,
  inRanges,
  requestOrigin,
  requestOriginHeader,
} from "./server/boot/proxies.ts";
import {
  type BootSettings,
  resolveBootSettings,
} from "./server/boot/settings.ts";
import { liveIo } from "./server/checks/io.ts";
import { error as logError, info as logInfo } from "./server/log.ts";
import { createPublicMemo, type RenderMissing } from "./server/memo/public.ts";
import { nestsPast } from "./server/nesting.ts";
import { onboardingStep } from "./server/onboarding/onboarding.ts";
import {
  busyAnswer,
  createPace,
  type Kept,
  type Pace,
  type PaceLimits,
} from "./server/pace.ts";
import { type PublicTarget, rendersDocument } from "./server/pages/public.ts";
import { closed, type MemoAnswer, requestLine } from "./server/request-log.ts";
import type { MonitorEvent } from "./server/scheduler/schedule.ts";
import {
  createScheduler,
  type Scheduler,
} from "./server/scheduler/scheduler.ts";
import { setAddressCommand } from "./server/settings/command.ts";
import { heldTrustedProxies } from "./server/settings/proxies.ts";
import { heldRequestLog } from "./server/settings/request-log.ts";
import {
  type DatabaseOpener,
  databaseOpener,
  locateDatabase,
  type OpenStorageOptions,
  openStorage,
  type Storage,
} from "./server/storage/storage.ts";
import { subscriptionView } from "./server/subscriptions/subscriptions.ts";
import { authBasePath } from "./shared/api/auth.ts";
import { importPath } from "./shared/schemas/export-page.ts";
import { heartbeatPathPrefix } from "./shared/schemas/heartbeat.ts";
import type {
  MaintenanceStage,
  MaintenanceWindow,
} from "./shared/schemas/maintenance.ts";
import { statusPageHeader } from "./shared/schemas/page.ts";
import { reasonName } from "./shared/schemas/reason.ts";
import { subscriptionTokenSchema } from "./shared/schemas/subscription.ts";

/**
 * Where the open storage lives for the life of the process: nothing during
 * onboarding until the database screen opens one, which then serves every
 * later request.
 */
export interface StorageHolder {
  current: Storage | undefined;
  /** The scheduler over the current storage; starts with it. */
  scheduler: Scheduler | undefined;
}

/** A running `serve`: the server and the storage behind it, stopped together. */
export interface Running {
  readonly server: Bun.Server<undefined>;
  /** Stops the server and closes the storage. */
  stop: () => Promise<void>;
  /** The open storage, or nothing during onboarding before the database screen. */
  readonly storage: Storage | undefined;
}

/** The running command, or the exit code when the command ends. */
export type MainResult = Running | number;

/** What a test hands the entry: the storage options but the migrations, which are the build's, the terminal the reset command talks to (the process's own by default), Bun's idle timeout in seconds (Bun's own by default), and the pace of renders without a session (`strangerPace` by default). */
export interface MainOptions extends Omit<OpenStorageOptions, "migrations"> {
  readonly idleTimeoutSeconds?: number;
  readonly pace?: StrangerPace;
  readonly terminal?: Terminal;
}

/**
 * Runs one command. Exit code 2 is a command line the entry does not accept,
 * 1 a boot or build failure. The address is never printed: it is the value of
 * two boot settings.
 */
export async function main(
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  dir: string,
  mainOptions: MainOptions = {}
): Promise<MainResult> {
  // Storage migrates with the migrations the build carries.
  const options = { ...mainOptions, migrations: `${dir}/migrations` };
  const line = parseCommandLine(args);
  if (!line.ok) {
    logError(line.message);
    return 2;
  }
  const terminal = options.terminal ?? processTerminal();
  // Refused before the boot settings, so a line the terminal cannot serve touches no folder.
  if (line.interactive && !terminal.interactive) {
    terminal.err(needsTerminal);
    return 2;
  }
  // Only `serve` makes a data directory and an install key; the rest need an install that is there.
  const booted = await resolveBootSettings(
    line.flags,
    env,
    line.command === "serve"
  );
  if (!booted.ok) {
    (line.command === "serve" ? logError : terminal.err)(booted.message);
    return 1;
  }
  if (line.command !== "serve") {
    return await installCommand(booted.settings, line, terminal, options);
  }
  for (const note of booted.notes) {
    logInfo(note);
  }
  // The build is checked before the database, so a process that cannot serve migrates nothing.
  const handler = await loadServerEntry(`${dir}/server/handler.js`);
  if (!handler) {
    logError("no server build found; run `bun run build` first");
    return 1;
  }
  // The port is known free before the database opens, so a second process on a busy port migrates nothing and starts no scheduler.
  if (!portIsFree(booted.settings)) {
    logError(cannotListen);
    return 1;
  }
  const routes = await preloadAssets(`${dir}/client`);
  const location = await locateDatabase(booted.settings);
  const holder: StorageHolder = { current: undefined, scheduler: undefined };
  const attach = async (storage: Storage, applied: readonly string[]) => {
    await keepSignInMail(storage, applied);
    holder.current = storage;
    holder.scheduler = startScheduler(storage, booted.settings.installKey);
  };
  if (location) {
    const opened = await openStorage(location, options);
    if (!opened.ok) {
      logError(opened.message);
      return 1;
    }
    for (const note of opened.notes) {
      logInfo(note);
    }
    await attach(opened.storage, opened.applied);
  } else {
    logInfo("no database yet; onboarding will choose one");
  }
  const opener = databaseOpener(attach, options);
  let server: Bun.Server<undefined>;
  try {
    server = serve(
      booted.settings,
      handler,
      routes,
      holder,
      opener,
      options.idleTimeoutSeconds,
      options.pace
    );
  } catch {
    // Another process took the port since the check above.
    logError(cannotListen);
    await holder.scheduler?.stop();
    await holder.current?.close();
    return 1;
  }
  logInfo("listening");
  return {
    server,
    stop: async () => {
      await holder.scheduler?.stop();
      await server.stop(true);
      // A reset link or a code handed off after its answer still reads the storage.
      await mailSettled();
      await holder.current?.close();
    },
    get storage() {
      return holder.current;
    },
  };
}

/** Bun's own message repeats the port; the rule is to name the settings only. */
const cannotListen =
  "cannot listen: RAAQEB_HOST and RAAQEB_PORT name an address that is not available";

/** Whether the address can be listened on now: bound and let go at once, so it refuses what `serve` would. */
function portIsFree(settings: BootSettings): boolean {
  try {
    Bun.serve({
      fetch: () => new Response(),
      hostname: settings.host,
      port: settings.port,
    }).stop(true);
    return true;
  } catch {
    return false;
  }
}

/** The commands that change the install's database beside a running server; the others never come here (src/raaqeb.ts). */
async function installCommand(
  settings: BootSettings,
  line: Extract<CommandLine, { ok: true }>,
  terminal: Terminal,
  options: OpenStorageOptions
): Promise<number> {
  if (line.command === "reset-password") {
    return await resetPassword(settings, line, terminal, options);
  }
  // The command line refuses set-address without an origin.
  if (line.command === "set-address" && line.address !== undefined) {
    const { address } = line;
    return await besideServer(settings, terminal, options, (storage) =>
      setAddressCommand(storage, address, terminal)
    );
  }
  logError(`${line.command} runs through the entry, not the server`);
  return 2;
}

/**
 * `raaqeb reset-password`: the same data directory and boot
 * settings as `serve`, the database opened beside a running server (SQLite
 * WAL and Postgres both allow it) and closed when the command ends.
 */
async function resetPassword(
  settings: BootSettings,
  reset: ResetPasswordOptions,
  terminal: Terminal,
  options: OpenStorageOptions
): Promise<number> {
  return await besideServer(settings, terminal, options, (storage) =>
    resetPasswordCommand(storage, settings, reset, terminal)
  );
}

/**
 * Runs a command over the install's database, opened beside a running
 * server (SQLite WAL and Postgres both allow it) and closed when the command
 * ends; exit 1 when there is no database yet or it does not open.
 */
async function besideServer(
  settings: BootSettings,
  terminal: Pick<Terminal, "err">,
  options: OpenStorageOptions,
  run: (storage: Storage) => Promise<number>
): Promise<number> {
  const location = await locateDatabase(settings);
  if (!location) {
    terminal.err("there is no database yet; finish onboarding first");
    return 1;
  }
  const opened = await openStorage(location, options);
  if (!opened.ok) {
    terminal.err(opened.message);
    return 1;
  }
  try {
    // A command may be the first to open an upgraded install.
    await keepSignInMail(opened.storage, opened.applied);
    return await run(opened.storage);
  } finally {
    await opened.storage.close();
  }
}

/** The migration that made the one operator an owner: data it runs on had no admin to make a channel. */
const operatorAccountsMigration = "20261021042422_operator_accounts";

/** Before any request or command reads it: an install from before the sign-in mail choice keeps the channel it used. Logs a failure, never throws. */
async function keepSignInMail(
  storage: Storage,
  applied: readonly string[]
): Promise<void> {
  await keepAuthEmailChannel(
    storage,
    applied.includes(operatorAccountsMigration)
  ).catch(() =>
    logError("the email channel sign-in mail goes through could not be kept")
  );
}

/**
 * The scheduler over an open storage, started: each monitor event and each
 * maintenance window it moves is one log line beside the notifications the
 * scheduler queues, a tick five minutes old exits
 * the process non-zero for the supervisor, and the install key
 * opens the monitors' credentials.
 */
function startScheduler(storage: Storage, installKey: InstallKey): Scheduler {
  const scheduler = createScheduler(storage, liveIo(), {
    installKey,
    monotonic: () => performance.now(),
    onEvent: (event) => logInfo(eventLine(event)),
    onMaintenance: (window) => logInfo(maintenanceLine(window)),
    onStale: (sinceMs) => {
      logError(
        `the scheduler has not ticked for ${Math.round(sinceMs / 1000)} seconds; exiting so the supervisor restarts raaqeb`
      );
      process.exit(1);
    },
  });
  scheduler.start();
  return scheduler;
}

const eventWords: Readonly<Record<MonitorEvent["kind"], string>> = {
  certificate_expiring: "has a certificate expiring",
  degraded_ended: "is no longer degraded",
  degraded_started: "is degraded",
  domain_expiring: "has a domain registration expiring",
  down: "is down",
  recovered: "recovered",
};

/** One log line per monitor event: the monitor's id, the event, a down event's reason and the locations that saw it, and when an expiring certificate or domain registration ends. */
export function eventLine(event: MonitorEvent): string {
  const line = `monitor ${event.monitorId} ${eventWords[event.kind]}`;
  if (event.kind === "certificate_expiring") {
    const name = event.intermediate ? `: ${event.intermediate}` : "";
    return `${line}${name} at ${new Date(event.validTo).toISOString()}`;
  }
  if (event.kind === "domain_expiring") {
    return `${line}: ${event.domain} at ${new Date(event.expiresAt).toISOString()}`;
  }
  if (event.kind !== "down") {
    return line;
  }
  const down = `${line} (${reasonName(event.reason) ?? event.reason})`;
  // A probe by its id: its name is the operator's text, which a log line never carries.
  const from = event.locations?.map((location) =>
    location.name === undefined ? location.id : `probe ${location.id}`
  );
  return from ? `${down} from ${from.join(", ")}` : down;
}

const stageWords: Readonly<Record<MaintenanceStage, string>> = {
  completed: "completed",
  in_progress: "started",
  scheduled: "is scheduled",
};

/** One log line per maintenance window the scheduler moved: its id and what happened. */
export function maintenanceLine(window: MaintenanceWindow): string {
  return `maintenance window ${window.id} ${stageWords[window.stage]}`;
}

/** The render pace's settings: the renders, and the reads that check a made-up item before its not-found or a page password before its answer, one at a time with no gap. */
export interface StrangerPace {
  readonly checks: PaceLimits;
  readonly renders: PaceLimits;
}

/** The render pace. Renders start half a second apart: on a 256 MB Fly machine four a second took available memory from 118 to 51 MB and falling, one a second held it near 75 MB. A render takes well under a second, so five seconds is a wedged one. */
export const strangerPace: StrangerPace = {
  checks: { burst: 1, gapMs: 0, overrun: 2, turnMs: 5000, waiting: 32 },
  renders: { burst: 60, gapMs: 500, overrun: 2, turnMs: 5000, waiting: 64 },
};

/** Bun's own idle timeout, when the entry is given none. */
const bunIdleSeconds = 10;

/** The largest body a request with no live session may carry: Start parses a server function's body, and Better Auth its JSON, before either asks who sent it, and a megabyte of JSON parses into about 13 MB. A stranger's real ones (the subscribe form, sign-in, a reset) are a few kilobytes. */
export const strangerBodyLimitBytes = 64 * 1024;

/** The largest body any other request may carry: a live session's server function call, or one to an address that reads its body only after a live key or only its head. The monitor form's capped fields alone come to 2,553,815 bytes with every character U+2028, written as 7 bytes. */
export const bodyLimitBytes = 8 * 1024 * 1024;

/** The largest body Better Auth's addresses take: its forms send under 2 KiB, and every parsed body waits on the password check, which runs one at a time. Three hundred of 64 KiB from a hundred addresses ended a 240 MB install. */
const authBodyLimitBytes = 8 * 1024;

/** The longest address path. Better Auth's router and ours match trailing slashes with a pattern that costs the square of a run of them; the longest with a name in it, a group of 60 Chinese letters, is about 570 characters. */
const pathMaxLength = 1024;

/** The levels a body read by the entry may nest. Better Auth writes one back as JSON for a stranger, which costs the square of its depth; a form's nests a few. */
const bodyLevelsMax = 100;

const keyedApi = /^\/api\/(v1|probe)\//;

/** The routes that take any text and judge it themselves: the APIs, and a job's or an alerting tool's call, whose message is cleaned and whose token is judged before a lookup. */
const readsOwnText = /^\/api\/(v1|probe|heartbeat|webhook)\//i;

/** The largest export an import takes. */
const uploadLimitBytes = 4 * 1024 ** 3;

/** Whether a request's body is refused before anything reads it: over its limit, or streamed with no length to judge. Only a body past a stranger's limit asks `stranger`, so a small body costs no session read. A body is judged by itself, not by transfer-encoding, which HTTP/2 never sends. */
async function oversized(
  request: Request,
  stranger: () => Promise<boolean>
): Promise<boolean> {
  // The router matches an address in any letter case, so the limits read it in one.
  const pathname = new URL(request.url).pathname.toLowerCase();
  if (pathname === importPath) {
    return false;
  }
  const heartbeat = pathname.startsWith(heartbeatPathPrefix);
  const length = request.headers.get("content-length");
  if (length === null) {
    return request.body !== null && !heartbeat;
  }
  const bytes = Number(length);
  if (
    bytes > bodyLimitBytes ||
    (bytes > authBodyLimitBytes && pathname.startsWith(`${authBasePath}/`))
  ) {
    return true;
  }
  return (
    bytes > strangerBodyLimitBytes &&
    !keyedApi.test(pathname) &&
    !heartbeat &&
    !(pathname.startsWith(serverFunctions.toLowerCase()) && !(await stranger()))
  );
}

/** The 413 for a body refused unread. Its connection closes, so the rest of the body is never read. */
function refusedBody(): Response {
  return new Response("Payload Too Large", {
    headers: { connection: "close" },
    status: 413,
  });
}

/** A request refused for its Host header is logged at most this often. */
const refusedLogPeriodMs = 60_000;

/** The entry's fetch behind the refusal of a Host header that names no host: it makes an address nothing can read. The line in the log cuts the header to 100 characters. */
function namingAHost(
  answer: (request: Request) => Promise<Response>
): (request: Request, server: Bun.Server<undefined>) => Promise<Response> {
  let refusedLoggedAt: number | undefined;
  return async (request, server) => {
    if (URL.canParse(request.url)) {
      return await answer(request);
    }
    const now = performance.now();
    if (
      refusedLoggedAt === undefined ||
      now - refusedLoggedAt >= refusedLogPeriodMs
    ) {
      refusedLoggedAt = now;
      const peer = server.requestIP(request)?.address ?? "an unknown address";
      const host = request.headers.get("host");
      const why =
        host === null
          ? "it has no Host header"
          : `its Host header ${JSON.stringify(host.slice(0, 100))} names no host`;
      logError(`a request from ${peer} was refused: ${why}`);
    }
    return plainAnswer("Bad Request", 400, { connection: "close" });
  };
}

/** A plain refusal no cache keeps. */
function plainAnswer(
  text: string,
  status: number,
  headers: Record<string, string> = {}
): Response {
  return new Response(text, {
    headers: {
      "cache-control": "no-store",
      "content-type": "text/plain; charset=utf-8",
      ...headers,
    },
    status,
  });
}

/** Whether a body is JSON nested past what any form sends. A form's text and a heartbeat's message may hold any brackets. */
function nestsTooDeep(pathname: string, body: Uint8Array): boolean {
  // Past blanks and a byte order mark, which a JSON reader skips.
  const first = body.find((byte) => byte > 0x20 && byte < 0x80);
  return (
    (first === 0x7b || first === 0x5b) &&
    !pathname.startsWith(heartbeatPathPrefix) &&
    nestsPast(body, bodyLevelsMax)
  );
}

/** The request to go on with, or the answer to one refused before anything else reads it: an address too long, a body too large, or a body small enough to be a stranger's, read here whole, that is JSON nested too deep or, for Better Auth, in UTF-16 or holding too much. */
async function entering(
  request: Request,
  addressed: Request,
  stranger: () => Promise<boolean>
): Promise<Request | Response> {
  const pathname = new URL(request.url).pathname.toLowerCase();
  if (pathname.length > pathMaxLength) {
    return plainAnswer("URI Too Long", 414);
  }
  // Postgres holds no NUL in text, so a lookup with one would fail as if the database were down.
  if (request.url.includes("%00") && !readsOwnText.test(pathname)) {
    return plainAnswer("Bad Request", 400);
  }
  // A browser's request from another site, before anything counts it: a page anyone opens must not spend their address's tries.
  // Better Auth counts a request with no body too; the provider's redirect to the callback is the one that must pass.
  if (
    (request.body !== null ||
      (pathname.startsWith(`${authBasePath}/`) &&
        pathname !== ssoCallbackPath)) &&
    request.headers.get("sec-fetch-site") === "cross-site" &&
    pathname !== importPath &&
    !readsOwnText.test(pathname)
  ) {
    return plainAnswer("Forbidden", 403);
  }
  if (await oversized(request, stranger)) {
    return refusedBody();
  }
  // No length is a heartbeat's stream or an import's, which their routes read.
  const length = request.headers.get("content-length");
  if (
    request.body === null ||
    length === null ||
    Number(length) > strangerBodyLimitBytes ||
    pathname === importPath ||
    keyedApi.test(pathname)
  ) {
    return addressed;
  }
  const body = new Uint8Array(await addressed.arrayBuffer());
  const forAuth = pathname.startsWith(`${authBasePath}/`);
  // Bun reads a cloned request's JSON as UTF-16 after this mark, and Better Auth clones a sign-in: the count below reads UTF-8.
  const utf16 = body[0] === 0xff && body[1] === 0xfe;
  if (nestsTooDeep(pathname, body) || (forAuth && utf16)) {
    return plainAnswer("Bad Request", 400);
  }
  // Better Auth parses its body itself, and holds it through the wait for the password check.
  if (
    forAuth &&
    itemsIn(new TextDecoder().decode(body), bodyItemsMax) > bodyItemsMax
  ) {
    return refusedBody();
  }
  return new Request(addressed, { body });
}

/**
 * Starts Bun.serve on the resolved settings with the loaded handler. Every
 * request carries the open storage, the boot settings and the database opener
 * as Start's request context, so loaders and server functions reach the
 * database without a module-level singleton; the opener migrates with the
 * build's migrations, which the entry names.
 * The client address, resolved from the socket peer behind the trusted
 * proxies (the variable's, else the setting's as of the last change counter
 * read), travels in one header the entry always overwrites; the
 * socket peer, and whether those proxies hold it, is read on demand from the
 * request context by the setup checks.
 * A public request goes through the memo first.
 */
export function serve(
  settings: BootSettings,
  handler: ServerEntry,
  routes: Record<string, Response>,
  holder: StorageHolder,
  opener: DatabaseOpener,
  idleTimeoutSeconds?: number,
  paceLimits: StrangerPace = strangerPace
): Bun.Server<undefined> {
  // A stranger's renders take turns, so a burst stays within what a small machine holds.
  const renders = createPace(paceLimits.renders);
  const idleSeconds = idleTimeoutSeconds ?? bunIdleSeconds;
  const checks = createPace(paceLimits.checks);
  // An unpublished page shows its views to the signed-in operator alone.
  const memo = createPublicMemo({
    key: settings.installKey,
    now: Date.now,
    // A request that names no session cookie costs no session read.
    operator: async (request) =>
      carriesSession(request.headers) &&
      (await isOperator(
        holder.current,
        settings,
        request.headers,
        undefined,
        "read"
      )),
  });
  // Held in memory, read again only when the change counter moves.
  const proxies = heldTrustedProxies(settings.trustedProxies);
  const requestLog = heldRequestLog();
  const server: Bun.Server<undefined> = Bun.serve({
    development: false,
    fetch: namingAHost(async (request) => {
      const started = performance.now();
      const storage = holder.current;
      // A GET or HEAD reads the change counter once, for the memo, the trusted proxies and the request log switch; any other request keeps what the last one read.
      const counter =
        storage && (request.method === "GET" || request.method === "HEAD")
          ? memo.read(storage)
          : undefined;
      const trusted = await proxies(storage, await counter);
      const logging = await requestLog(storage, await counter);
      const addressed = withClientAddress(request, server, trusted);
      const { checked, paced, stranger, unread } = gatesFor(
        addressed,
        () => sessionState(holder.current, settings, addressed.headers),
        renders,
        checks
      );
      const resolved = await entering(request, addressed, stranger);
      if (resolved instanceof Response) {
        return logged(logging, addressed, resolved, started);
      }
      // One render: a nonce of its own, named by its answer's policy, so a body the memo keeps is answered under the policy it was rendered for.
      const render = async (
        address: Request,
        publicTarget: PublicTarget | undefined,
        options: { readonly inlineCss?: false } = {}
      ): Promise<Response> => {
        const nonce = crypto.randomUUID();
        return withPolicy(
          await handler.fetch(address, {
            ...options,
            context: context(publicTarget, nonce),
          }),
          nonce
        );
      };
      const context = (
        publicTarget: PublicTarget | undefined,
        nonce: string
      ) => ({
        boot: settings,
        // The entry's own request: the one Bun's idle timer belongs to.
        holdOpen: (seconds: number) => server.timeout(request, seconds),
        missingView: () => memo.missing(resolved),
        nonce,
        opener,
        // Read only by the page that asks (the setup checks), so a request pays nothing for it.
        peer: () => {
          const address = server.requestIP(request)?.address;
          return address === undefined
            ? undefined
            : { address, trusted: inRanges(trusted)(address) };
        },
        publicTarget,
        scheduler: holder.scheduler,
        storage,
        unpublished: () => memo.unpublished(resolved),
      });
      // Whether a status page's answer was rendered for this request rather than served from the memo.
      let rendered = false;
      let memoised: Response | undefined;
      let response: Response;
      holdWhileWaiting(server, request);
      // A not-found the memo keeps still: its stylesheet linked, since the document is served at every address of its frame.
      const renderMissing: RenderMissing = (address, target, refresh) =>
        paced(
          async () => await render(address, target, { inlineCss: false }),
          refresh ? "refresh" : "first"
        );
      try {
        // A try at a private page's password, posted to one of its views, is the memo's to judge.
        memoised =
          (await memo.attempt(resolved, storage, renderMissing, checked)) ??
          (await memo.answer(
            resolved,
            storage,
            (target, refresh) =>
              paced(
                async () => {
                  rendered = true;
                  return await render(viewRequest(resolved, refresh), target);
                },
                keptAs(refresh, target)
              ),
            counter,
            renderMissing,
            checked
          ));
        response =
          memoised ??
          (await memo.notFound(
            resolved,
            storage,
            renderMissing,
            counter,
            (pathname) => goneAt(storage, request.method, pathname)
          )) ??
          (await adminForStranger(resolved, storage, stranger, unread)) ??
          (await memo.anonymous(
            resolved,
            storage,
            (address, refresh) =>
              paced(
                async () => await render(address, undefined),
                refresh ? "refresh" : "first"
              ),
            counter
          )) ??
          (await documentFor(
            resolved,
            { checked, paced, settings, storage },
            async () => await render(resolved, undefined)
          ));
      } catch (thrown) {
        if (logging) {
          logRequest(resolved, 500, started, undefined);
        }
        throw thrown;
      } finally {
        // Answered: the connection's idle timer is Bun's own again, so a kept-alive socket closes as any other does.
        server.timeout(request, idleSeconds);
      }
      // A proxy that stops reading while its own client catches up, as Caddy does, leaves a download
      // nothing to write for longer than Bun's timer allows.
      if (response.headers.has("content-disposition")) {
        server.timeout(request, 255);
      }
      if (logging) {
        logRequest(
          resolved,
          response.status,
          started,
          memoAnswer(memoised, rendered)
        );
      }
      // The address the memo read with the change counter on this GET: no read of its own. A private page's answer is never framed, so no other site wraps its password form.
      return secured(
        response,
        memoised !== undefined && !privateAnswer(memoised),
        memo.publicAddress()
      );
    }),
    hostname: settings.host,
    idleTimeout: idleTimeoutSeconds,
    // HTTP/2 to a client that opens with its preface, as a proxy with an HTTP/2 backend does (Fly's h2_backend); HTTP/1.1 to any other.
    http2: true,
    // An import streams its upload, so only Bun's own limit bounds it; every other body stops at its limit in `oversized`.
    maxRequestBodySize: uploadLimitBytes,
    port: settings.port,
    routes,
  });
  return server;
}

/** An HTML answer with the security headers, framable when it is a status page's view, with HSTS when the public address is https; any other answer as it is. */
function secured(
  response: Response,
  framable: boolean,
  publicAddress: string | undefined
): Response {
  if (!isHtml(response)) {
    return response;
  }
  return withSecurityHeaders(response, {
    framable,
    https: publicAddress?.startsWith("https:") ?? false,
  });
}

/** A request for a document, which may wait for a render, its own or one it joins, keeps its connection past Bun's idle timer; the entry gives the timer back once it is answered. So does one for an answer the memo keeps beside the views. Any other API call, a server function or the health check keeps Bun's timer, and asks for more itself when it needs it. */
function holdWhileWaiting(
  server: Pick<Bun.Server<undefined>, "timeout">,
  request: Request
): void {
  const { pathname } = new URL(request.url);
  if (
    (request.method === "GET" || request.method === "HEAD") &&
    (rendersDocument(pathname) || memoResource.test(pathname))
  ) {
    server.timeout(request, 255);
  }
}

/** The answers the memo keeps beside the views: a view's document, a badge, a feed, a summary. */
const memoResource = /^\/api\/pages\/|\/(badge\.svg|feed\.atom|summary\.json)$/;

/** A status page answer's place in the memo's line. */
function keptAs(refresh: boolean, target: PublicTarget): Kept {
  if (!refresh) {
    return "first";
  }
  return target.kind !== "resource" && target.view === "overview"
    ? "overview"
    : "refresh";
}

/** The request a view renders through: a HEAD as a GET, so the stored entry has its body, and a refresh the visitor may not wait for with no signal of theirs to end it. */
function viewRequest(request: Request, refresh: boolean): Request {
  return refresh
    ? new Request(request.url, { headers: request.headers })
    : new Request(request, { method: "GET" });
}

/** A request's way through the render pace: whether it is a stranger's, read once and only when it names a session cookie, and its renders and checks paced if it is, an answer the memo keeps in the memo's line; a session's run at once, and a render with no room is a 503. */
function gatesFor(
  request: Request,
  session: () => ReturnType<typeof sessionState>,
  renders: Pace,
  checks: Pace
) {
  let read: ReturnType<typeof sessionState> | undefined;
  const state = () => {
    read ??= carriesSession(request.headers)
      ? session()
      : Promise.resolve("none" as const);
    return read;
  };
  // A session that could not be read is a stranger's to every gate.
  const stranger = async (): Promise<boolean> => (await state()) !== "live";
  return {
    checked: async (
      check: () => Promise<boolean>
    ): Promise<boolean | undefined> =>
      (await stranger()) ? await checks.run(check) : await check(),
    paced: async (
      render: () => Promise<Response>,
      kept?: Kept
    ): Promise<Response> =>
      (await stranger())
        ? ((await renders.run(render, kept)) ?? busyAnswer())
        : await render(),
    stranger,
    unread: async (): Promise<boolean> => (await state()) === "unread",
  };
}

const resetPage = /^\/reset-password\/?$/;

/** What the entry hands a document's render: the request's gates and what a reset link's check reads. */
interface DocumentGates {
  readonly checked: (
    read: () => Promise<boolean>
  ) => Promise<boolean | undefined>;
  readonly paced: (render: () => Promise<Response>) => Promise<Response>;
  readonly settings: BootSettings;
  readonly storage: Storage | undefined;
}

/** The app's answer to any other request: a document renders at the pace, anything else at once. An open reset link makes the browser known for its account, so the sign-in after it is not held to a stranger's tries. */
async function documentFor(
  request: Request,
  gates: DocumentGates,
  render: () => Promise<Response>
): Promise<Response> {
  const url = new URL(request.url);
  if (
    !(
      (request.method === "GET" || request.method === "HEAD") &&
      rendersDocument(url.pathname)
    )
  ) {
    return await render();
  }
  const token = url.searchParams.get("token");
  let opens: string | undefined;
  if (resetPage.test(url.pathname) && token) {
    await gates.checked(async () => {
      opens = await resetAccount(gates.storage, gates.settings, token);
      return opens !== undefined;
    });
  }
  const response = await gates.paced(render);
  if (opens !== undefined && gates.storage && response.ok) {
    response.headers.append(
      "set-cookie",
      await knownBrowsersOf(gates.storage).cookie(
        gates.settings.installKey,
        opens,
        request.headers.get(requestOriginHeader)?.startsWith("https:") ?? false
      )
    );
  }
  return response;
}

/** The id of the account an open reset link is for; a read that fails says none, and the page renders as any other. */
async function resetAccount(
  storage: Storage | undefined,
  settings: BootSettings,
  token: string
): Promise<string | undefined> {
  if (!storage) {
    return;
  }
  return await authFor(storage, settings)
    .then((auth) => resetLinkAccount(auth, token, Date.now()))
    .catch(() => undefined);
}

/** An admin page, as the guard reads it; its import upload and history download are server routes with answers of their own. */
const adminPage = /^\/admin(\/.*)?$/i;
const adminServerRoute = /^\/admin\/import\/?$|\.jsonl\.zst$/i;

/** A stranger's admin page load, sent where the admin guard sends it without rendering anything: to onboarding until the account exists, then to sign-in; nothing for any other request, or for a session that could not be read, which the guard answers. */
async function adminForStranger(
  request: Request,
  storage: Storage | undefined,
  stranger: () => Promise<boolean>,
  unread: () => Promise<boolean>
): Promise<Response | undefined> {
  const { pathname } = new URL(request.url);
  if (
    !(
      (request.method === "GET" || request.method === "HEAD") &&
      adminPage.test(pathname)
    ) ||
    adminServerRoute.test(pathname) ||
    !(await stranger()) ||
    (await unread())
  ) {
    return;
  }
  const location =
    (await onboardingStep(storage)) === "done" ? "/sign-in" : "/onboarding";
  return new Response(null, { headers: { location }, status: 307 });
}

const onboardingScreen = /^\/onboarding(\/(account|database))?\/?$/;
const subscriptionPage = /^\/subscriptions\/([^/]+)\/?$/;

/** Whether a page an app route answers is a not-found to anyone who loads it: onboarding's screens once the account exists, and a subscription's page for a token no subscription has. A read that fails leaves the route to answer. */
async function goneAt(
  storage: Storage | undefined,
  method: string,
  pathname: string
): Promise<boolean> {
  if (method !== "GET" && method !== "HEAD") {
    return false;
  }
  try {
    if (onboardingScreen.test(pathname)) {
      return (
        storage !== undefined && (await onboardingStep(storage)) === "done"
      );
    }
    const [, raw] = subscriptionPage.exec(pathname) ?? [];
    if (raw === undefined) {
      return false;
    }
    const token = subscriptionTokenSchema.safeParse(raw);
    return !(
      token.success &&
      storage &&
      (await subscriptionView(storage, token.data))
    );
  } catch {
    return false;
  }
}

/** How a status page's answer was made, or nothing when the memo did not answer. */
function memoAnswer(
  memoised: Response | undefined,
  rendered: boolean
): MemoAnswer | undefined {
  if (memoised === undefined) {
    return;
  }
  return rendered ? "rendered" : "cached";
}

/** A refusal made before the handler, with its line in the request log when the log is on. */
function logged(
  logging: boolean,
  request: Request,
  response: Response,
  started: number
): Response {
  if (logging) {
    logRequest(request, response.status, started, undefined);
  }
  return response;
}

/** Writes the request log's line for a request, timed from `started` to now; a request whose client left is named closed, whatever was answered. */
function logRequest(
  request: Request,
  status: number,
  started: number,
  memo: MemoAnswer | undefined
): void {
  const line = requestLine(
    request,
    request.signal.aborted ? closed : status,
    performance.now() - started,
    memo,
    process.memoryUsage.rss
  );
  if (line !== undefined) {
    logInfo(line);
  }
}

/**
 * The signal Start sees for a request. Start prints as a stack any abort reason that names no HTTP
 * error, so this one carries a status: a client that left reads no answer, and nothing is logged.
 */
function quietSignal(signal: AbortSignal): AbortSignal {
  const controller = new AbortController();
  const abort = () =>
    controller.abort(
      Object.assign(new Error("the client closed the connection"), {
        status: 499,
      })
    );
  if (signal.aborted) {
    abort();
  } else {
    signal.addEventListener("abort", abort, { once: true });
  }
  return controller.signal;
}

/**
 * The policy of a render: scripts and style elements from this origin or
 * carrying the render's nonce, style attributes as React and Base UI write
 * them, and nothing else from elsewhere. A render that drew a status page
 * lets the page's custom CSS load fonts, images and stylesheets from any
 * https origin or a data URL; every other render, a route added later
 * included, loads them from its own origin alone.
 */
function contentSecurityPolicy(nonce: string, statusPage: boolean): string {
  const loaded = statusPage ? " https: data:" : "";
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}'`,
    `style-src 'self' 'nonce-${nonce}'${statusPage ? " https:" : ""}`,
    "style-src-attr 'unsafe-inline'",
    ...(statusPage
      ? [`img-src 'self'${loaded}`, `font-src 'self'${loaded}`]
      : []),
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join("; ");
}

/** A rendered HTML answer with the policy naming its nonce, without the header that said it drew a status page; any other answer, or one that carries a policy of its own, as it is. */
function withPolicy(response: Response, nonce: string): Response {
  const statusPage = response.headers.has(statusPageHeader);
  const own =
    !isHtml(response) || response.headers.has("content-security-policy");
  if (own && !statusPage) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.delete(statusPageHeader);
  if (!own) {
    headers.set(
      "content-security-policy",
      contentSecurityPolicy(nonce, statusPage)
    );
  }
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

/**
 * The headers every HTML response carries:
 * nosniff and the referrer policy always; frame-ancestors 'none' and
 * X-Frame-Options DENY unless the response is a status page's view, which a
 * site may embed, appended beside the render's own policy; HSTS only when
 * the stored public address is https.
 */
function withSecurityHeaders(
  response: Response,
  view: { readonly framable: boolean; readonly https: boolean }
): Response {
  const headers = new Headers(response.headers);
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "strict-origin-when-cross-origin");
  if (!view.framable) {
    // Appended: a policy the response carries, such as a page image's sandbox, stays in force beside it.
    headers.append("content-security-policy", "frame-ancestors 'none'");
    headers.set("x-frame-options", "DENY");
  }
  if (view.https) {
    headers.set("strict-transport-security", "max-age=31536000");
  }
  return new Response(response.body, {
    headers,
    status: response.status,
    statusText: response.statusText,
  });
}

/** Whether an answer is a private page's, which only the visitor's own browser may keep. */
function privateAnswer(response: Response): boolean {
  return response.headers.get("cache-control")?.startsWith("private") ?? false;
}

/** Only an HTML response is a page a site could frame or sniff; the rest keep their own headers, a page image its sandbox policy. */
function isHtml(response: Response): boolean {
  return response.headers.get("content-type")?.startsWith("text/html") ?? false;
}

/** The request with the resolved client address and the origin the client used in Raaqeb's two headers, replacing any the client sent, and an abort Start can end quietly. */
export function withClientAddress(
  request: Request,
  server: Pick<Bun.Server<undefined>, "requestIP">,
  trustedProxies: readonly string[]
): Request {
  const peer = server.requestIP(request)?.address;
  const resolved: [string, string | undefined][] = [
    [
      clientAddressHeader,
      clientAddress(
        peer,
        request.headers.get("x-forwarded-for"),
        trustedProxies
      ),
    ],
    [
      requestOriginHeader,
      requestOrigin(
        request.url,
        peer,
        request.headers.get("x-forwarded-proto"),
        request.headers.get("x-forwarded-host"),
        trustedProxies
      ),
    ],
  ];
  const headers = new Headers(request.headers);
  for (const [name, value] of resolved) {
    if (value === undefined) {
      // A unix socket has no peer, a forged forward no origin: no value at all rather than one the client chose.
      headers.delete(name);
    } else {
      headers.set(name, value);
    }
  }
  // From its parts: a request rebuilt from a Bun request keeps every chunk its body has read until it ends, and an import's runs to 4 GB.
  return new Request(request.url, {
    body: request.body,
    headers,
    method: request.method,
    signal: quietSignal(request.signal),
  });
}

/** Cache-Control for a client asset: hashed Vite output is immutable, anything else revalidates. */
export function cacheControl(urlPath: string): string {
  return urlPath.startsWith("/assets/")
    ? "public, max-age=31536000, immutable"
    : "no-cache";
}

/**
 * Reads every file under the client build directory into memory, keyed by URL
 * path, as the `routes` of Bun.serve. Bun answers these before `fetch` runs and
 * handles ETag, If-None-Match, 304 and HEAD itself
 * (docs/deps/bun/docs/runtime/http/routing.mdx, "Static responses").
 */
export async function preloadAssets(
  clientDir: string
): Promise<Record<string, Response>> {
  const routes: Record<string, Response> = {};
  let files: string[];
  try {
    files = await Array.fromAsync(
      new Bun.Glob("**/*").scan({ cwd: clientDir })
    );
  } catch {
    // No client build yet: the caller decides what an empty route table means.
    return routes;
  }
  await Promise.all(
    files.map(async (relative) => {
      const file = Bun.file(`${clientDir}/${relative}`);
      // Windows answers `assets\x.js`; a URL path has slashes.
      const urlPath = `/${relative.replaceAll("\\", "/")}`;
      routes[urlPath] = new Response(await file.bytes(), {
        headers: {
          "cache-control": cacheControl(urlPath),
          "content-type": file.type,
        },
      });
    })
  );
  return routes;
}

/** The fetch handler Vite built, or nothing when the build is missing or is not one. */
export async function loadServerEntry(
  path: string
): Promise<ServerEntry | undefined> {
  // The binary always holds its handler, and compiled ahead of time it has no file to find.
  if (!(Bun.isStandaloneExecutable || (await Bun.file(path).exists()))) {
    return;
  }
  const loaded: unknown = (await import(path)).default;
  return isServerEntry(loaded) ? loaded : undefined;
}

function isServerEntry(value: unknown): value is ServerEntry {
  return (
    typeof value === "object" &&
    value !== null &&
    "fetch" in value &&
    typeof value.fetch === "function"
  );
}

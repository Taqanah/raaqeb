/**
 * The live I/O the checks borrow: Bun's `fetch` and `WebSocket`, a TCP
 * connection and a TLS handshake over `Bun.connect`, DNS record queries over
 * a `node:dns` resolver, one query to a database (database-io.ts), one
 * request to a Docker daemon (docker-io.ts), the clock and a sleep. The scheduler builds one bundle and hands it to every
 * check; the check files themselves never touch a socket. Each adapter
 * takes its platform function as a parameter so a test can hand in a fake.
 */
// biome-ignore lint/style/noRestrictedImports: Bun.dns resolves addresses only, with no MX, TXT, NS or CNAME query, no per-resolver server and no timeout; node:dns/promises has all three
import { Resolver } from "node:dns/promises";
// biome-ignore lint/style/noRestrictedImports: Bun.connect cannot end an attempt that has not opened
import { connect as connectSocket } from "node:net";
import {
  type DnsRecordType,
  type IpVersion,
  tcpExchangeMaxBytes,
} from "@/shared/schemas/monitor.ts";
import {
  isIpLiteral,
  type PeerCertificate,
  type ReadTls,
  type TlsTarget,
} from "./certificate.ts";
import type { QueryDatabase } from "./database.ts";
import { liveDrivers, queryOnce } from "./database-io.ts";
import {
  type DnsQuery,
  type DnsRecords,
  type Resolve,
  textOfRecords,
} from "./dns.ts";
import type { RequestDocker } from "./docker.ts";
import { requestDocker } from "./docker-io.ts";
import type { CallGrpc, GrpcCall, GrpcReply } from "./grpc.ts";
import type { CheckIo, Opens, ResolveAddress } from "./http.ts";
import { createTokenCache } from "./oauth2.ts";
import {
  type RegistrationIo,
  registrationReadTimeoutMs,
} from "./registration.ts";
import { startTlsDialogue, startTlsRefusedCode } from "./starttls.ts";
import { type Connect, type ConnectTarget, ReplyError } from "./tcp.ts";
import type { HandshakeTls, TlsHandshake } from "./tls.ts";
import type { AskUdp, UdpAsk } from "./udp.ts";
import type { AskWebSocket, WebSocketAsk } from "./websocket.ts";

/** Everything a check type may borrow. */
export interface LiveIo extends CheckIo {
  readonly askUdp: AskUdp;
  readonly askWebSocket: AskWebSocket;
  readonly callGrpc: CallGrpc;
  readonly connect: Connect;
  readonly handshakeTls: HandshakeTls;
  /** Required here, so the bundle cannot leave the HTTP check without them. */
  readonly opens: Opens;
  readonly queryDatabase: QueryDatabase;
  readonly readTls: ReadTls;
  readonly requestDocker: RequestDocker;
  readonly resolve: Resolve;
  readonly resolveAddress: ResolveAddress;
  readonly whois: RegistrationIo["whois"];
}

/** What `Bun.connect` is to the adapters: the options they pass and the socket they get back. */
export type SocketOpener = typeof Bun.connect;

/** A resolver instance as `node:dns/promises` shapes it: its servers, one query, and a cancel. */
export interface RecordResolver {
  cancel: () => void;
  resolve: (name: string, recordType: DnsRecordType) => Promise<DnsRecords>;
  setServers: (servers: readonly string[]) => void;
}

/** Makes a resolver whose queries give up after `timeoutMs`; the default is the system's servers from `/etc/resolv.conf`. */
export type ResolverFactory = (timeoutMs: number) => RecordResolver;

type Handlers = Parameters<SocketOpener>[0]["socket"];

function timeoutError(): DOMException {
  return new DOMException("The operation timed out.", "TimeoutError");
}

/** The error of a socket the peer closed before the outcome arrived; its code is one the HTTP map already knows. */
function closedError(): Error {
  return Object.assign(new Error("connection closed before the handshake"), {
    code: "ConnectionClosed",
  });
}

/** The one thing the adapters need of a socket after the outcome: closing it. */
interface Closable {
  end: () => void;
}

/**
 * One promise settled by whichever comes first: the socket's own outcome or
 * the timer. `Bun.connect` has no timeout of its own, so
 * the timer stands in; a socket still open when the timer fires, or that
 * opens after it, is closed at once.
 */
function withinTimeout<T>(
  timeoutMs: number,
  start: (settle: {
    /** Answers whether this call settled the outcome, so the caller knows it owns closing the socket. */
    reject: (error: unknown) => boolean;
    resolve: (value: T) => boolean;
    /** Whether the outcome is already settled, as by the timer while the caller was waiting on something else. */
    settled: () => boolean;
  }) => Promise<Closable>,
  /** What a timer that ran out rejects with. */
  late: () => Error = timeoutError
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let socket: Closable | undefined;
    const timer = setTimeout(() => {
      finish(reject, late());
      socket?.end();
    }, timeoutMs);
    function finish<V>(fn: (value: V) => void, value: V): boolean {
      if (settled) {
        return false;
      }
      settled = true;
      clearTimeout(timer);
      fn(value);
      return true;
    }
    // Through a chain so an opener that throws instead of rejecting lands in the same catch and clears the timer.
    Promise.resolve()
      .then(() =>
        start({
          reject: (error) => finish(reject, error),
          resolve: (value) => finish(resolve, value),
          settled: () => settled,
        })
      )
      .then((opened) => {
        socket = opened;
        if (settled) {
          opened.end();
        }
      })
      .catch((error: unknown) => finish(reject, error));
  });
}

/** The system's resolver through Bun, which answers an address of the other version when asked for one of an address, so those are left out. */
export const resolveAddress: ResolveAddress = async (host, ipVersion) => {
  const answers = await Bun.dns
    .lookup(host, { family: ipVersion ?? 0 })
    .catch(() => []);
  const found = answers
    .filter(({ family }) => ipVersion === undefined || family === ipVersion)
    .map(({ address }) => address);
  if (found.length === 0) {
    throw Object.assign(
      new Error(
        `no ${ipVersion === undefined ? "IP" : `IPv${ipVersion}`} address found for ${host}`
      ),
      { code: "ENOTFOUND" }
    );
  }
  return found;
};

/** A connection that opens is closed at once; one that has not opened in time is ended, so none is left pending. */
export const opens: Opens = (ip, port, withinMs) =>
  new Promise((done) => {
    const socket = connectSocket({ host: ip, port });
    const settle = (open: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      done(open);
    };
    const timer = setTimeout(() => settle(false), withinMs);
    socket.once("connect", () => settle(true));
    // Kept on: an error with no listener would end the process.
    socket.on("error", () => settle(false));
  });

/** The address of the version the system prefers first. */
async function firstAddress(
  host: string,
  ipVersion: IpVersion
): Promise<string> {
  const [address = host] = await resolveAddress(host, ipVersion);
  return address;
}

/** Connects, over TLS when asked, sends what the target names and answers the address reached. With a text to find, it waits for the reply's first KB to hold it; a reply without it is a `ReplyError`. */
export function openConnection(
  target: ConnectTarget,
  connect: SocketOpener
): Promise<string> {
  const { ipVersion, replyContains } = target;
  const chunks: Uint8Array[] = [];
  let connected = false;
  const heard = () =>
    Buffer.from(Bun.concatArrayBuffers(chunks)).subarray(
      0,
      tcpExchangeMaxBytes
    );
  const reply = () => new TextDecoder().decode(heard());
  return withinTimeout<string>(
    target.timeoutMs,
    ({ reject, resolve }) => {
      const begin = (opened: Bun.Socket<unknown>) => {
        connected = true;
        if (replyContains === undefined) {
          if (resolve(opened.remoteAddress)) {
            opened.end();
          }
          return;
        }
        if (target.send) {
          opened.write(target.send);
        }
      };
      const socket: Handlers = {
        close: () => {
          reject(connected ? new ReplyError(reply()) : closedError());
        },
        connectError: (_socket, error) => {
          reject(error);
        },
        data: (opened, data) => {
          if (replyContains === undefined) {
            return;
          }
          chunks.push(new Uint8Array(data));
          const said = heard();
          const full = said.byteLength >= tcpExchangeMaxBytes;
          if (
            said.includes(replyContains)
              ? resolve(opened.remoteAddress)
              : full && reject(new ReplyError(reply()))
          ) {
            opened.end();
          }
        },
        error: (_socket, error) => {
          reject(error);
        },
        handshake: (opened, _success, authorizationError) => {
          if (!authorizationError) {
            begin(opened);
          } else if (reject(authorizationError)) {
            opened.end();
          }
        },
        open: (opened) => {
          if (!target.tls) {
            begin(opened);
          }
        },
      };
      const options = {
        port: target.port,
        socket,
        // Verification is asked for by name: with an empty option Bun 1.4.5 closes an untrusted peer without saying why.
        ...(target.tls && {
          tls: {
            rejectUnauthorized: true,
            ...(!isIpLiteral(target.host) && { serverName: target.host }),
          },
        }),
      };
      return ipVersion === undefined
        ? connect({ ...options, hostname: target.host })
        : firstAddress(target.host, ipVersion).then((hostname) =>
            connect({ ...options, hostname })
          );
    },
    () => (chunks.length > 0 ? new ReplyError(reply()) : timeoutError())
  );
}

/** Completes a TLS handshake without refusing an unverified peer, after the protocol's STARTTLS when the target names one, and answers the leaf certificate with what the verification found; rejects on a connection error, a refused STARTTLS or the timeout. */
export function handshakeTls(
  target: TlsTarget,
  connect: SocketOpener
): Promise<TlsHandshake> {
  return withinTimeout(target.timeoutMs, ({ reject, resolve }) => {
    const failures = {
      close: () => {
        reject(closedError());
      },
      connectError: (_socket: unknown, error: Error) => {
        reject(error);
      },
      error: (_socket: unknown, error: Error) => {
        reject(error);
      },
    };
    const secure: Handlers = {
      ...failures,
      data: () => undefined,
      // A leaf that arrived is the answer whatever the verification said (a name mismatch fails it with a readable leaf); no leaf means the handshake did not happen, as on a port that speaks no TLS (probed on Bun 1.5.0).
      handshake: (opened, _success, authorizationError) => {
        const peer: PeerCertificate | undefined = opened.getPeerCertificate();
        const settled = peer?.fingerprint256
          ? resolve({ peer, verifyError: authorizationError ?? undefined })
          : reject(authorizationError ?? closedError());
        if (settled) {
          opened.end();
        }
      },
    };
    const tls = {
      rejectUnauthorized: false,
      ...(target.serverName ? { serverName: target.serverName } : {}),
    };
    const to = { port: target.port };
    // The record is of the address the check goes to: one of the version the monitor keeps to.
    const host =
      target.ipVersion === undefined
        ? Promise.resolve(target.host)
        : firstAddress(target.host, target.ipVersion);
    if (target.startTls === undefined) {
      return host.then((hostname) =>
        connect({ ...to, hostname, socket: secure, tls })
      );
    }
    const dialogue = startTlsDialogue(target.startTls);
    let upgraded = false;
    const plain: Handlers = {
      ...failures,
      data: (opened, data) => {
        // The plain socket still hears the handshake's own bytes.
        if (upgraded) {
          return;
        }
        const step = dialogue.read(data);
        if ("send" in step) {
          opened.write(step.send);
        } else if ("upgrade" in step) {
          upgraded = true;
          opened.upgradeTLS({ socket: secure, tls });
        } else if (
          "refused" in step &&
          reject(
            Object.assign(
              new Error(`the server refused STARTTLS: ${step.refused}`),
              { code: startTlsRefusedCode }
            )
          )
        ) {
          opened.end();
        }
      },
      open: (opened) => {
        if (dialogue.opening) {
          opened.write(dialogue.opening);
        }
      },
    };
    return host.then((hostname) => connect({ ...to, hostname, socket: plain }));
  });
}

/** Completes a TLS handshake without verifying the peer and answers its leaf certificate; rejects on a connection error or the timeout. */
export async function readPeerCertificate(
  target: TlsTarget,
  connect: SocketOpener
): Promise<PeerCertificate> {
  return (await handshakeTls(target, connect)).peer;
}

/** How Bun 1.5 words a handshake the server answered with HTTP and no upgrade; the status is nowhere else on the error. */
const refusedHandshake = /Expected 101 status code: (\d{3})$/;

/** At most this much of a message is read as text: enough for any expected value, whatever the server sends. */
const messageReadLength = 65_536;

/** A message as text: a text frame as it is, a binary one as UTF-8. */
function textOfMessage(data: unknown): string {
  const text =
    data instanceof ArrayBuffer
      ? new TextDecoder().decode(
          new Uint8Array(data, 0, Math.min(data.byteLength, messageReadLength))
        )
      : String(data);
  return text.slice(0, messageReadLength);
}

/** Opens a WebSocket, sends the message when there is one and answers the first message the server sends, or nothing once open when the check waits for none; rejects on a connection error, a refused handshake (with its `status`), a close before the answer, or the timeout. */
export function askWebSocket(
  ask: WebSocketAsk,
  Socket: typeof WebSocket = WebSocket
): Promise<string | undefined> {
  return withinTimeout<string | undefined>(
    ask.timeoutMs,
    ({ reject, resolve }) => {
      const socket = new Socket(ask.url);
      socket.binaryType = "arraybuffer";
      const closing = (settled: boolean) => {
        if (settled) {
          socket.close();
        }
      };
      socket.addEventListener("open", () => {
        if (ask.message !== undefined) {
          socket.send(ask.message);
        }
        if (!ask.awaitReply) {
          closing(resolve(undefined));
        }
      });
      socket.addEventListener("message", (event) => {
        closing(resolve(textOfMessage(event.data)));
      });
      socket.addEventListener("error", (event) => {
        const error: unknown =
          event instanceof ErrorEvent ? event.error : undefined;
        if (!(error instanceof Error)) {
          reject(closedError());
          return;
        }
        const status = refusedHandshake.exec(error.message)?.[1];
        reject(
          status === undefined
            ? error
            : Object.assign(error, { status: Number(status) })
        );
      });
      socket.addEventListener("close", (event) => {
        reject(
          Object.assign(
            new Error(
              `the server closed the connection (${event.code}) before its first message`
            ),
            { code: "ConnectionClosed" }
          )
        );
      });
      return Promise.resolve({ end: () => socket.close() });
    }
  );
}

/** `node:http2`, loaded by the first gRPC check, so an install with no gRPC monitor never pays for it: about 8 MB to load and 30 MB in use, measured on Bun 1.5. Bun's `fetch` speaks HTTP/2 only over TLS and shows no trailers, where gRPC keeps its status. */
const loadHttp2 = () => import("node:http2");

/** What the adapter needs of `node:http2`; a test hands in a `connect` that trusts its own CA. */
export type Http2Loader = () => Promise<
  Pick<Awaited<ReturnType<typeof loadHttp2>>, "connect">
>;

/** A health reply is seven bytes; a reply past this is no answer. */
const grpcReplyBytes = 4096;

/** A header as text: gRPC's are single-valued. */
function headerText(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Makes one unary gRPC call over a fresh HTTP/2 connection and answers its statuses and its reply; rejects on a connection error, a connection that ended with no answer, a reply past the cap or the timeout. */
export function callGrpc(
  call: GrpcCall,
  load: Http2Loader = loadHttp2
): Promise<GrpcReply> {
  return withinTimeout<GrpcReply>(call.timeoutMs, async (settle) => {
    const { connect } = await load();
    const session = connect(call.authority);
    const closing = (settled: boolean) => {
      if (settled) {
        session.destroy();
      }
    };
    const failing = (error: unknown) => closing(settle.reject(error));
    session.on("error", failing);
    const stream = session.request({
      ":method": "POST",
      ":path": call.path,
      "content-type": "application/grpc",
      te: "trailers",
    });
    let head: Record<string, unknown> | undefined;
    let trailers: Record<string, unknown> = {};
    const chunks: Uint8Array[] = [];
    let read = 0;
    stream.on("response", (headers) => {
      head = headers;
    });
    stream.on("trailers", (headers) => {
      trailers = headers;
    });
    stream.on("data", (chunk: Uint8Array) => {
      read += chunk.byteLength;
      if (read > grpcReplyBytes) {
        failing(new Error("the gRPC reply is past its cap"));
        return;
      }
      chunks.push(chunk);
    });
    stream.on("error", failing);
    stream.on("end", () => {
      // A stream that ends with no headers is a connection the server closed: one that speaks TLS asked in plain, or the reverse.
      if (head === undefined) {
        failing(closedError());
        return;
      }
      const status = headerText(trailers["grpc-status"] ?? head["grpc-status"]);
      closing(
        settle.resolve({
          body: Bun.concatArrayBuffers(chunks, grpcReplyBytes, true),
          grpcMessage: headerText(
            trailers["grpc-message"] ?? head["grpc-message"]
          ),
          grpcStatus: status === undefined ? undefined : Number(status),
          httpStatus: Number(head[":status"]),
        })
      );
    });
    stream.end(call.body);
    return { end: () => session.destroy() };
  });
}

/** What `Bun.udpSocket` is to the adapter. */
export type UdpOpener = typeof Bun.udpSocket;

/** A host's addresses and their families; an address answers itself. */
export type AddressLookup = (
  host: string
) => Promise<readonly { readonly address: string; readonly family: number }[]>;

/** The platform's own resolver on a thread pool, which is how `Bun.connect` finds a TCP monitor's host. */
const systemLookup: AddressLookup = (host) =>
  Bun.dns.lookup(host, { backend: "system" });

/** Sends one datagram to the host and port and answers the first one they send back; rejects on a name that does not resolve, a port that answers "unreachable", a send the system refuses, or the timeout when nothing comes back. */
export function askUdp(
  ask: UdpAsk,
  open: UdpOpener = Bun.udpSocket,
  lookup: AddressLookup = systemLookup
): Promise<Uint8Array> {
  return withinTimeout<Uint8Array>(ask.timeoutMs, async (settle) => {
    // Looked up here and never by the socket: Bun.udpSocket resolves a name on the main thread, which holds every other check and request until the resolver answers.
    const addresses = await lookup(ask.host).catch((error: unknown) => {
      throw Object.assign(new Error(String(error), { cause: error }), {
        code: "DNSResolutionFailed",
      });
    });
    // An IPv4 address first; a host with only an IPv6 one needs a socket of that family.
    const target = addresses.find(({ family }) => family === 4) ?? addresses[0];
    if (!target) {
      throw Object.assign(new Error(`no address for ${ask.host}`), {
        code: "DNSResolutionFailed",
      });
    }
    // The timer ended the wait while the name was being looked up: nothing is sent.
    if (settle.settled()) {
      return { end: () => undefined };
    }
    let socket: Awaited<ReturnType<UdpOpener>> | undefined;
    const closing = (settled: boolean) => {
      if (settled) {
        socket?.close();
      }
    };
    const opened = await open({
      connect: { hostname: target.address, port: ask.port },
      ...(target.family === 6 ? { hostname: "::" } : {}),
      socket: {
        // The buffer is the socket's own, reused for the next datagram.
        data: (_socket, data) => closing(settle.resolve(new Uint8Array(data))),
        error: (error) => closing(settle.reject(error)),
      },
    });
    socket = opened;
    try {
      opened.send(ask.payload);
    } catch (error) {
      // A send the system refuses (a datagram too large, a local firewall) throws, and nothing else would close the socket.
      opened.close();
      throw error;
    }
    return { end: () => opened.close() };
  });
}

/** A WHOIS reply past this many bytes is no answer; a registry's runs to a few kilobytes. */
export const whoisReplyBytes = 65_536;

/** Sends the query to the WHOIS server on port 43 and answers the reply as text once the server closes; rejects on a connection error, the timeout or a reply past the cap. */
export function askWhois(
  server: string,
  query: string,
  connect: SocketOpener,
  timeoutMs = registrationReadTimeoutMs
): Promise<string> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  return withinTimeout<string>(timeoutMs, ({ reject, resolve }) => {
    // The server closing its side ends the reply (RFC 3912).
    const replied = () => {
      resolve(new TextDecoder().decode(Bun.concatArrayBuffers(chunks)));
    };
    const socket: Handlers = {
      close: replied,
      connectError: (_socket, error) => {
        reject(error);
      },
      data: (opened, data) => {
        size += data.byteLength;
        if (size > whoisReplyBytes) {
          if (reject(new Error("the WHOIS reply is past its cap"))) {
            opened.end();
          }
          return;
        }
        chunks.push(new Uint8Array(data));
      },
      end: (opened) => {
        replied();
        opened.end();
      },
      error: (_socket, error) => {
        reject(error);
      },
      open: (opened) => {
        opened.write(`${query}\r\n`);
      },
    };
    return connect({ hostname: server, port: 43, socket });
  });
}

/** Runs one query on a fresh resolver, pointed at the custom server when the query names one, and answers each record as text. */
export async function resolveRecords(
  query: DnsQuery,
  makeResolver: ResolverFactory
): Promise<readonly string[]> {
  const resolver = makeResolver(query.timeoutMs);
  if (query.resolver !== undefined) {
    resolver.setServers([query.resolver]);
  }
  // c-ares spends the timeout once per server in resolv.conf and never under about a second; the query's own timer bounds the whole attempt.
  const records = await withinTimeout<DnsRecords>(query.timeoutMs, (settle) => {
    resolver
      .resolve(query.name, query.recordType)
      .then(settle.resolve, settle.reject);
    return Promise.resolve({ end: () => resolver.cancel() });
  });
  return textOfRecords(query.recordType, records);
}

/** How long one try waits for its answer: a query or an answer lost on the way is asked for again after it. */
const resolverTryMs = 5000;

/** A `node:dns` resolver that keeps asking until the timeout, which the query's own timer then enforces; each record type through its own typed query. */
function nodeResolver(timeoutMs: number): RecordResolver {
  // Enough tries to outlast the timeout, so a slow resolver gets all of it.
  const resolver = new Resolver({
    timeout: Math.min(timeoutMs, resolverTryMs),
    tries: Math.ceil(timeoutMs / resolverTryMs),
  });
  const queries: Record<DnsRecordType, (name: string) => Promise<DnsRecords>> =
    {
      A: (name) => resolver.resolve4(name),
      AAAA: (name) => resolver.resolve6(name),
      CNAME: (name) => resolver.resolveCname(name),
      MX: (name) => resolver.resolveMx(name),
      NS: (name) => resolver.resolveNs(name),
      TXT: (name) => resolver.resolveTxt(name),
    };
  return {
    cancel: () => resolver.cancel(),
    resolve: (name, recordType) => queries[recordType](name),
    setServers: (servers) => resolver.setServers([...servers]),
  };
}

/** The bundle over the real platform. */
export function liveIo(): LiveIo {
  return {
    // The OAuth 2.0 tokens of the monitors this process checks, kept between their checks.
    tokens: createTokenCache(),
    askUdp,
    askWebSocket,
    callGrpc,
    connect: (target) => openConnection(target, Bun.connect),
    fetch,
    handshakeTls: (target) => handshakeTls(target, Bun.connect),
    now: Date.now,
    queryDatabase: (query) => queryOnce(query, liveDrivers),
    readTls: (target) => readPeerCertificate(target, Bun.connect),
    requestDocker,
    resolve: (query) => resolveRecords(query, nodeResolver),
    opens,
    resolveAddress,
    sleep: Bun.sleep,
    whois: (server, query) => askWhois(server, query, Bun.connect),
  };
}

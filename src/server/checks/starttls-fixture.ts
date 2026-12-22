/**
 * Test support: a server on a free loopback port that speaks the plain half
 * of SMTP, IMAP or LDAP and upgrades the connection to TLS when asked, as a
 * real one does. Not product code.
 */
import type { StartTlsProtocol } from "@/shared/schemas/monitor.ts";

export interface StartTlsServer {
  readonly port: number;
  readonly stop: () => void;
}

/** The extended response to message 1 with result code 0, as OpenLDAP writes it. */
const ldapAccepted = Uint8Array.from([
  0x30, 0x0c, 0x02, 0x01, 0x01, 0x78, 0x07, 0x0a, 0x01, 0x00, 0x04, 0x00, 0x04,
  0x00,
]);

/** What the server says on open, and what it answers each command with; the last answer is the one that accepts the upgrade. */
const scripts: Readonly<
  Record<
    StartTlsProtocol,
    {
      readonly accepts: string | Uint8Array;
      readonly greeting?: string;
      readonly refuses: string | Uint8Array;
      readonly replies: Readonly<Record<string, string>>;
      readonly upgradeOn: string | undefined;
    }
  >
> = {
  imap: {
    accepts: "a1 OK Begin TLS negotiation now\r\n",
    greeting: "* OK [CAPABILITY IMAP4rev1 STARTTLS] ready\r\n",
    refuses: "a1 BAD unknown command\r\n",
    replies: {},
    upgradeOn: "a1 STARTTLS",
  },
  ldap: {
    accepts: ldapAccepted,
    // Result code 2, a protocol error.
    refuses: ldapAccepted.with(9, 2),
    replies: {},
    upgradeOn: undefined,
  },
  smtp: {
    accepts: "220 2.0.0 Ready to start TLS\r\n",
    greeting: "220 mail.example.test ESMTP\r\n",
    refuses: "502 5.5.1 command not recognized\r\n",
    replies: { EHLO: "250-mail.example.test\r\n250 STARTTLS\r\n" },
    upgradeOn: "STARTTLS",
  },
};

/** Serves the protocol's STARTTLS with the certificate; `refuse` answers the upgrade request as a server without STARTTLS does, and `silent` accepts the connection and says nothing. */
export function startTlsServer(
  protocol: StartTlsProtocol,
  pem: { readonly cert: string; readonly key: string },
  behaviour: {
    /** What it says to anything sent over TLS. */
    readonly answer?: string;
    readonly refuse?: boolean;
    readonly silent?: boolean;
    /** Sends the accepting answer in two writes, cut after this many bytes, with a pause between them. */
    readonly splitAt?: number;
  } = {}
): StartTlsServer {
  const script = scripts[protocol];
  // The plain socket still hears the handshake's own bytes once it has upgraded; each client is told apart by its port.
  const upgraded = new Set<number>();
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket, data) {
        if (behaviour.silent || upgraded.has(socket.remotePort)) {
          return;
        }
        const line = new TextDecoder().decode(data);
        const reply = Object.entries(script.replies).find(([command]) =>
          line.startsWith(command)
        );
        if (reply) {
          socket.write(reply[1]);
          return;
        }
        if (
          script.upgradeOn !== undefined &&
          !line.startsWith(script.upgradeOn)
        ) {
          return;
        }
        if (behaviour.refuse) {
          socket.write(script.refuses);
          return;
        }
        upgraded.add(socket.remotePort);
        const upgrade = () =>
          socket.upgradeTLS({
            socket: {
              data: (secure) => {
                if (behaviour.answer !== undefined) {
                  secure.write(behaviour.answer);
                }
              },
              error: () => undefined,
            },
            tls: pem,
          });
        const { accepts } = script;
        if (behaviour.splitAt === undefined || typeof accepts === "string") {
          socket.write(accepts);
          upgrade();
          return;
        }
        socket.write(accepts.subarray(0, behaviour.splitAt));
        setTimeout(() => {
          // Upgrading a closed socket throws, into whichever test runs then.
          if (socket.readyState === 1) {
            socket.write(accepts.subarray(behaviour.splitAt));
            upgrade();
          }
        }, 30);
      },
      error: () => undefined,
      open(socket) {
        if (script.greeting !== undefined && !behaviour.silent) {
          socket.write(script.greeting);
        }
      },
    },
  });
  return { port: server.port, stop: () => server.stop(true) };
}

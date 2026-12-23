import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { createChannel } from "@/server/notify/channels.ts";
import { fakeSmtp } from "@/server/notify/fixture.ts";
import { runSql } from "@/server/storage/fixture.ts";
import {
  createAuth,
  mailSettled,
  operatorName,
  resetLinkOf,
  resetLinkOpen,
  resetPagePath,
} from "./auth.ts";
import {
  authWithOperator,
  call,
  capturingMail,
  cookiesOf,
  type Scratch,
  scratchStorage,
  setsSession,
  signIn,
  testEmail,
  testOrigin,
  testSecrets,
} from "./fixture.ts";
import { authMailOver } from "./mail.ts";
import { chooseAuthEmailChannel } from "./second-step.ts";

// Password recovery with email: "forgot password" through Better
// Auth's core request endpoint, the link to the set-new-password page, and
// the reset that ends every session and forgets every trusted browser. Over
// the handler, on both backends.

let open: Scratch | undefined;
async function scratch(): Promise<Scratch> {
  open = await scratchStorage();
  return open;
}
afterEach(async () => {
  setSystemTime();
  await open?.cleanup();
  open = undefined;
});

const tokenOf = (link: string) => new URL(link).searchParams.get("token") ?? "";
const newPassword = "a brand new password";

describe("forgot password", () => {
  test("emails the operator a reset link to the set-new-password page, carrying a one-time token", async () => {
    const { storage } = await scratch();
    const { mail, sent } = capturingMail();
    const auth = await authWithOperator(storage, mail);
    const response = await call(auth, "/request-password-reset", {
      body: { email: testEmail },
    });
    expect(response.status).toBe(200);
    expect(sent).toHaveLength(1);
    const [message] = sent;
    expect(message?.kind).toBe("reset_link");
    expect(message?.to).toBe(testEmail);
    const link = new URL(message?.value ?? "");
    expect(link.origin).toBe(testOrigin);
    expect(link.pathname).toBe(resetPagePath);
    expect(tokenOf(message?.value ?? "").length).toBeGreaterThanOrEqual(24);
    expect(resetLinkOf(testOrigin, "abc")).toBe(
      `${testOrigin}${resetPagePath}?token=abc`
    );
  });

  test("answers the same for an address that is not the account's, and sends nothing", async () => {
    const { storage } = await scratch();
    const { mail, sent } = capturingMail();
    const auth = await authWithOperator(storage, mail);
    const response = await call(auth, "/request-password-reset", {
      body: { email: "someone@example.org" },
    });
    expect(response.status).toBe(200);
    expect(sent).toEqual([]);
  });

  test("while the email channel fails, the operator's address and an unknown one get the same answer", async () => {
    const { storage } = await scratch();
    const { mail } = capturingMail({ failResetLink: true });
    const auth = await authWithOperator(storage, mail);
    const operator = await call(auth, "/request-password-reset", {
      body: { email: testEmail },
    });
    const unknown = await call(auth, "/request-password-reset", {
      body: { email: "someone@example.org" },
    });
    expect(operator.status).toBe(unknown.status);
    expect(await operator.text()).toBe(await unknown.text());
  });

  test("answers the operator's address before the reset link's send ends, so the time does not tell the account's address", async () => {
    const { storage } = await scratch();
    const held = Promise.withResolvers<void>();
    let sent = false;
    const auth = await authWithOperator(storage, {
      code: () => Promise.resolve(true),
      resetLink: async () => {
        await held.promise;
        sent = true;
        return true;
      },
    });
    const answering = call(auth, "/request-password-reset", {
      body: { email: testEmail },
    });
    try {
      const answer = await Promise.race([
        answering,
        Bun.sleep(1000).then(() => "still waiting for the send" as const),
      ]);
      expect(typeof answer === "string" ? answer : answer.status).toBe(200);
      expect(sent).toBe(false);
    } finally {
      held.resolve();
      await answering;
    }
  });

  test("the stop path's wait lasts until a reset link handed off has been sent", async () => {
    const { storage } = await scratch();
    const held = Promise.withResolvers<void>();
    let sent = false;
    const auth = await authWithOperator(storage, {
      code: () => Promise.resolve(true),
      resetLink: async () => {
        await held.promise;
        sent = true;
        return true;
      },
    });
    const answering = call(auth, "/request-password-reset", {
      body: { email: testEmail },
    });
    // Released after one second, so a build that waits for the send still answers.
    const release = setTimeout(() => held.resolve(), 1000);
    await answering;
    const settling = mailSettled();
    const state = await Promise.race([
      settling.then(() => "settled" as const),
      Bun.sleep(50).then(() => "waiting" as const),
    ]);
    held.resolve();
    clearTimeout(release);
    await Promise.all([answering, settling]);
    expect(state).toBe("waiting");
    expect(sent).toBe(true);
  });

  test("the stop path's wait also lasts for a reset link handed off while it is already waiting", async () => {
    const { storage } = await scratch();
    const holds = [
      Promise.withResolvers<void>(),
      Promise.withResolvers<void>(),
    ];
    const finished: number[] = [];
    let started = 0;
    const auth = await authWithOperator(storage, {
      code: () => Promise.resolve(true),
      resetLink: async () => {
        const index = started;
        started += 1;
        await holds[index]?.promise;
        finished.push(index);
        return true;
      },
    });
    const request = () =>
      call(auth, "/request-password-reset", { body: { email: testEmail } });
    await request();
    const settling = mailSettled();
    // A request still in flight when the server stopped hands its send off now.
    await request();
    holds[0]?.resolve();
    const state = await Promise.race([
      settling.then(() => "settled" as const),
      Bun.sleep(50).then(() => "waiting" as const),
    ]);
    holds[1]?.resolve();
    await settling;
    expect(state).toBe("waiting");
    expect(finished).toEqual([0, 1]);
  });

  test("the token is Better Auth's core verification row, the same on both backends, and it is gone once used", async () => {
    const { location, storage } = await scratch();
    const { mail, sent } = capturingMail();
    const auth = await authWithOperator(storage, mail);
    await call(auth, "/request-password-reset", { body: { email: testEmail } });
    const token = tokenOf(sent[0]?.value ?? "");
    const rows = () =>
      runSql(
        location,
        "SELECT identifier, value FROM auth_verification WHERE identifier = ?",
        [`reset-password:${token}`]
      );
    const [row] = await rows();
    const [user] = await runSql(location, "SELECT id FROM auth_user");
    expect(row?.value).toBe(user?.id);
    await call(auth, "/reset-password", { body: { newPassword, token } });
    expect(await rows()).toEqual([]);
  });

  test("a reset request: the fourth in a minute from one address is refused until the minute is out", async () => {
    const { storage } = await scratch();
    const auth = await authWithOperator(storage);
    const address = "198.51.200.1";
    const body = { email: "nobody@example.org" };
    for (let i = 0; i < 3; i += 1) {
      expect(
        // biome-ignore lint/performance/noAwaitInLoops: each request counts against the limit after the one before it
        (await call(auth, "/request-password-reset", { address, body })).status
      ).toBe(200);
    }
    const fourth = await call(auth, "/request-password-reset", {
      address,
      body,
    });
    expect(fourth.status).toBe(429);
    // Seconds left in the window: a ten-second window would answer ten at most.
    expect(Number(fourth.headers.get("x-retry-after"))).toBeGreaterThan(50);
  });
});

describe("the reset links an account is mailed", () => {
  /** An email channel that sends through the SMTP test server at the port. */
  async function emailChannel(s: Scratch, name: string, port: number) {
    const created = await createChannel(s.storage, s.boot.installKey, {
      appliesToNew: false,
      name,
      type: "email",
      values: {
        from: "raaqeb@example.com",
        host: "127.0.0.1",
        port: String(port),
        security: "none",
        to: "team@example.com",
      },
    });
    if (!created.ok) {
      throw new Error("the email channel was not created");
    }
    return created.channel.id;
  }

  /** The operator and another account, their reset links mailed through an SMTP test server. */
  async function withMailedLinks() {
    const s = await scratch();
    const smtp = fakeSmtp();
    await emailChannel(s, "Mail", smtp.port);
    const auth = await authWithOperator(
      s.storage,
      authMailOver(
        s.storage,
        s.boot.installKey,
        { fetch, now: Date.now },
        () => undefined
      )
    );
    const other = "other@example.com";
    await auth.api.signUpEmail({
      body: { email: other, name: "", password: "a password" },
    });
    return {
      ask: (email: string) =>
        call(auth, "/request-password-reset", { body: { email } }),
      mails: async () => {
        await mailSettled();
        return smtp.messages.length;
      },
      other,
      smtp,
    };
  }

  /** An answer as a client reads it: its status, its headers and its body. */
  const read = async (answer: Response) => [
    answer.status,
    [...answer.headers].sort(),
    await answer.text(),
  ];

  test("forty asks at once for one account's reset link, each from its own address: five are mailed", async () => {
    const { ask, mails, other, smtp } = await withMailedLinks();
    try {
      const started = Date.now();
      setSystemTime(started);
      const answers = await Promise.all(
        Array.from({ length: 40 }, () => ask(testEmail))
      );
      expect(answers.map((answer) => answer.status)).toEqual(
        new Array(40).fill(200)
      );
      expect(await mails()).toBe(5);
      // Another account's link is its own.
      await ask(other);
      expect(await mails()).toBe(6);
      // A link lasts an hour, and so does the count.
      setSystemTime(started + 60 * 60 * 1000 - 1);
      await ask(testEmail);
      expect(await mails()).toBe(6);
      setSystemTime(started + 60 * 60 * 1000);
      await ask(testEmail);
      expect(await mails()).toBe(7);
    } finally {
      smtp.stop();
    }
  });

  test("five asks while the mail server refuses the account's address: the next, once mail goes, is mailed", async () => {
    const s = await scratch();
    const down = fakeSmtp({ refuseRecipient: testEmail });
    const up = fakeSmtp();
    try {
      const refusing = await emailChannel(s, "Down", down.port);
      const working = await emailChannel(s, "Up", up.port);
      await chooseAuthEmailChannel(s.storage, refusing);
      const auth = await authWithOperator(
        s.storage,
        authMailOver(
          s.storage,
          s.boot.installKey,
          { fetch, now: Date.now },
          () => undefined
        )
      );
      const ask = () =>
        call(auth, "/request-password-reset", { body: { email: testEmail } });
      for (let asked = 1; asked <= 5; asked += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: one ask after another
        expect((await ask()).status).toBe(200);
      }
      await mailSettled();
      // Each of the five reached the server and was refused there.
      expect(
        down.commands.filter((line) => line.startsWith("RCPT TO:"))
      ).toHaveLength(5);
      expect(down.messages).toHaveLength(0);
      await chooseAuthEmailChannel(s.storage, working);
      await ask();
      await mailSettled();
      expect(up.messages).toHaveLength(1);
    } finally {
      down.stop();
      up.stop();
    }
  });

  test("the fifth reset link mailed to an account in an hour: one log line, with no address in it", async () => {
    const { storage } = await scratch();
    const lines: string[] = [];
    const auth = createAuth({
      baseURL: testOrigin,
      database: storage.authDatabase,
      log: (line) => lines.push(line),
      mail: capturingMail().mail,
      secrets: testSecrets,
    });
    await auth.api.signUpEmail({
      body: { email: testEmail, name: operatorName, password: "a password" },
    });
    const ask = () =>
      call(auth, "/request-password-reset", { body: { email: testEmail } });
    for (let asked = 1; asked <= 4; asked += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: one ask after another
      await ask();
    }
    await mailSettled();
    expect(lines).toEqual([]);
    await Promise.all(Array.from({ length: 20 }, ask));
    await mailSettled();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("reset links");
    expect(lines[0]).not.toContain(testEmail);
  });

  test("an ask past the account's five: answered as the first was, and as an address with no account is", async () => {
    const { ask, mails, smtp } = await withMailedLinks();
    try {
      setSystemTime(Date.now());
      const first = await read(await ask(testEmail));
      for (let asked = 2; asked <= 5; asked += 1) {
        // biome-ignore lint/performance/noAwaitInLoops: one ask after another
        await ask(testEmail);
      }
      expect(await mails()).toBe(5);
      const past = await read(await ask(testEmail));
      const unknown = await read(await ask("nobody@example.org"));
      expect(await mails()).toBe(5);
      expect(first[0]).toBe(200);
      expect(past).toEqual(first);
      expect(unknown).toEqual(first);
    } finally {
      smtp.stop();
    }
  });
});

describe("a reset link that could not go", () => {
  test("is logged once, by the reason, never with the token or the link", async () => {
    const { boot, location, storage } = await scratch();
    const lines: string[] = [];
    const log = (line: string) => lines.push(line);
    // No email channel exists, so the send fails the way a refusing channel does.
    const auth = createAuth({
      baseURL: testOrigin,
      database: storage.authDatabase,
      log,
      mail: authMailOver(
        storage,
        boot.installKey,
        { fetch, now: Date.now },
        log
      ),
      secrets: testSecrets,
    });
    await auth.api.signUpEmail({
      body: { email: testEmail, name: operatorName, password: "a password" },
    });
    const response = await call(auth, "/request-password-reset", {
      body: { email: testEmail },
    });
    expect(response.status).toBe(200);
    // The send runs after the answer; the log line comes when it ends.
    await mailSettled();
    const [row] = await runSql(
      location,
      "SELECT identifier FROM auth_verification WHERE identifier LIKE 'reset-password:%'"
    );
    const token = String(row?.identifier ?? "").slice("reset-password:".length);
    expect(token.length).toBeGreaterThanOrEqual(24);
    expect(lines).toEqual(["the reset link was not sent: no email channel"]);
    expect(lines.join("\n")).not.toContain(token);
  });

  test("a send that throws after the answer is logged by Better Auth, never left unhandled", async () => {
    const { storage } = await scratch();
    const lines: string[] = [];
    const auth = createAuth({
      baseURL: testOrigin,
      database: storage.authDatabase,
      log: (line) => lines.push(line),
      mail: {
        code: () => Promise.resolve(true),
        resetLink: async () => {
          await Bun.sleep(10);
          throw new Error("the transport broke");
        },
      },
      secrets: testSecrets,
    });
    await auth.api.signUpEmail({
      body: { email: testEmail, name: operatorName, password: "a password" },
    });
    const response = await call(auth, "/request-password-reset", {
      body: { email: testEmail },
    });
    expect(response.status).toBe(200);
    expect(lines).toEqual([]);
    await mailSettled();
    expect(lines).toEqual(["better-auth: Failed to run background task:"]);
  });

  test("without a stored public address there is no link to make, and the request answers as for any address", async () => {
    const { storage } = await scratch();
    const { mail, sent } = capturingMail();
    const lines: string[] = [];
    const auth = createAuth({
      baseURL: undefined,
      database: storage.authDatabase,
      log: (line) => lines.push(line),
      mail,
      secrets: testSecrets,
    });
    await auth.api.signUpEmail({
      body: {
        email: testEmail,
        name: operatorName,
        password: "correct horse battery",
      },
    });
    const response = await call(auth, "/request-password-reset", {
      body: { email: testEmail },
    });
    expect(response.status).toBe(200);
    expect(sent).toEqual([]);
    expect(lines).toEqual([
      "the reset link was not sent: no public address is stored",
    ]);
  });
});

describe("whether the set-new-password page shows its form", () => {
  test("a link just sent is open; once used, or past its hour, or never sent, it is not", async () => {
    const { storage } = await scratch();
    const { mail, sent } = capturingMail();
    const auth = await authWithOperator(storage, mail);
    await call(auth, "/request-password-reset", { body: { email: testEmail } });
    const token = tokenOf(sent[0]?.value ?? "");
    const now = Date.now();
    expect(await resetLinkOpen(auth, token, now)).toBe(true);
    expect(await resetLinkOpen(auth, token, now + 61 * 60 * 1000)).toBe(false);
    expect(await resetLinkOpen(auth, "not-a-token", now)).toBe(false);
    expect(await resetLinkOpen(auth, "", now)).toBe(false);
    await call(auth, "/reset-password", { body: { newPassword, token } });
    expect(await resetLinkOpen(auth, token, now)).toBe(false);
  });
});

describe("the set-new-password page's reset", () => {
  test("sets the password once: the old one stops working, the new one signs in, and the link is spent", async () => {
    const { storage } = await scratch();
    const { mail, sent } = capturingMail();
    const auth = await authWithOperator(storage, mail);
    await call(auth, "/request-password-reset", { body: { email: testEmail } });
    const token = tokenOf(sent[0]?.value ?? "");
    const reset = await call(auth, "/reset-password", {
      body: { newPassword, token },
    });
    expect(reset.status).toBe(200);
    // No sign-in follows the reset.
    expect(setsSession(reset)).toBe(false);
    expect((await signIn(auth)).status).toBe(401);
    expect((await signIn(auth, { password: newPassword })).status).toBe(200);
    const again = await call(auth, "/reset-password", {
      body: { newPassword: "yet another password", token },
    });
    expect(again.status).toBe(400);
  });

  test("a token that is not one is refused", async () => {
    const { storage } = await scratch();
    const auth = await authWithOperator(storage);
    const response = await call(auth, "/reset-password", {
      body: { newPassword, token: "not-a-token" },
    });
    expect(response.status).toBe(400);
  });

  test("a reset's tries: the fourth token in ten seconds from one address is refused unjudged, no other's is", async () => {
    const { storage } = await scratch();
    const auth = await authWithOperator(storage);
    const address = "198.51.200.2";
    const statuses: number[] = [];
    for (let tried = 0; tried < 4; tried += 1) {
      // biome-ignore lint/performance/noAwaitInLoops: each try counts after the one before it
      const answer = await call(auth, "/reset-password", {
        address,
        body: { newPassword, token: `made-up-${tried}` },
      });
      statuses.push(answer.status);
    }
    expect(statuses).toEqual([400, 400, 400, 429]);
    const other = await call(auth, "/reset-password", {
      address: "198.51.200.3",
      body: { newPassword, token: "made-up" },
    });
    expect(other.status).toBe(400);
  });

  test("a password under eight characters is refused and the link stays usable", async () => {
    const { storage } = await scratch();
    const { mail, sent } = capturingMail();
    const auth = await authWithOperator(storage, mail);
    await call(auth, "/request-password-reset", { body: { email: testEmail } });
    const token = tokenOf(sent[0]?.value ?? "");
    const short = await call(auth, "/reset-password", {
      body: { newPassword: "short", token },
    });
    expect(short.status).toBe(400);
    const reset = await call(auth, "/reset-password", {
      body: { newPassword, token },
    });
    expect(reset.status).toBe(200);
  });

  test("ends every session and forgets every trusted browser", async () => {
    const { location, storage } = await scratch();
    const { mail, sent } = capturingMail();
    const auth = await authWithOperator(storage, mail);
    // A session, and a trusted browser through the second step.
    const first = await signIn(auth);
    const session = cookiesOf(first);
    await auth.api.enableTwoFactor({
      body: { method: "otp", password: "correct horse battery" },
      headers: new Headers({ cookie: session }),
    });
    const pending = cookiesOf(await signIn(auth));
    await call(auth, "/two-factor/send-otp", { body: {}, cookie: pending });
    const code = sent.find((m) => m.kind === "code")?.value ?? "";
    const verified = await call(auth, "/two-factor/verify-otp", {
      body: { code, trustDevice: true },
      cookie: pending,
    });
    expect(verified.status).toBe(200);
    const trusted = () =>
      runSql(
        location,
        "SELECT identifier FROM auth_verification WHERE identifier LIKE 'trust-device-%'"
      );
    const sessions = () => runSql(location, "SELECT id FROM auth_session");
    expect(await trusted()).toHaveLength(1);
    expect((await sessions()).length).toBeGreaterThanOrEqual(1);
    await call(auth, "/request-password-reset", { body: { email: testEmail } });
    const token = tokenOf(
      sent.findLast((m) => m.kind === "reset_link")?.value ?? ""
    );
    expect(
      (await call(auth, "/reset-password", { body: { newPassword, token } }))
        .status
    ).toBe(200);
    expect(await sessions()).toEqual([]);
    expect(await trusted()).toEqual([]);
    // The second step stays on: the email path leaves the switch alone.
    const [user] = await runSql(
      location,
      "SELECT two_factor_enabled FROM auth_user"
    );
    expect(Number(user?.two_factor_enabled)).toBe(1);
  });
});

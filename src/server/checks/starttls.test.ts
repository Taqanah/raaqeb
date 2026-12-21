import { describe, expect, test } from "bun:test";
import { startTlsDialogue } from "./starttls.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const hex = (text: string) =>
  Uint8Array.from(text.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));

describe("the STARTTLS exchange of an SMTP server", () => {
  test("greets, says EHLO, asks for STARTTLS and upgrades on 220", () => {
    const { opening, read } = startTlsDialogue("smtp");
    expect(opening).toBe(undefined);
    expect(read(bytes("220 mail.example.test ESMTP\r\n"))).toEqual({
      send: "EHLO localhost\r\n",
    });
    expect(
      read(bytes("250-mail.example.test\r\n250-SIZE 1000\r\n250 STARTTLS\r\n"))
    ).toEqual({ send: "STARTTLS\r\n" });
    expect(read(bytes("220 2.0.0 Ready to start TLS\r\n"))).toEqual({
      upgrade: true,
    });
  });

  test("waits for the last line of a reply that arrives in pieces", () => {
    const { read } = startTlsDialogue("smtp");
    expect(read(bytes("220-mail.example.test\r\n"))).toEqual({ wait: true });
    expect(read(bytes("220 rea"))).toEqual({ wait: true });
    expect(read(bytes("dy\r\n"))).toEqual({ send: "EHLO localhost\r\n" });
  });

  test("a server that does not offer STARTTLS is refused with its own line", () => {
    const { read } = startTlsDialogue("smtp");
    read(bytes("220 mail.example.test\r\n"));
    read(bytes("250 mail.example.test\r\n"));
    expect(read(bytes("502 5.5.1 command not recognized\r\n"))).toEqual({
      refused: "502 5.5.1 command not recognized",
    });
  });

  test("a greeting that turns the client away is refused", () => {
    const { read } = startTlsDialogue("smtp");
    expect(read(bytes("554 no service\r\n"))).toEqual({
      refused: "554 no service",
    });
  });

  test("an answer that never ends is cut off", () => {
    const { read } = startTlsDialogue("smtp");
    expect(read(bytes("220-".padEnd(16_384, "x")))).toEqual({ wait: true });
    expect(read(bytes("x"))).toEqual({
      refused: "the server's answer did not end",
    });
  });
});

describe("the STARTTLS exchange of an IMAP server", () => {
  test("greets, asks for STARTTLS under a tag and upgrades on the tagged OK", () => {
    const { read } = startTlsDialogue("imap");
    expect(
      read(bytes("* OK [CAPABILITY IMAP4rev1 STARTTLS] ready\r\n"))
    ).toEqual({ send: "a1 STARTTLS\r\n" });
    expect(read(bytes("a1 OK Begin TLS negotiation now\r\n"))).toEqual({
      upgrade: true,
    });
  });

  test("a tagged BAD is refused with its own line", () => {
    const { read } = startTlsDialogue("imap");
    read(bytes("* OK ready\r\n"));
    expect(read(bytes("a1 BAD unknown command\r\n"))).toEqual({
      refused: "a1 BAD unknown command",
    });
  });
});

describe("the StartTLS exchange of an LDAP server", () => {
  test("opens with the extended request for 1.3.6.1.4.1.1466.20037", () => {
    const { opening } = startTlsDialogue("ldap");
    expect(Buffer.from(opening ?? []).toString("hex")).toBe(
      `301d02010177188016${Buffer.from("1.3.6.1.4.1.1466.20037").toString("hex")}`
    );
  });

  test("upgrades on result code 0, in short lengths as OpenLDAP writes them", () => {
    const { read } = startTlsDialogue("ldap");
    expect(read(hex("300c02010178070a010004000400"))).toEqual({
      upgrade: true,
    });
  });

  test("upgrades on result code 0 in four-byte lengths, as Active Directory writes them, arriving in pieces", () => {
    const { read } = startTlsDialogue("ldap");
    expect(read(hex("308400000010020101"))).toEqual({ wait: true });
    expect(read(hex("7884000000070a010004000400"))).toEqual({ upgrade: true });
  });

  test("waits for the whole answer, wherever it is split, before the handshake starts", () => {
    // The 14-byte answer cut before its result code, right after it, and two bytes later: what is left would land in the handshake.
    for (const cut of [16, 18, 20, 24]) {
      const { read } = startTlsDialogue("ldap");
      const answer = "300c02010178070a010004000400";
      expect(read(hex(answer.slice(0, cut)))).toEqual({ wait: true });
      expect(read(hex(answer.slice(cut)))).toEqual({ upgrade: true });
    }
  });

  test("an answer that states a length past 16,384 bytes is refused, not waited for", () => {
    const { read } = startTlsDialogue("ldap");
    // A stated 16,384 bytes is waited for; one more is not.
    expect(read(hex("30824000020101"))).toEqual({ wait: true });
    const next = startTlsDialogue("ldap");
    expect(next.read(hex("30824001020101"))).toEqual({
      refused: "the server's answer is not an LDAP extended response",
    });
  });

  test("an answer that differs from an extended response in any one of its fixed bytes is refused", () => {
    const accepted = hex("300c02010178070a010004000400");
    // The sequence, the message id's three bytes, the response's tag, and the result code's tag and length.
    for (const at of [0, 2, 3, 4, 5, 7, 8]) {
      const { read } = startTlsDialogue("ldap");
      expect(read(accepted.with(at, 0xff))).toEqual({
        refused: "the server's answer is not an LDAP extended response",
      });
    }
  });

  test("waits on an answer cut inside its own length", () => {
    for (const start of ["30", "3084", "308400"]) {
      const { read } = startTlsDialogue("ldap");
      expect(read(hex(start))).toEqual({ wait: true });
    }
  });

  test("a length LDAP never writes, a stated length past the cap the moment it is read, and a message too short to hold a result are refused", () => {
    for (const answer of [
      // The indefinite form, and a length of five octets.
      "3080020101780a0100",
      "30850000000010",
      // 16,385 bytes stated, nothing after the length yet.
      "30824001",
      // A whole message that ends at the response's tag, and one whose response has an indefinite length.
      "300402010178",
      "30050201017880",
    ]) {
      const { read } = startTlsDialogue("ldap");
      expect(read(hex(answer))).toEqual({
        refused: "the server's answer is not an LDAP extended response",
      });
    }
  });

  test("a result code other than 0 is refused naming it", () => {
    const { read } = startTlsDialogue("ldap");
    expect(read(hex("300c02010178070a010204000400"))).toEqual({
      refused: "LDAP result code 2",
    });
  });

  test("an answer that is not an LDAP response is refused", () => {
    const { read } = startTlsDialogue("ldap");
    expect(read(bytes("220 mail.example.test ESMTP\r\n"))).toEqual({
      refused: "the server's answer is not an LDAP extended response",
    });
  });
});

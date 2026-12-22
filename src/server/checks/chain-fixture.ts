/**
 * Test support: the chain servers went on sending when AddTrust's root ended in 2020. A client that
 * trusts the modern root does not need the last certificate, which has expired; an older client does.
 */
import { openssl, type PemPair } from "./mtls-fixture.ts";

export interface OldChain {
  /** The modern root, which a client of today trusts. */
  readonly ca: string;
  /** What the server sends, and its key. */
  readonly sent: PemPair;
}

export async function oldChain(): Promise<OldChain> {
  const dir = (await Bun.$`mktemp -d`.text()).trim();
  const run = (...args: string[]) => openssl(dir, ...args);
  const key = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1"];
  await Bun.write(`${dir}/ca.ext`, "basicConstraints=critical,CA:TRUE\n");
  await Bun.write(
    `${dir}/leaf.ext`,
    "subjectAltName=IP:127.0.0.1,DNS:localhost\n"
  );
  for (const [name, subject] of [
    ["root", "/CN=Modern Root"],
    ["old", "/CN=Old Root"],
  ] as const) {
    run(
      ...["req", "-x509", ...key, "-nodes", "-days", "3650"],
      ...["-keyout", `${name}.key`, "-out", `${name}.pem`, "-subj", subject]
    );
  }
  const sign = (
    name: string,
    ca: string,
    extension: string,
    validity: readonly string[]
  ) =>
    run(
      ...["x509", "-req", "-in", `${name}.csr`, "-out", `${name}-signed.pem`],
      ...["-CA", `${ca}.pem`, "-CAkey", `${ca}.key`, "-CAcreateserial"],
      ...["-extfile", extension, ...validity]
    );
  const request = (name: string, subject: string) =>
    run(
      ...["req", ...key, "-nodes", "-subj", subject],
      ...["-keyout", `${name}.key`, "-out", `${name}.csr`]
    );
  try {
    request("intermediate", "/O=Raaqeb tests/CN=Intermediate");
    sign("intermediate", "root", "ca.ext", ["-days", "1000"]);
    await Bun.$`mv intermediate-signed.pem intermediate.pem`.cwd(dir);
    request("leaf", "/CN=localhost");
    sign("leaf", "intermediate", "leaf.ext", ["-days", "90"]);
    // The modern root's own key and name, signed by the old root.
    run(
      ...["req", "-new", "-key", "root.key", "-subj", "/CN=Modern Root"],
      ...["-out", "crossed.csr"]
    );
    sign("crossed", "old", "ca.ext", [
      ...["-not_before", "20000530000000Z", "-not_after", "20200530104838Z"],
    ]);
    const read = (name: string) => Bun.file(`${dir}/${name}`).text();
    const chain = await Promise.all(
      ["leaf-signed.pem", "intermediate.pem", "crossed-signed.pem"].map(read)
    );
    return {
      ca: await read("root.pem"),
      sent: { cert: chain.join(""), key: await read("leaf.key") },
    };
  } finally {
    await Bun.$`rm -rf ${dir}`.quiet();
  }
}

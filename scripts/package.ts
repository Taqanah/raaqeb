/**
 * The release artefacts. `binaries` compiles the Vite build into one binary per target in `dist/bin/`
 * with their checksums. `image` builds the distroless image from them for amd64 and arm64, and loads
 * the host's platform into Docker. Publishing (`push`) belongs to the release workflow.
 */
import { isVersion } from "@/server/release/version.ts";
import { website } from "@/shared/ui/website.ts";

/** One target: Bun's compile target, the binary's file name, and the image platform it serves. */
export interface Target {
  readonly bun: Bun.Build.CompileTarget;
  readonly file: string;
  /** The Docker platform whose image carries this binary; the musl, macOS and Windows builds are for the installers only. */
  readonly platform: "linux/amd64" | "linux/arm64" | undefined;
}

/**
 * macOS is Apple Silicon only: Intel Macs are no longer sold and no hardware tests them. No target is
 * a baseline one, since Bun 1.5.0's one x64 build picks its CPU paths at runtime. Bun signs the macOS
 * binary ad hoc, which Apple Silicon needs.
 */
export const targets: readonly Target[] = [
  { bun: "bun-linux-x64", file: "raaqeb-linux-x64", platform: "linux/amd64" },
  {
    bun: "bun-linux-arm64",
    file: "raaqeb-linux-arm64",
    platform: "linux/arm64",
  },
  {
    bun: "bun-linux-x64-musl",
    file: "raaqeb-linux-x64-musl",
    platform: undefined,
  },
  {
    bun: "bun-linux-arm64-musl",
    file: "raaqeb-linux-arm64-musl",
    platform: undefined,
  },
  { bun: "bun-darwin-arm64", file: "raaqeb-darwin-arm64", platform: undefined },
  {
    bun: "bun-windows-x64",
    file: "raaqeb-windows-x64.exe",
    platform: undefined,
  },
  {
    bun: "bun-windows-arm64",
    file: "raaqeb-windows-arm64.exe",
    platform: undefined,
  },
];

/** A file of the release and its bytes. */
export interface Artefact {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly name: string;
}

/** The `SHA256SUMS` text: one `<hex digest>  <name>` line per file, in name order, as `sha256sum -c` reads it. */
export function checksums(files: readonly Artefact[]): string {
  return files
    .toSorted((a, b) => a.name.localeCompare(b.name))
    .map(
      (file) =>
        `${new Bun.CryptoHasher("sha256").update(file.bytes).digest("hex")}  ${file.name}\n`
    )
    .join("");
}

/**
 * Every file of the release for its binaries: each raw, as `.zst` (level 19,
 * the default window, so unpacking takes about 14 MB beside a running
 * service) for an installer that finds zstd, as `.gz` (level 9) for one that
 * does not and for Windows, and the `SHA256SUMS` listing them all. The raw
 * files stay while an installer that asks for them may still be served.
 */
export async function releaseFiles(
  built: readonly Artefact[]
): Promise<Artefact[]> {
  const files = (
    await Promise.all(
      built.map(async (binary) => [
        binary,
        {
          // A copy: Bun types the result over ArrayBufferLike, and gzipSync takes only an ArrayBuffer's bytes.
          bytes: new Uint8Array(
            await Bun.zstdCompress(binary.bytes, { level: 19 })
          ),
          name: `${binary.name}.zst`,
        },
        {
          bytes: Bun.gzipSync(binary.bytes, { level: 9 }),
          name: `${binary.name}.gz`,
        },
      ])
    )
  ).flat();
  return [
    ...files,
    { bytes: new TextEncoder().encode(checksums(files)), name: "SHA256SUMS" },
  ];
}

/** The commit a tree is at, and whether it holds changes. */
export interface Checkout {
  readonly dirty: boolean;
  readonly revision: string;
}

/** Where a build came from: the version, the commit, whether the tree held changes, and when. */
export interface Provenance extends Checkout {
  readonly created: Date;
  readonly version: string;
}

/** The commit a build came from. A tree with changes gets `-dirty`: the commit plus changes nobody can name afterwards. */
export function sourceRevision(build: Checkout): string {
  return build.dirty ? `${build.revision}-dirty` : build.revision;
}

/** The image's OCI labels. */
export function imageLabels(build: Provenance): Record<string, string> {
  return {
    "org.opencontainers.image.created": build.created.toISOString(),
    "org.opencontainers.image.description":
      "Self-hosted monitoring and status pages, Arabic first",
    "org.opencontainers.image.documentation": `${website}/docs`,
    "org.opencontainers.image.licenses": "FSL-1.1-ALv2",
    "org.opencontainers.image.revision": sourceRevision(build),
    "org.opencontainers.image.source": "https://github.com/Taqanah/raaqeb",
    "org.opencontainers.image.title": "raaqeb",
    "org.opencontainers.image.url": website,
    "org.opencontainers.image.version": build.version,
  };
}

/** The image's name in the registry and for Docker, `ghcr.io/taqanah/raaqeb:<version>`; registry names are lowercase. */
export function imageTag(version: string): string {
  return `ghcr.io/taqanah/raaqeb:${version}`;
}

export const buildName = "raaqeb-build";

/**
 * The name a local build loads under. The commit keeps two checkouts on one machine from taking each
 * other's image, and it is never a release's name, which `bun run upgrade:check` compares against.
 */
export function buildTag(version: string, from: Checkout): string {
  const commit = from.revision.slice(0, 12);
  return `${buildName}:${version}-${sourceRevision({ ...from, revision: commit })}`;
}

/** The package's version, refused unless it is SemVer, with or without an alpha, beta or rc pre-release. */
export function releaseVersion(pkg: unknown): string {
  const version =
    typeof pkg === "object" && pkg !== null && "version" in pkg
      ? pkg.version
      : undefined;
  if (typeof version !== "string" || !isVersion(version)) {
    throw new Error("package.json's version must be a SemVer version");
  }
  return version;
}

const repo = `${import.meta.dir}/..`;
const binDir = `${repo}/dist/bin`;
const imageDir = `${repo}/dist/image`;

/**
 * The arguments of `bun build` that compile one target from the Vite build,
 * run from dist/ with dist/ as the root, so the binary's embedded tree is
 * dist's own layout: the entry at server/server.js, the handler beside it,
 * the client assets and the migrations where the entry looks. Splitting keeps
 * the chunks the two entries share as one copy, one module tree.
 */
export function compileArgs(target: Target, outfile: string): string[] {
  return [
    "build",
    "--compile",
    "--splitting",
    `--target=${target.bun}`,
    "--root=.",
    "--no-compile-autoload-bunfig",
    // A client command runs in project folders, where a `.env` could send its key elsewhere; the server's commands read the file themselves.
    "--no-compile-autoload-dotenv",
    // Runs only the code inside the binary: no eval, no new Function, no written file, no BUN_OPTIONS preload. Zod falls back from its compiled parsers.
    "--compile-exec-argv=--disallow-code-generation-from-strings=strict",
    // Bun's own default since 1.5, stated so that React's development build never comes back with a changed one.
    '--define=process.env.NODE_ENV="production"',
    // No --bytecode: with --splitting it needs --format esm, and the floor is measured without it.
    // Minified, the binary measured 4 to 7 MB less RSS in one run each.
    "--minify",
    "--asset=client",
    "--asset=migrations",
    `--outfile=${outfile}`,
    "server/server.js",
    "server/handler.js",
  ];
}

/** The binary the e2e suite runs when `RAAQEB_E2E_BINARY` is set: the host's target, compiled with the release's own arguments from the build in dist/. */
async function e2eBinary(): Promise<void> {
  const target = targets.find(
    (each) => each.bun === `bun-${process.platform}-${process.arch}`
  );
  if (!target) {
    throw new Error(
      `no release target for ${process.platform}-${process.arch}`
    );
  }
  await Bun.$`${process.execPath} ${compileArgs(target, `${binDir}/raaqeb-e2e`)}`
    .cwd(`${repo}/dist`)
    .quiet();
  process.stdout.write("compiled dist/bin/raaqeb-e2e\n");
}

/** Compiles every target from the Vite build in dist/, then writes each compressed and the checksums of all. */
async function binaries(): Promise<void> {
  releaseVersion(await Bun.file(`${repo}/package.json`).json());
  await Bun.$`rm -rf ${binDir}`;
  for (const target of targets) {
    // biome-ignore lint/performance/noAwaitInLoops: one compile at a time; each holds a Bun runtime in memory
    await Bun.$`${process.execPath} ${compileArgs(target, `${binDir}/${target.file}`)}`
      .cwd(`${repo}/dist`)
      .quiet();
    process.stdout.write(`compiled dist/bin/${target.file}\n`);
  }
  const files = await releaseFiles(
    await Promise.all(
      targets.map(async (target) => ({
        bytes: await Bun.file(`${binDir}/${target.file}`).bytes(),
        name: target.file,
      }))
    )
  );
  for (const file of files) {
    // biome-ignore lint/performance/noAwaitInLoops: one file at a time; a binary is written again with its own bytes
    await Bun.write(`${binDir}/${file.name}`, file.bytes);
    process.stdout.write(`wrote dist/bin/${file.name}\n`);
  }
}

/** This checkout, as git has it now. */
export async function thisCheckout(): Promise<Checkout> {
  return {
    dirty: (await Bun.$`git status --porcelain`.cwd(repo).text()).trim() !== "",
    revision: (await Bun.$`git rev-parse HEAD`.cwd(repo).text()).trim(),
  };
}

/** The image's labels as `--label key=value` arguments, for the package's version. */
function labelArgs(version: string, from: Checkout): string[] {
  const provenance = imageLabels({ ...from, created: new Date(), version });
  return Object.entries(provenance).flatMap(([key, value]) => [
    "--label",
    `${key}=${value}`,
  ]);
}

const imagePlatforms = targets
  .flatMap((target) => (target.platform ? [target.platform] : []))
  .join(",");

/**
 * Builds the image for both platforms into an OCI archive, then loads the host's platform into
 * Docker under this checkout's own name. Publishing is the release workflow's (`push`).
 */
async function image(): Promise<void> {
  const version = releaseVersion(await Bun.file(`${repo}/package.json`).json());
  const from = await thisCheckout();
  const labels = labelArgs(version, from);
  const tag = buildTag(version, from);
  await Bun.$`mkdir -p ${imageDir}`;
  await Bun.$`docker buildx build --platform=${imagePlatforms} ${labels} --tag=${tag} --output=type=oci,dest=${imageDir}/raaqeb-${version}.oci.tar .`.cwd(
    repo
  );
  process.stdout.write(`wrote dist/image/raaqeb-${version}.oci.tar\n`);
  const host = process.arch === "arm64" ? "linux/arm64" : "linux/amd64";
  await Bun.$`docker buildx build --platform=${host} ${labels} --tag=${tag} --load .`.cwd(
    repo
  );
  process.stdout.write(`loaded ${tag} for ${host}\n`);
}

/**
 * Builds the image from the binaries in dist/bin for both platforms and pushes
 * it to the registry with an SBOM, the way the release workflow does after
 * its checks pass. BuildKit's own provenance is off: GitHub's attestation of
 * the pushed digest is the provenance. Needs a registry login and a builder
 * that can push a multi-platform image.
 */
async function push(): Promise<void> {
  const version = releaseVersion(await Bun.file(`${repo}/package.json`).json());
  const labels = labelArgs(version, await thisCheckout());
  const tag = imageTag(version);
  await Bun.$`docker buildx build --platform=${imagePlatforms} ${labels} --tag=${tag} --sbom=true --provenance=false --push .`.cwd(
    repo
  );
  process.stdout.write(`pushed ${tag}\n`);
}

if (import.meta.main) {
  const [command] = Bun.argv.slice(2);
  if (command === "binaries") {
    await binaries();
  } else if (command === "e2e-binary") {
    await e2eBinary();
  } else if (command === "image") {
    await image();
  } else if (command === "push") {
    await push();
  } else {
    process.stderr.write(
      "usage: bun scripts/package.ts binaries|e2e-binary|image|push\n"
    );
    process.exit(2);
  }
}

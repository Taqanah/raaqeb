/**
 * Release versions, SemVer with an optional pre-release: `1.2.3`, `1.2.3-alpha.1`,
 * `1.2.3-beta.2`, `1.2.3-rc.1`, and the running build's own. The release check, the package
 * script and every command read them here.
 */

// The package's version, which vite.config.ts defines into the build; a run from the source tree has none.
declare const __RAAQEB_VERSION__: string | undefined;

/**
 * The running build's version: `version` in package.json, stamped by the
 * build. A run from the source tree, as in tests, has no
 * build and reads 0.0.0, so every published release counts as newer there.
 */
export const currentVersion: string =
  typeof __RAAQEB_VERSION__ === "string" ? __RAAQEB_VERSION__ : "0.0.0";

/** How Raaqeb names itself to a server it calls: the product token and the running version, as the release check already does. */
export const userAgent = `raaqeb/${currentVersion}`;

const number = "(?:0|[1-9]\\d*)";
const identifier = "(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)";
// SemVer 2.0.0 without build metadata; a missing minor or patch is read as zero.
const pattern = new RegExp(
  `^(${number})(?:\\.(${number}))?(?:\\.(${number}))?(?:-(${identifier}(?:\\.${identifier})*))?$`
);

/** Whether `text` is a full release version, three numbers and an optional pre-release. */
export function isVersion(text: string): boolean {
  return pattern.exec(text)?.[3] !== undefined;
}

/** The version with its missing parts filled in, or nothing when `text` is not one. */
function complete(
  text: string
): { preRelease: boolean; text: string } | undefined {
  const m = pattern.exec(text);
  if (!m) {
    return;
  }
  const [, major, minor = "0", patch = "0", pre] = m;
  return {
    preRelease: pre !== undefined,
    text: `${major}.${minor}.${patch}${pre === undefined ? "" : `-${pre}`}`,
  };
}

/**
 * Whether `published` should be offered to a build running `running`: it is
 * newer by SemVer order, and it is not a pre-release offered to a stable build.
 * A missing minor or patch reads as zero; text that is not a version is never newer.
 */
export function newerVersion(published: string, running: string): boolean {
  const latest = complete(published);
  const current = complete(running);
  if (!(latest && current) || (latest.preRelease && !current.preRelease)) {
    return false;
  }
  return Bun.semver.order(latest.text, current.text) === 1;
}

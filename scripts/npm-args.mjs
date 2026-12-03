// Command-line parsing for scripts/package-npm.mjs, kept apart from its staging work so
// tests can import it.

export const USAGE =
  'Usage: node scripts/package-npm.mjs --version <semver> --assets <dir> --out <out dir>, where <dir> holds ' +
  'the toodo-v<version>-<platform>.tar.gz.sha256 (.zip.sha256 on Windows) files of the release (scripts/package-release.sh)';
export const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;

// Reads `--flag value` pairs; throws an Error with the message to print.
export function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!['--version', '--assets', '--out'].includes(flag)) {
      throw new Error(`unknown argument "${flag}". ${USAGE}`);
    }
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} needs a value. ${USAGE}`);
    args[flag.slice(2)] = value;
  }
  for (const required of ['version', 'assets', 'out']) {
    if (!args[required]) throw new Error(`missing --${required}. ${USAGE}`);
  }
  return args;
}

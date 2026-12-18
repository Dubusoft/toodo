#!/usr/bin/env node
// Builds the live-update bundle of the mobile app from the built web app (dist-web), signs it
// with the update private key, and writes the files app/updates (the Worker that answers the
// app's update check) serves: <out>/<channel>/bundle-<sha12>.zip and <out>/<channel>/manifest.json.
// The zip and the encryption come from the Capgo CLI, run offline (no Capgo account or cloud):
// `bundle zip` checks that the build calls notifyAppReady and prints the checksum, and
// `bundle encrypt` signs the zip with the private key, choosing the checksum format of the
// @capgo/capacitor-updater installed in mobile/ (so mobile/node_modules must exist).
// The private key comes from MOBILE_UPDATE_PRIVATE_KEY and is never printed. Run it from the
// repository root.
// Usage: node scripts/mobile-bundle.mjs [--channel production] [--out app/updates/dist/mobile-updates]
//        [--cli <path to the Capgo CLI's index.js>, run with node instead of npx]
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const USAGE =
  'Usage: node scripts/mobile-bundle.mjs [--channel <name>] [--out <dir>] [--cli <Capgo CLI index.js>]';
const APP_ID = 'com.dubusoft.toodo';
const CAPGO_CLI = '@capgo/cli@8.129.6';
const CHANNEL_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

class BundleError extends Error {}

function fail(message) {
  throw new BundleError(message);
}

function parseArgs(argv) {
  const args = { channel: 'production', out: 'app/updates/dist/mobile-updates', cli: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = argv[i + 1];
    if (arg === '--channel' && value !== undefined) args.channel = argv[++i];
    else if (arg === '--out' && value !== undefined) args.out = argv[++i];
    else if (arg === '--cli' && value !== undefined) args.cli = argv[++i];
    else fail(`unexpected argument "${arg}". ${USAGE}`);
  }
  if (!CHANNEL_PATTERN.test(args.channel)) fail(`channel "${args.channel}" must match ${CHANNEL_PATTERN}`);
  return args;
}

function readVersion(file) {
  const version = JSON.parse(readFileSync(file, 'utf8')).version;
  if (typeof version !== 'string' || version === '') fail(`${file} has no version`);
  return version;
}

function commitSha() {
  const fromEnv = process.env.GITHUB_SHA;
  if (fromEnv) return fromEnv;
  const result = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
  if (result.status !== 0) fail(`GITHUB_SHA is unset and git rev-parse HEAD failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

// Runs one Capgo CLI command in mobile/, where it finds the app's capacitor.config.json, and
// returns its JSON output. The arguments may hold the private key, so a failure reports the
// command's output and never the arguments.
function capgo(cli, name, cliArgs) {
  const [command, args] = cli ? ['node', [path.resolve(cli), ...cliArgs]] : ['npx', ['--yes', CAPGO_CLI, ...cliArgs]];
  const result = spawnSync(command, args, {
    cwd: 'mobile',
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0) {
    fail(`capgo ${name} failed (${result.status ?? result.signal}):\n${result.stdout}${result.stderr}`);
  }
  const start = result.stdout.indexOf('{');
  try {
    return JSON.parse(result.stdout.slice(start));
  } catch {
    return fail(`capgo ${name} printed no JSON:\n${result.stdout}${result.stderr}`);
  }
}

function requireString(result, key, name) {
  const value = result[key];
  if (typeof value !== 'string' || value === '') fail(`capgo ${name} output has no "${key}"`);
  return value;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const key = process.env.MOBILE_UPDATE_PRIVATE_KEY;
  if (!key) fail('MOBILE_UPDATE_PRIVATE_KEY is not set');

  const sha = commitSha();
  const short = sha.slice(0, 12);
  const version = `${readVersion('package.json')}+${short}`;
  const nativeVersion = readVersion('mobile/package.json');
  const file = `bundle-${short}.zip`;

  const scratch = mkdtempSync(path.join(tmpdir(), 'mobile-bundle-'));
  try {
    const zipPath = path.join(scratch, file);
    const zipped = capgo(args.cli, 'bundle zip', [
      'bundle', 'zip', APP_ID, '--path', path.resolve('dist-web'), '--bundle', version, '--name', zipPath, '--json',
    ]);
    const checksum = requireString(zipped, 'checksum', 'bundle zip');
    const encrypted = capgo(args.cli, 'bundle encrypt', [
      'bundle', 'encrypt', zipPath, checksum, '--key-data', key, '--json', '--package-json', path.resolve('mobile/package.json'),
    ]);
    const manifest = {
      version,
      nativeVersion,
      file,
      checksum: requireString(encrypted, 'checksum', 'bundle encrypt'),
      sessionKey: requireString(encrypted, 'ivSessionKey', 'bundle encrypt'),
    };

    const dir = path.join(args.out, args.channel);
    mkdirSync(dir, { recursive: true });
    copyFileSync(path.resolve('mobile', requireString(encrypted, 'filename', 'bundle encrypt')), path.join(dir, file));
    writeFileSync(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

    // The checksum and session key are public (the app downloads them with the bundle), but they
    // stay out of the log; the file names and versions identify the publish.
    console.log(`mobile-bundle: wrote ${path.join(dir, file)} and manifest.json`);
    console.log(JSON.stringify({ ...manifest, checksum: '<redacted>', sessionKey: '<redacted>' }, null, 2));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  if (!(error instanceof BundleError)) throw error;
  console.error(`mobile-bundle: ${error.message}`);
  process.exit(1);
}

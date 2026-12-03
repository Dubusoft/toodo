#!/usr/bin/env node
// Stages the npm package @dubusoft/toodo: the launcher of npm/toodo/, which fetches the
// release asset of its platform on first use, and checksums.json with the SHA-256 of every
// asset the release carries, read from their .sha256 files.
// Usage: node scripts/package-npm.mjs --version <semver> --assets <dir> --out <out dir>
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, SEMVER } from './npm-args.mjs';

const PLATFORMS = ['linux-x86_64', 'linux-aarch64', 'linux-x86_64-musl', 'linux-aarch64-musl', 'darwin-x86_64', 'darwin-aarch64', 'windows-x86_64'];
const HOMEPAGE = 'https://github.com/Dubusoft/toodo';
const here = path.dirname(fileURLToPath(import.meta.url));
const templateDir = path.resolve(here, '..', 'npm', 'toodo');

function fail(message) {
  console.error(`package-npm: ${message}`);
  process.exit(1);
}

let args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (error) {
  fail(error.message);
}
if (!SEMVER.test(args.version)) {
  fail(`--version "${args.version}" is not a semver version; pass one like 1.3.2 or 1.3.2-dev.7.`);
}

const sha256 = {};
for (const platform of PLATFORMS) {
  // The name assetName() in npm/toodo/lib/platform.js downloads; that file is CommonJS only
  // once staged, so it cannot be imported from here.
  const asset = `toodo-v${args.version}-${platform}.${platform.startsWith('windows-') ? 'zip' : 'tar.gz'}`;
  const file = path.join(path.resolve(args.assets), `${asset}.sha256`);
  if (!existsSync(file)) fail(`${file} not found; package every platform with scripts/package-release.sh first.`);
  const [digest, name] = readFileSync(file, 'utf8').trim().split(/\s+\*?/);
  if (!/^[0-9a-f]{64}$/.test(digest) || name !== asset) fail(`${file} is not a sha256sum line for ${asset}.`);
  sha256[platform] = digest;
}

const out = path.join(path.resolve(args.out), 'toodo');
rmSync(out, { recursive: true, force: true });
mkdirSync(path.join(out, 'bin'), { recursive: true });
cpSync(path.join(templateDir, 'bin', 'toodo.js'), path.join(out, 'bin', 'toodo.js'));
chmodSync(path.join(out, 'bin', 'toodo.js'), 0o755);
cpSync(path.join(templateDir, 'lib'), path.join(out, 'lib'), { recursive: true });
cpSync(path.join(templateDir, 'install.js'), path.join(out, 'install.js'));
cpSync(path.join(templateDir, 'README.md'), path.join(out, 'README.md'));
writeFileSync(path.join(out, 'checksums.json'), `${JSON.stringify({ version: args.version, sha256 }, null, 2)}\n`);
writeFileSync(
  path.join(out, 'package.json'),
  `${JSON.stringify(
    {
      name: '@dubusoft/toodo',
      version: args.version,
      description: 'Toodo: a task tracker for planned work, used by people and coding agents',
      license: 'AGPL-3.0-only',
      homepage: HOMEPAGE,
      repository: { type: 'git', url: 'git+https://github.com/Dubusoft/toodo.git' },
      bin: { toodo: 'bin/toodo.js' },
      // Fetches the binary at install time (npm/toodo/install.js).
      scripts: { postinstall: 'node install.js' },
      files: ['bin', 'lib', 'install.js', 'checksums.json'],
      engines: { node: '>=18' },
      os: ['darwin', 'linux', 'win32'],
      cpu: ['x64', 'arm64'],
    },
    null,
    2,
  )}\n`,
);
process.stdout.write(`${out}\n`);

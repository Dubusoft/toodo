'use strict';

// Fetches the toodo binary of this package's version from its GitHub release on first use:
// the asset toodo-v<version>-<platform>.tar.gz is checked against the SHA-256 this package
// was published with (checksums.json) and unpacked into vendor/ (bin/toodo and web/), the
// same files scripts/install.sh installs. Shared by the launcher (bin/toodo.js) and the
// install step (install.js).

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const SUPPORTED = 'macOS x86_64 and arm64, and Linux x86_64 and aarch64 (glibc or musl)';
const REINSTALL = 'npm install -g @dubusoft/toodo';
const ROOT = path.join(__dirname, '..');
const VENDOR = path.join(ROOT, 'vendor');
const BINARY = path.join(VENDOR, 'bin', 'toodo');

// Whether this Linux runs on musl (Alpine and others) rather than glibc.
function isMusl() {
  try {
    if (process.report) {
      process.report.excludeNetwork = true;
      const header = process.report.getReport().header;
      if (header) return !header.glibcVersionRuntime;
    }
  } catch {
    // Fall through to the next check.
  }
  try {
    return fs.readFileSync('/usr/bin/ldd', 'utf8').includes('musl');
  } catch {
    return false;
  }
}

// The platform of the release asset for this machine, or null when there is none.
function platformSuffix() {
  const arch = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
  if (!arch) return null;
  if (process.platform === 'darwin') return `darwin-${arch}`;
  if (process.platform === 'linux') return `linux-${arch}${isMusl() ? '-musl' : ''}`;
  return null;
}

function checksums() {
  return JSON.parse(fs.readFileSync(path.join(ROOT, 'checksums.json'), 'utf8'));
}

// Downloads, checks, and unpacks the binary unless vendor/ has it; resolves to its path.
async function ensureBinary() {
  if (fs.existsSync(BINARY)) return BINARY;
  const platform = platformSuffix();
  if (!platform) {
    throw new Error(`${process.platform}/${process.arch} is not supported; only ${SUPPORTED} are.`);
  }
  const { version, sha256 } = checksums();
  const expected = sha256[platform];
  if (!expected) throw new Error(`@dubusoft/toodo@${version} was published without a ${platform} build.`);
  const asset = `toodo-v${version}-${platform}.tar.gz`;
  const base = process.env.TOODO_RELEASE_URL || 'https://github.com/Dubusoft/toodo/releases';
  const url = `${base}/download/v${version}/${asset}`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`downloading ${url} returned HTTP ${response.status}; check the connection and run: ${REINSTALL}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const actual = crypto.createHash('sha256').update(bytes).digest('hex');
  if (actual !== expected) throw new Error(`${asset} has SHA-256 ${actual}, not the published ${expected}; refusing to run it.`);

  const staged = `${VENDOR}.${process.pid}`;
  fs.rmSync(staged, { recursive: true, force: true });
  fs.mkdirSync(staged, { recursive: true });
  const tarball = path.join(staged, asset);
  fs.writeFileSync(tarball, bytes);
  const tar = spawnSync('tar', ['-xzf', tarball, '-C', staged], { encoding: 'utf8' });
  if (tar.error || tar.status !== 0) {
    fs.rmSync(staged, { recursive: true, force: true });
    throw new Error(`unpacking ${asset} failed: ${tar.error ? tar.error.message : tar.stderr}`);
  }
  fs.rmSync(tarball);
  try {
    fs.renameSync(staged, VENDOR);
  } catch (error) {
    // Another process unpacked it first.
    fs.rmSync(staged, { recursive: true, force: true });
    if (!fs.existsSync(BINARY)) throw error;
  }
  return BINARY;
}

module.exports = { ensureBinary, platformSuffix, REINSTALL };

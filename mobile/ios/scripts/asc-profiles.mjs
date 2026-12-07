#!/usr/bin/env node
// Ensures the App Store provisioning profiles testflight.sh signs with, through the App Store
// Connect API, so the archive can use manual signing and CI never creates certificates. Idempotent:
//   - enables PUSH_NOTIFICATIONS and ASSOCIATED_DOMAINS on com.dubusoft.toodo when missing
//     (App.entitlements needs aps-environment and applinks);
//   - registers com.dubusoft.toodo.NotificationService (platform IOS) when missing;
//   - finds the distribution certificate by serial number;
//   - per bundle id, reuses the ACTIVE IOS_APP_STORE profile named "Toodo App Store <bundleId>"
//     that holds that certificate, or deletes any profile of that name and creates a new one.
// Each profile is written to <outdir>/<uuid>.mobileprovision, and a JSON map
// {bundleId: profileName} is printed on stdout. Progress goes to stderr.
//
// Usage: node asc-profiles.mjs --serial <hex> --out <dir>
//   (or ASC_CERT_SERIAL and ASC_PROFILES_DIR)
// Environment: ASC_KEY_ID, ASC_ISSUER_ID, ASC_API_KEY_P8 (PEM text of the .p8 key).
// Node >= 20, no dependencies. The key and the token are never printed.
import { createPrivateKey, sign } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

const API = "https://api.appstoreconnect.apple.com";
const APP_ID = "com.dubusoft.toodo";
const EXTENSION_ID = "com.dubusoft.toodo.NotificationService";
const EXTENSION_NAME = "Toodo Notification Service";
const APP_CAPABILITIES = ["PUSH_NOTIFICATIONS", "ASSOCIATED_DOMAINS"];

class AscError extends Error {}

const fail = (message) => {
  process.stderr.write(`asc-profiles: ${message}\n`);
  process.exit(1);
};
const log = (message) => process.stderr.write(`asc-profiles: ${message}\n`);
const profileName = (bundleId) => `Toodo App Store ${bundleId}`;
const normalizeSerial = (serial) => serial.trim().toUpperCase().replace(/^0+/, "");

function readInputs() {
  const { values } = parseArgs({
    options: { serial: { type: "string" }, out: { type: "string" } },
  });
  const inputs = {
    keyId: process.env.ASC_KEY_ID,
    issuerId: process.env.ASC_ISSUER_ID,
    keyPem: process.env.ASC_API_KEY_P8,
    serial: values.serial ?? process.env.ASC_CERT_SERIAL,
    outDir: values.out ?? process.env.ASC_PROFILES_DIR,
  };
  const names = {
    keyId: "ASC_KEY_ID",
    issuerId: "ASC_ISSUER_ID",
    keyPem: "ASC_API_KEY_P8",
    serial: "--serial (or ASC_CERT_SERIAL)",
    outDir: "--out (or ASC_PROFILES_DIR)",
  };
  for (const [key, value] of Object.entries(inputs)) {
    if (!value) fail(`${names[key]} is not set`);
  }
  if (!/^[0-9A-Fa-f]+$/.test(inputs.serial.trim())) fail("the certificate serial must be hex");
  return inputs;
}

function makeToken({ keyId, issuerId, keyPem }) {
  let key;
  try {
    key = createPrivateKey(keyPem);
  } catch {
    fail("ASC_API_KEY_P8 is not a valid PEM private key");
  }
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  const header = encode({ alg: "ES256", kid: keyId, typ: "JWT" });
  // Apple rejects tokens that live longer than 20 minutes.
  const payload = encode({ iss: issuerId, iat: now, exp: now + 15 * 60, aud: "appstoreconnect-v1" });
  const signature = sign("sha256", Buffer.from(`${header}.${payload}`), {
    key,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  return `${header}.${payload}.${signature}`;
}

function createClient(token) {
  async function request(method, path, body) {
    const url = path.startsWith("https://") ? path : `${API}${path}`;
    const response = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    if (!response.ok) {
      const route = new URL(url).pathname;
      let reason = response.statusText;
      try {
        const errors = JSON.parse(text).errors ?? [];
        if (errors.length > 0) {
          reason = errors
            .map((error) => [error.code, error.title, error.detail].filter(Boolean).join(": "))
            .join("; ");
        }
      } catch {
        // Not a JSON error document; the status text stands.
      }
      throw new AscError(`App Store Connect ${method} ${route} failed: ${response.status} ${reason}`);
    }
    return text ? JSON.parse(text) : null;
  }

  // Follows links.next and returns every resource plus every included resource.
  async function list(path) {
    const data = [];
    const included = [];
    let next = path;
    while (next) {
      const page = await request("GET", next);
      data.push(...page.data);
      included.push(...(page.included ?? []));
      next = page.links?.next;
    }
    return { data, included };
  }

  return { request, list };
}

async function findBundleId(api, identifier) {
  const { data } = await api.list(
    `/v1/bundleIds?filter[identifier]=${encodeURIComponent(identifier)}&limit=200`,
  );
  // The identifier filter also matches longer ids; keep the exact one.
  return data.find((bundle) => bundle.attributes.identifier === identifier);
}

async function ensureCapabilities(api, bundle, capabilities) {
  const { data } = await api.list(`/v1/bundleIds/${bundle.id}/bundleIdCapabilities`);
  const present = new Set(data.map((capability) => capability.attributes.capabilityType));
  let changed = false;
  for (const capabilityType of capabilities) {
    if (present.has(capabilityType)) continue;
    log(`enabling ${capabilityType} on ${bundle.attributes.identifier}`);
    await api.request("POST", "/v1/bundleIdCapabilities", {
      data: {
        type: "bundleIdCapabilities",
        attributes: { capabilityType },
        relationships: { bundleId: { data: { type: "bundleIds", id: bundle.id } } },
      },
    });
    changed = true;
  }
  return changed;
}

async function ensureExtensionBundleId(api) {
  const existing = await findBundleId(api, EXTENSION_ID);
  if (existing) return existing;
  log(`registering ${EXTENSION_ID}`);
  const created = await api.request("POST", "/v1/bundleIds", {
    data: {
      type: "bundleIds",
      attributes: { identifier: EXTENSION_ID, name: EXTENSION_NAME, platform: "IOS" },
    },
  });
  return created.data;
}

async function findCertificate(api, serial) {
  const wanted = normalizeSerial(serial);
  const { data } = await api.list("/v1/certificates?limit=200");
  const certificate = data.find(
    (candidate) => normalizeSerial(candidate.attributes.serialNumber ?? "") === wanted,
  );
  if (!certificate) {
    throw new AscError(`no certificate with serial ${serial} in the team (was it revoked?)`);
  }
  return certificate;
}

// Returns {name, uuid, content} of a usable profile, creating one when none is reusable.
// `forceNew` skips reuse after a capability change, which invalidates existing profiles.
async function ensureProfile(api, bundle, certificate, forceNew) {
  const identifier = bundle.attributes.identifier;
  const name = profileName(identifier);
  const { data } = await api.list(
    `/v1/profiles?filter[name]=${encodeURIComponent(name)}&include=bundleId,certificates&limit[certificates]=50&limit=200`,
  );
  const sameName = data.filter((profile) => profile.attributes.name === name);
  const reusable = forceNew
    ? undefined
    : sameName.find(
        (profile) =>
          profile.attributes.profileState === "ACTIVE" &&
          profile.attributes.profileType === "IOS_APP_STORE" &&
          profile.relationships?.bundleId?.data?.id === bundle.id &&
          (profile.relationships?.certificates?.data ?? []).some((cert) => cert.id === certificate.id),
      );
  if (reusable) {
    log(`reusing profile "${name}"`);
    return { name, uuid: reusable.attributes.uuid, content: reusable.attributes.profileContent };
  }
  for (const stale of sameName) {
    log(`deleting stale profile "${name}" (${stale.attributes.profileState})`);
    await api.request("DELETE", `/v1/profiles/${stale.id}`);
  }
  log(`creating profile "${name}"`);
  const created = await api.request("POST", "/v1/profiles", {
    data: {
      type: "profiles",
      attributes: { name, profileType: "IOS_APP_STORE" },
      relationships: {
        bundleId: { data: { type: "bundleIds", id: bundle.id } },
        certificates: { data: [{ type: "certificates", id: certificate.id }] },
      },
    },
  });
  return { name, uuid: created.data.attributes.uuid, content: created.data.attributes.profileContent };
}

async function main() {
  const inputs = readInputs();
  const api = createClient(makeToken(inputs));

  const app = await findBundleId(api, APP_ID);
  if (!app) throw new AscError(`bundle id ${APP_ID} is not registered in the team`);
  const appChanged = await ensureCapabilities(api, app, APP_CAPABILITIES);
  const extension = await ensureExtensionBundleId(api);
  const certificate = await findCertificate(api, inputs.serial);

  mkdirSync(inputs.outDir, { recursive: true });
  const names = {};
  for (const [bundle, forceNew] of [
    [app, appChanged],
    [extension, false],
  ]) {
    const profile = await ensureProfile(api, bundle, certificate, forceNew);
    if (!profile.uuid || !profile.content) {
      throw new AscError(`profile "${profile.name}" came back without its content`);
    }
    writeFileSync(
      join(inputs.outDir, `${profile.uuid}.mobileprovision`),
      Buffer.from(profile.content, "base64"),
    );
    names[bundle.attributes.identifier] = profile.name;
  }
  process.stdout.write(`${JSON.stringify(names)}\n`);
}

main().catch((error) => {
  if (error instanceof AscError) fail(error.message);
  // Network or unexpected failures: the message only, never the request headers.
  fail(`unexpected failure: ${error?.message ?? error}`);
});

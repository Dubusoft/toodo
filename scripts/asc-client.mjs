// The App Store Connect API client of mobile/ios/scripts/asc-profiles.mjs and scripts/app-store-submit.mjs.
// Node >= 20, no dependencies. The key and the token are never printed.
import { createPrivateKey, sign } from "node:crypto";

const API = "https://api.appstoreconnect.apple.com";
// Apple rejects tokens that live longer than 20 minutes; a client in use for longer signs a new one.
const TOKEN_SECONDS = 15 * 60;
const RENEW_SECONDS = 10 * 60;

export class AscError extends Error {}

export function ascCredentials(env) {
  for (const name of ["ASC_KEY_ID", "ASC_ISSUER_ID", "ASC_API_KEY_P8"]) {
    if (!env[name]) throw new AscError(`${name} is not set`);
  }
  let key;
  try {
    key = createPrivateKey(env.ASC_API_KEY_P8);
  } catch {
    throw new AscError("ASC_API_KEY_P8 is not a valid PEM private key");
  }
  return { keyId: env.ASC_KEY_ID, issuerId: env.ASC_ISSUER_ID, key };
}

function makeToken({ keyId, issuerId, key }, now) {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const header = encode({ alg: "ES256", kid: keyId, typ: "JWT" });
  const payload = encode({ iss: issuerId, iat: now, exp: now + TOKEN_SECONDS, aud: "appstoreconnect-v1" });
  const signature = sign("sha256", Buffer.from(`${header}.${payload}`), {
    key,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  return `${header}.${payload}.${signature}`;
}

// The reasons of an error document, with the errors Apple attaches per resource: a refused submission names what is
// missing only there.
function errorReasons(errors) {
  return errors.flatMap((error) => [
    [error.code, error.title, error.detail].filter(Boolean).join(": "),
    ...Object.values(error.meta?.associatedErrors ?? {}).flatMap(errorReasons),
  ]);
}

export function createClient(credentials) {
  let token;
  let signedAt = 0;

  async function request(method, path, body) {
    const now = Math.floor(Date.now() / 1000);
    if (now - signedAt > RENEW_SECONDS) {
      token = makeToken(credentials, now);
      signedAt = now;
    }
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
        if (errors.length > 0) reason = errorReasons(errors).join("; ");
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

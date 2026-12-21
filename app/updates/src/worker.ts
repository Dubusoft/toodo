/**
 * The live-update endpoint of the mobile app, a Cloudflare Worker routed at `app.toodo.dev/mobile-updates/*`.
 *
 * The app's `@capgo/capacitor-updater` plugin POSTs its state to `/mobile-updates/check`. The Mobile bundle workflow
 * writes each channel's newest bundle under `dist/mobile-updates/<channel>/` (served by the `ASSETS` binding)
 * together with a `manifest.json`; this Worker only compares the plugin's state with that manifest and answers with
 * the plugin's update shape. Requests for the bundle files themselves never reach the code: the assets binding
 * serves them.
 */

/** The only app the endpoint serves. */
const APP_ID = "com.dubusoft.toodo";

/** The channel of an app whose config names none. */
const DEFAULT_CHANNEL = "production";

const CHANNEL_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

export interface Env {
  ASSETS: { fetch(request: Request | string): Promise<Response> };
}

/** A channel's `manifest.json`, written by `scripts/mobile-bundle.mjs`. */
interface Manifest {
  version: string;
  nativeVersion: string;
  file: string;
  checksum: string;
  sessionKey: string;
}

/** The fields of the plugin's request this endpoint reads. */
interface CheckRequest {
  app_id?: unknown;
  version_build?: unknown;
  version_name?: unknown;
  defaultChannel?: unknown;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

/**
 * The plugin's "already up to date" answer. It must be a 200 whose `kind` is `up_to_date`: the plugin treats any other
 * kind as a failed check (and an unknown one as `failed`), which backs off and reports an error.
 */
function noUpdate(message: string): Response {
  return json({ error: "no_new_version_available", kind: "up_to_date", message });
}

function isManifest(value: unknown): value is Manifest {
  if (typeof value !== "object" || value === null) return false;
  const manifest = value as Record<string, unknown>;
  return ["version", "nativeVersion", "file", "checksum", "sessionKey"].every(
    (key) => typeof manifest[key] === "string" && manifest[key] !== "",
  );
}

async function readManifest(env: Env, origin: string, channel: string): Promise<Manifest | null> {
  const response = await env.ASSETS.fetch(`${origin}/mobile-updates/${channel}/manifest.json`);
  if (!response.ok) return null;
  try {
    const manifest: unknown = await response.json();
    return isManifest(manifest) ? manifest : null;
  } catch {
    return null;
  }
}

async function check(request: Request, env: Env): Promise<Response> {
  let body: CheckRequest;
  try {
    const parsed: unknown = await request.json();
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return json({ error: "bad_request", message: "The body must be a JSON object." }, 400);
    }
    body = parsed as CheckRequest;
  } catch {
    return json({ error: "bad_request", message: "The body is not valid JSON." }, 400);
  }

  const channel = typeof body.defaultChannel === "string" && body.defaultChannel ? body.defaultChannel : DEFAULT_CHANNEL;
  if (!CHANNEL_PATTERN.test(channel)) return noUpdate("Unknown channel.");
  if (body.app_id !== APP_ID) return noUpdate("Unknown app.");

  const origin = new URL(request.url).origin;
  const manifest = await readManifest(env, origin, channel);
  if (manifest === null) return noUpdate("No bundle is published on this channel.");
  if (body.version_build !== manifest.nativeVersion || body.version_name === manifest.version) {
    return noUpdate("No new version available.");
  }

  return json({
    version: manifest.version,
    url: `${origin}/mobile-updates/${channel}/${manifest.file}`,
    checksum: manifest.checksum,
    session_key: manifest.sessionKey,
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname !== "/mobile-updates/check") return env.ASSETS.fetch(request);
    if (request.method !== "POST") {
      return new Response(JSON.stringify({ error: "method_not_allowed", message: "Use POST." }), {
        status: 405,
        headers: { "content-type": "application/json", "cache-control": "no-store", allow: "POST" },
      });
    }
    return check(request, env);
  },
};

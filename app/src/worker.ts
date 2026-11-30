// app.toodo.dev and every `https://<handle>.toodo.dev`: the web app built for the relay, as static files. On a handle's
// hostname each page also names the host it opens, the relay host id of the handle's primary machine, which
// toodo.dev's Worker looks up; the app then reaches that host through relay.toodo.dev. No request of a host passes
// through here.
import { HOST_ID_PATTERN } from "../../src/lib/relay/wire.ts";
import { type HandleHostReply, RELAY_HOST_META } from "../../src/lib/remote-access.ts";

export type Env = {
  readonly ASSETS: Pick<Fetcher, "fetch">;
  /** toodo.dev's Worker, which answers `GET /api/v1/handles/<handle>/host`. */
  readonly SITE: Pick<Fetcher, "fetch">;
  /** The domain the handles' hostnames are under, `toodo.dev`. */
  readonly REMOTE_SUFFIX: string;
};

const APP_LABEL = "app";

/** The handle `hostname` is the address of, or null for the app's own hostname and any other. */
export function handleOf(hostname: string, suffix: string): string | null {
  const label = hostname.endsWith(`.${suffix}`) ? hostname.slice(0, -suffix.length - 1) : null;
  return label === null || label.includes(".") || label === APP_LABEL ? null : label;
}

const noHost = (hostname: string) =>
  new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Toodo</title><p>No Toodo answers at ${hostname} now. Turn on remote access in Settings &gt; Machines &amp; accounts
on the machine that runs Toodo, or see your machines at <a href="https://toodo.dev/account/">toodo.dev</a>.</p>`, {
    status: 404,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });

export default {
  async fetch(request, env): Promise<Response> {
    const { hostname } = new URL(request.url);
    const handle = handleOf(hostname, env.REMOTE_SUFFIX);
    const page = await env.ASSETS.fetch(request);
    if (handle === null || !page.headers.get("Content-Type")?.startsWith("text/html")) return page;
    const lookup = await env.SITE.fetch(`https://${env.REMOTE_SUFFIX}/api/v1/handles/${encodeURIComponent(handle)}/host`);
    if (lookup.status === 404) return noHost(hostname);
    // Without an answer the page names no host, and the app opens the one it reached before.
    if (!lookup.ok) return page;
    const { hostId } = await lookup.json<HandleHostReply>();
    if (!HOST_ID_PATTERN.test(hostId)) return page;
    const named = new HTMLRewriter()
      .on("head", { element: (head) => { head.append(`<meta name="${RELAY_HOST_META}" content="${hostId}">`, { html: true }); } })
      .transform(page);
    const headers = new Headers(named.headers);
    // The host a page names follows the handle's primary machine, so no cache keeps it.
    headers.set("Cache-Control", "no-store");
    return new Response(named.body, { status: named.status, statusText: named.statusText, headers });
  },
} satisfies ExportedHandler<Env>;

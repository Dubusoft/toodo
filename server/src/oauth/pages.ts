// HTML pages for the OAuth consent flow.

import { type Client } from "../storage/oauth.ts";
import { hasScope, type Scopes } from "../domain/scopes.ts";

export function escape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** A page of the consent flow, framed and sent so no other site can embed or read it. */
export function html(status: number, content: string): Response {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Toodo connection</title><style>
body { font: 1rem system-ui; margin: 3rem auto; padding: 0 1rem; max-width: 32rem; line-height: 1.6; color: #222; background: #fff; }
label { display: block; margin: 1rem 0; } input[type=password] { box-sizing: border-box; width: 100%; padding: .6rem; } button { padding: .6rem 1rem; margin-right: .5rem; }
@media (prefers-color-scheme: dark) { body { background: #171717; color: #eee; } input, button { background: #333; color: #eee; } }
</style><main><h1>Connect to Toodo</h1>${content}</main></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "x-frame-options": "DENY",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
        "referrer-policy": "no-referrer",
      },
    },
  );
}

/** `429` for an address that entered too many wrong sign-in tokens, with `Retry-After`. */
export function lockedOut(waitMs: number): Response {
  const seconds = Math.ceil(waitMs / 1000);
  const response = html(
    429,
    `Too many incorrect sign-in tokens came from this address. Wait ${seconds} seconds, then go back and approve again with the web sign-in token from the server data directory.`,
  );
  response.headers.set("retry-after", String(seconds));
  return response;
}

export function consentPage(
  id: string,
  pending: { client: Client; redirect: string; scopes: Scopes },
  error: string,
): Response {
  const host = new URL(pending.redirect).hostname;
  let checkboxes = '<label><input type="checkbox" checked disabled> Read workspaces and tasks (toodo.read)</label>';
  if (hasScope(pending.scopes, "write")) {
    checkboxes +=
      '<label><input type="checkbox" name="write" value="yes" checked> Create and update workspaces and tasks (toodo.write)</label>';
  }
  return html(
    200,
    `<p><strong>${escape(pending.client.clientName ?? pending.client.clientId)}</strong> requests access. Return to ${escape(host)}.</p><p>${escape(error)}</p><form method="post" action="/oauth/authorize"><input type="hidden" name="pending_id" value="${escape(id)}">${checkboxes}<label>Web sign-in token<input type="password" name="web_token" required autocomplete="off"></label><button name="decision" value="approve">Approve</button><button name="decision" value="deny" formnovalidate>Deny</button></form>`,
  );
}

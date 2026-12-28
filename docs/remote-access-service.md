# Remote access issuance service

The Worker at `https://toodo.dev` owns accounts, their handles, and machine
authorization. It does not proxy customer requests, and it creates no tunnel, DNS record,
or other Cloudflare resource per handle. A handle is the account's name. An authorized Toodo host
turns remote access on here and keeps an uplink to `relay.toodo.dev` ([`relay.md`](relay.md)),
which asks this Worker to check the machine's link. The host is opened at
`https://app.toodo.dev/#host=<hostId>`, served by the `toodo-app` Worker (`app/`): the web app
built for the relay. A host of the dev channel is opened at `https://dev.toodo.dev/#host=<hostId>` instead, served
by `toodo-app-dev` from every push to `dev`; each machine names its app when it turns remote access on. A sign-in
here opens that link for the handle's primary machine. The host's application must
enforce its own access controls; this service does not sign visitors in to it.

## API

All paths below start with `/api/v1`. Send JSON with `Content-Type: application/json`
where a body is shown. Browser writes require `Origin: https://toodo.dev`. Account
authentication uses the `__Host-toodo_session` cookie. Machines and admins use
`Authorization: Bearer <token>` with their respective tokens. Mutation endpoints
with no documented result return `{ "ok": true }`.

| Method and path | Access | Input and result |
| --- | --- | --- |
| `POST /auth/:provider` | Browser form | `provider` is `google` or `apple`. A URL-encoded form with optional `code` (a device user code to approve after signing in) and `intent=link` (connect the provider to the signed-in account instead of signing in). Answers `303` to the provider with a `__Host-toodo_oauth` state cookie (`SameSite=None`, 10 minutes). 404 when the provider is not configured. |
| `GET /auth/google/callback`, `POST /auth/apple/callback` | Provider | The provider's answer (Apple posts it as a form). Trades the code for an ID token, then answers `303` to `/connect/?code=` when the sign-in carried one, else to `https://app.toodo.dev/#host=<hostId>&grant=<grant>` of the handle's primary machine, with a new grant as `GET /account/open` makes one, while remote access is on there and that machine has uplinked to the relay, else to `/account/`, setting a session; a link keeps the session it has. A sign-in gives an account without a handle one: the email's local part (without a `+tag`) in handle characters, cut to 27, or `toodo` when nothing is left. While that name is taken, quarantined, reserved, or shorter than 3 characters, `-` and 4 random lowercase letters or digits follow it, drawn again on each collision, so two accounts with the same local part both sign up and keep separate handles. The handle stays the account's unique name and is never renamed after it is assigned (migration `0005` once dropped the suffix of handles assigned before, see Data model below). A failure goes to `/account/?error=` with `cancelled`, `expired`, `taken`, `connected`, or `failed`. |
| `GET /account/session` | Anyone | `account` (as `GET /account`, or `null` when signed out) and `providers`, the configured providers. Renews a live session. |
| `POST /account/logout` | Any browser | Revokes the current session, if any, and expires its cookie. Besides `Origin: https://toodo.dev`, it accepts `Origin: https://app.toodo.dev` and `Origin: https://dev.toodo.dev` and answers that origin with CORS headers that allow credentials: logging out of the app there ends the account session too, so toodo.dev does not sign the browser back in. |
| `POST /account/link-code` | Account | `{}`; returns `linkCode` (64 hex characters) and `expiresAt`. The account page puts the code in its install command, `curl -fsSL https://toodo.dev/install.sh \| bash -s -- --link <linkCode>`. A code works once, for an hour; an account gets at most 30 an hour. |
| `GET /account/open?host=<hostId>` | Account, or a browser that is not signed in | Answers `303` to `https://app.toodo.dev/#host=<hostId>&grant=<grant>` when a machine of the account's active handle has uplinked under that host id, with a new grant for it (one use, two minutes); to `/account/?error=machine` for any other host id, and to `/account/?mode=signin` without a session. With `native=1` (with or without `host`), the desktop or mobile app's request from the system browser, the `303` goes to `toodo://open#host=<hostId>&grant=<grant>` instead, the same hash under the app's deep link, also once the sign-in it redirects to first ends ([`desktop.md`](desktop.md#account-sign-in)). A `host` the account does not hold (one the app kept from before a logout or a re-link, or another account's) opens the account's primary machine instead, as without `host`; the grant is only ever for a host of the signed-in account. When it opens no machine the app is still where it ends: `toodo://open#error=machine`, with `&server=offline` when the account's server is linked but not online, so the app offers to install a server only to an account without one. The app's sign-in screen and the account menu link here. |
| `GET /account` | Account | `identities` (each `provider`, `email` or `null`, `name` or `null`) and `remote`, `null` until the account holds machine links, else `status`, `enabled`, `machine` (the account's server, the primary machine's name, or `null` while no server is connected), `machines` (each `id`, `name`, `hostId` or `null`, `primary`, `runner`), and `online` (whether a sign-in opens a machine now). The handle stays the account's internal key and is not in the reply. Renews the session. |
| `DELETE /account/machines/:id` | Account owner | Signs that machine out of the handle. Signing out the primary machine disconnects the account's server: remote access goes off, no runner takes its place, and its data stays on that machine. A sign-in then opens nothing until a new server connects. The machine's relay uplink and its client sessions end before the reply (`relay_unlinks` below). |
| `DELETE /account/identities/:provider` | Account | Disconnects the provider; 409 when it is the account's last one. Disconnecting Apple also revokes its stored refresh token at Apple, best effort: the sign-in is gone even when Apple does not confirm. |
| `DELETE /account` | Account | `{}` or no body; deletes the account. A stored Sign in with Apple refresh token (migration 0009) is revoked at Apple first; when Apple does not confirm it the reply is 502 and nothing is deleted, and an Apple sign-in that has not signed in since 0009 has no token to revoke. The rest goes in one batch. Its handle, under the handle's lock, signs every linked machine out (their tokens stop working, and their relay uplinks and client sessions end before the reply), denies the machine requests still pending or approved for it, and is released with remote access off and a `release` audit entry (`Account deleted`); the handle and its audit trail stay for 90 days, then are deleted automatically. This covers the 30-day name quarantine and allows late abuse reports to be checked against the audit log. The account's sessions, sign-in methods, link codes, grants, and sign-in states go with it. Expires the session cookie. The account page's Delete account section (`/account/#delete`, also `/account/?mode=delete`) calls it after a confirmation; opened signed out, that link asks to sign in first and returns to the section. |
| `POST /connect` | Machine, no bearer yet | `machine`, optional `role` (`server` or `runner`; 400 for anything else), and optional `linkCode`; returns `deviceCode`, `userCode`, `verificationUrl`, `expiresAt` (Unix seconds), `interval` (5 seconds). Codes expire in 10 minutes. With a `linkCode` from `POST /account/link-code` the request is approved for that code's account at once, as `POST /connect/approve` would, and the code is used up; 401 for a code that is unknown, used, or expired. |
| `POST /connect/token` | Device code | `deviceCode`; returns `status` (`pending`, `approved`, `denied`, or `expired`). Only the first approved exchange returns `machineToken`, `handle`, and `hostname` (deprecated). |
| `GET /connect/:userCode` | Account | `machine`, `expiresAt` for a pending request. |
| `POST /connect/approve` | Account | `userCode`; links the machine to the account's handle next to the machines it already links, assigning the account one first as a sign-in does when it has none. An account has one server, the handle's primary machine, and every other machine is a Dori runner that works for it and is never opened by a sign-in: a request with `role: "server"` becomes the primary, or is refused with 409 and a message naming the account's server and the way to switch (disconnect it first) while the handle has one; `role: "runner"` links as a runner; a request without `role`, from a machine older than it, becomes the primary while the handle has none and a runner after that. A handle links at most 16 machines (409 past that); an approval whose machine never collected its token stops counting once its request expires. Returns `machineId`, the `id` the machine has in `GET /account` once it collects its token; the approval page waits for that machine's `hostId` and then opens it through `GET /account/open?host=<hostId>`. |
| `POST /connect/deny` | Account | `userCode`; denies the pending request. |
| `GET /remote` | Machine | `handle`, `hostname` (deprecated), `status`, `enabled` (whether remote access is on). |
| `POST /remote/enable` | Machine | `{ app }`, the asking machine's app for its channel, `https://app.toodo.dev` or `https://dev.toodo.dev`, which links to it then open; older hosts send `{}`, which stands for `https://app.toodo.dev` (a `port` they may send is ignored), and any other `app` is refused with `400`. From the primary machine, turns remote access on. Returns `handle`, `hostname` (deprecated), `primary` (whether the asking machine is the one a sign-in opens), and `connector: null`, which older hosts read as "reached through the relay alone". |
| `POST /remote/disable` | Machine | From the primary machine, turns remote access off; keeps the handle and machine bearer. From another machine it changes nothing here. |
| `POST /remote/forget` | Machine | Revokes this machine's bearer and ends its relay uplink and client sessions; keeps the handle and the other machines. When it was the primary one, the account is left without a server as with `DELETE /account/machines/:id`. |
| `POST /relay/host` | Machine (relay.toodo.dev) | `hostId`; the relay's link check for an uplink it has already proven the host key of. Returns `handle`, and records the host id as this machine's (a host id belongs to the machine that proved it last). 401 for an unknown token, also one whose machine is unlinked during the check, 403 for a suspended handle, also one suspended during the check. |
| `POST /relay/grant` | Machine | `grant`, which a browser brought from `GET /account/open`; uses it up when it was issued to the account holding this machine's handle for this machine's host id, and returns `handle`. 403 for any other grant, which stays usable where it belongs; 401 for an unknown token. |
| `POST /relay/link-code` | Machine | `{}`; returns `linkCode` and `expiresAt`, a link code for the account that holds this machine's handle, as `POST /account/link-code` makes one (once, for an hour, at most 30 an hour per account). A Toodo host asks for one when the navigation's Add machine makes a pasted command, so the Dori runner it adds links to the same account and the supervisor reaches it through the relay when no private address does. 403 for a suspended handle. |
| `GET /relay/machines` | Machine | `handle` and `machines` (each `id`, `name`, `hostId` or `null`, `primary`, `runner`, `self`): how a machine finds the relay host id of another machine of its handle. |
| `POST /github/webhook` | GitHub (signed) | The GitHub App's webhook. Checks `X-Hub-Signature-256` (HMAC-SHA256 of the raw body, at most 4 MiB, with `GITHUB_WEBHOOK_SECRET`; 401 when missing or wrong, 404 while the secret is unset) and answers `{ ok: true }`. A delivery (`X-GitHub-Delivery`) is stored once, for the account that bound its installation, as a summary only: event, action, repository name, PR or issue number, head SHA, branch, state, merged flag, and sender login, never titles, bodies, comments, or commit messages. Events for no or an unknown installation are answered and dropped; an `installation` `deleted` event removes the binding. Rows expire after 3 days. |
| `GET /github/setup` | Account (browser) | The App's Setup URL (`code`, `installation_id`, `setup_action`). Exchanges `code` for a GitHub user token and binds the installation to the signed-in account only when that user can see it on GitHub and no other account bound it; answers `303` to `/account/?github=connected`, `?github=error` when it cannot be confirmed or another account holds it, `?github=requested` for `setup_action=request` (an organization still has to approve), and `/account/?mode=signin` without a session. |
| `GET /account/github` | Account | `installUrl`, the App's install page (`null` while `GITHUB_APP_SLUG` or the App's OAuth client is unset), and `installations` the account bound, oldest first, each `installationId`, `account`, `repositorySelection` (`all` or `selected`), `repositories` (the first 100 full names), `repositoryCount`, `manageUrl` (its settings on GitHub), and `connectedAt`, as GitHub reports them now. An installation GitHub no longer knows is unbound and left out; when GitHub cannot be asked, it is listed with `repositorySelection`, `repositories`, and `repositoryCount` `null`. |
| `GET /github/installations` | Machine (the account's server) | The same reply as `GET /account/github`, for the account's server, which has no browser session: `installUrl` and the account's `installations`. A runner is refused, as `GET /github/events` refuses it. |
| `DELETE /account/github/installations/:id` | Account | `{}` or no body; unbinds that installation from the account and drops its queued events. The App stays installed on GitHub (`manageUrl` uninstalls it there). 404 when the account has no such installation. |
| `GET /github/events` | Machine (the account's server) | `after` (default 0) and `limit` (1 to 100, default 100); returns `events` of the account with an id above `after`, oldest first, and `cursor`, the last id returned (or `after`). 403 for a runner, 403 for a suspended handle. Works while remote access is off. |
| `POST /github/events/ack` | Machine (the account's server) | `{ cursor }`; deletes the account's events up to that id and answers `{ ok: true }`. 403 for a runner. |
| `POST /github/installation-token` | Machine (the account's server) | Stays only for servers not yet updated: a current server reads and writes GitHub with its own `gh` sign-in and never asks for a token. Exactly `{ repo, purpose }`: `repo` is `owner/name`, `purpose` one of `observe`, `pr-create`, `merge`, `issue-close`, `push`. Asks GitHub, as the App, for the repository's installation (`GET /repos/{owner}/{repo}/installation`), which must be one the account bound, then mints an installation token for that one repository with the purpose's permissions only (`observe`: metadata, pull requests, issues, checks, statuses, and actions read; `pr-create`: pull requests write and contents read; `merge`: contents and pull requests write; `issue-close`: issues write; `push`: contents write; each with metadata read). The token is handed on only when GitHub returned one with an expiry in the future, no permission beyond the profile, and no other repository. Answers `{ token, expiresAt, installationId, repo, purpose, botLogin }` (`expiresAt` in Unix milliseconds as GitHub reported it; `botLogin` is `<GITHUB_APP_SLUG>[bot]`), always `Cache-Control: no-store`. Failures are `{ error, message }` with a fixed code: 400 `invalid`, 401 `sign-in`, 403 `not-primary` (a runner), `suspended`, or `permissions` (the installation has not granted them), 404 `not-installed` (no installation there, or one another account bound), 429 `throttled` (120 per repository and account per 10 minutes), 502 `upstream`. Nothing is stored. |
| `GET /admin/handles/:handle` | Admin | `handle`, `hostname` (deprecated), `status` (including `released`), `enabled`, `quarantineUntil`, `reason`. |
| `POST /admin/handles/:handle/suspend` | Admin | `reason`; blocks enable, turns remote access off, and ends the relay uplinks and client sessions of the handle's machines, which stay linked. |
| `POST /admin/handles/:handle/unsuspend` | Admin | Restores eligibility: the handle's machines uplink again with the tokens they hold. Does not turn remote access back on. |

### Signing In on Any Device

A machine linked to an account trusts that account's sign-ins on toodo.dev, so a new browser,
phone, or computer reaches it by signing in to the account, with no command to run on the machine
and nothing to paste. The account session never leaves toodo.dev: a signed-in browser gets a
grant for one machine (`GET /account/open`, or the sign-in's own redirect), a random secret bound
to the account and the machine's relay host id that works once, for two minutes. The app hands it
to the machine over the end-to-end encrypted relay session (`POST /api/sign-in/account` on the
machine, see [`server.md`](server.md#devices)); the machine has toodo.dev use it up with its own
machine token (`POST /relay/grant`), so only the account that linked the machine signs browsers in
there, and a grant taken from one machine's link opens no other. The browser then gets a device
token of its own, which Settings > Account & devices lists and revokes like any other.

The `hostname` field (`<handle>.toodo.dev`) is kept only for hosts installed before the
handle address was removed, which still parse it; nothing serves that name and new hosts
ignore it, like `connector: null`.

The site's `/` is the landing page for everyone, signed in or not. Its header asks
`GET /account/session`: a signed-in browser gets Sign out and Open Toodo there instead of
Sign in and Sign up. Open Toodo follows `GET /account/open` without `host`, which lands
where a sign-in does: `https://app.toodo.dev/#host=<hostId>&grant=<grant>` of the primary
machine while its handle has remote access on and that machine has uplinked to the relay,
else the account page. A desktop browser first tries the app's `toodo://` link
(`GET /account/open?native=1`) and falls back to the web app when the page keeps focus;
a phone follows the https link, which Android App Links and iOS universal links open in
the app when it is installed.

The account page (`/account/`) lists the account's machines and sign-in methods. Only a visit
that comes to delete the account (`/account/#delete` or `?mode=delete`, the link the privacy page
and the app's Settings > Account & devices give; Google Play's account-deletion URL) ends with a Delete
account section. It deletes the account through
`DELETE /account` after a confirmation. Opened signed out, the link asks to sign in to delete
the account and returns to the section after the sign-in.

Errors use `{ "error": "<stable code>", "message": "<description>" }`. Invalid
input (including JSON bodies over 4 KiB) returns 400, absent or invalid auth 401,
disallowed browser origins and suspended enables 403, missing resources 404,
conflicts 409, and rate limits 429. Do not log or save responses containing machine
tokens outside the host's credential store.

## Data model

- `users`: one row per account, with no credentials of its own. Accounts sign in only
  with Google or Apple.
- `identities`: the provider and the stable subject it gives the account (one account
  per provider account, at most one identity per provider in an account), with the
  email only when the provider marks it verified (Apple may give a private relay
  address) and the name, which Apple sends only on the first sign-in. A sign-in finds an
  identity by provider and subject, never by email: a provider account seen for the
  first time makes a new account, even when another account has the same email, unless
  a signed-in account asked to connect it.
- `oauth_states`: one pending sign-in per round trip, keyed by the state's digest, with
  its nonce, PKCE verifier (Google), the account a link connects to, and the device code
  it carries; used once and expired after 10 minutes. The ID token comes straight from
  the provider's token endpoint over TLS, so its issuer, audience, expiry, and nonce are
  checked rather than its signature. Apple's client secret is an ES256 JWT signed with
  the Sign in with Apple key for each exchange.
- `sessions`: SHA-256 token digest and a 30-day expiry that slides: `/` and
  `GET /account` extend it, and the cookie's `Max-Age`, to 30 days at most once a day,
  so a browser in use stays signed in. Logout deletes the session. Browser tokens are 32 random
  bytes, as are device codes and machine tokens. Plaintext tokens are not stored in D1.
- `handles`: unique name and immutable hostname (unused, returned only as the deprecated
  field), owner, status, quarantine expiry, suspend reason, and whether remote access is on. A D1 lease serializes changes to a
  handle. Migration `0004` dropped the tunnel, DNS record, transport, and port columns
  of the tunnel era. Migration `0005` renamed each active `<base>-xxxx` handle to `<base>`
  where `<base>` is the owner's email local part and no handle, released ones included,
  holds it, with the hostname and every row that names the handle; machines keep their
  tokens and host ids, and a host learns the new name from its next reply.
  The Cron trigger deletes a deleted account's handle 90 days after the deletion, unless
  another account has taken the name since.
- `machine_links`: the machines of a handle, each with a token digest once the machine
  claims it, its relay host id once it has uplinked, and whether it is the primary one
  (at most one per handle, by a partial unique index). Migration `0003` copied the rows of
  `machines`, which held one machine per handle, as primaries; `machines` is no longer
  read, and migration `0008` drops it. Migration `0011` adds `runner`: the primary machine
  is the account's server and every other machine a Dori runner; it marked each machine
  that was not the primary then as a runner.
  `connect_requests`: pending and terminal device requests, keyed by device-code hash, with
  the `role` the machine asked to link as (`server`, `runner`, or null from older machines).
- `relay_unlinks`: the token digest and relay host id of each machine that was unlinked, or whose
  handle was suspended, and whose uplink the relay has still to end. The batch that deletes the
  machine or suspends the handle writes the row, and lifting the suspension drops it; the Worker then
  calls `unlink` on the host's Durable Object through the `HOSTS` binding and deletes the row
  once that succeeded. A failure is logged and does not fail the request; the Cron trigger
  tries the row again.
- `rate_limits`: D1 fixed windows keyed by `CF-Connecting-IP`. 20 sign-in starts per
  15 minutes, 30 connect starts per 10 minutes, and ten admin failures per 15 minutes.
- `audit_log`: handle, action, optional reason, and Unix timestamp. The Cron trigger
  deletes a deleted account's rows 90 days after the deletion; rows written after that
  deletion belong to the account that took the name next and stay. A `release` row without a
  reason dates from when an account could give up its handle; it, the rows before it, and
  the handle stay.

## Deployment

Run the following from `site/` with an authenticated Wrangler CLI in the Dubusoft
account. The production operator performs these steps; `--dry-run` does not
create or configure anything.

1. Run `npx --yes wrangler@4 d1 create toodo-remote` and replace
   `REPLACE_WITH_D1_ID` in `wrangler.jsonc` with the returned database ID.
2. Apply migrations with `npx --yes wrangler@4 d1 migrations apply toodo-remote --remote`
   before deploying code that requires the new schema. The Site workflow applies
   pending migrations before it deploys. Before migration `0008` reaches the remote
   database, export the dropped `machines` table with
   `npx --yes wrangler@4 d1 export toodo-remote --remote --table machines --output machines-backup.sql`
   and keep the file outside the repository.
3. Set the secret using `npx --yes wrangler@4 secret put ADMIN_TOKEN`. Use a
   random admin token (at least 32 random bytes) and keep it in the
   operators' secret store. Do not store secrets in `wrangler.jsonc`.
   Sign-in takes `GOOGLE_CLIENT_SECRET` (the Google OAuth web client's secret) and
   `APPLE_PRIVATE_KEY` (the Sign in with Apple key, as the `.p8` PEM) as secrets, and
   `GOOGLE_CLIENT_ID`, `APPLE_CLIENT_ID` (the Services ID), `APPLE_TEAM_ID`, and
   `APPLE_KEY_ID` as vars. A provider whose settings are incomplete is not offered.
   Both providers redirect only to `https://toodo.dev/api/v1/auth/<provider>/callback`.
4. Deploy through the Site workflow or `npx --yes wrangler@4 deploy`. The `HOSTS` binding
   needs the `toodo-relay` Worker with its `HostRelay` class to be deployed. With a
   controlled handle, verify that a sign-in opens `https://app.toodo.dev/#host=<hostId>`
   of its primary machine and goes to `/account/` once remote access is off there.

Handles need no DNS record. A proxied wildcard record `*` or a `*.toodo.dev/*` route left
from earlier versions serves nothing now; delete it in the Cloudflare dashboard.

### Moving from tunnels

Earlier versions gave each enabled handle a Cloudflare tunnel named `toodo-<handle>` and a
proxied CNAME `<handle>.toodo.dev` to `<tunnel-id>.cfargotunnel.com`, and the Worker kept a
`CF_API_TOKEN` secret for them. Once this version is deployed, delete each such CNAME and tunnel once in the Cloudflare
dashboard, then `npx --yes wrangler@4 secret delete
CF_API_TOKEN` from `site/` and revoke that token. A host still running an older release
keeps asking for its connector: it gets `connector: null`, stops its `cloudflared`, and
stays reachable through the relay.

## Capacity and browser isolation

A handle uses no DNS record, tunnel, or other Cloudflare resource of its own. The relay's
Durable Objects are the per-host cost (one per host id). There are no billing hooks.

The web app runs on `app.toodo.dev`, which is same-site with `toodo.dev`. The account
session is the `__Host-toodo_session` cookie (host-only, `Secure`, `Path=/`), every
cookie-authenticated write requires `Origin: https://toodo.dev` exactly, and Toodo signs
browsers in to a host with tokens in `localStorage` and request headers, not cookies. Names
the main site uses or may use (`www`, `api`, `app`, `mail`, `admin`, `account`, `connect`,
`docs`, `status`, ...) are reserved and cannot be taken as handles (`site/src/handles.ts`).

## Abuse runbook

1. Record the report ID, timestamp, and reported link. Take the host id after
   `#host=` without opening the link, and require exactly 26 base32 characters.
   From `site/`, find the handle that machine is linked to:
   `npx --yes wrangler@4 d1 execute toodo-remote --remote --command "SELECT handle FROM machine_links WHERE host_id = '<host id>'"`.
   A host id moves to the machine that proved it last, and a released name may have
   been reassigned, so compare report time with the audit.
2. Retrieve `ADMIN_TOKEN` from the operator secret store and use a shell without
   tracing. Use a case reference and short reason, not sensitive report contents:

   ```sh
   endpoint=https://toodo.dev/api/v1/admin/handles/example
   curl --fail-with-body -H "Authorization: Bearer $ADMIN_TOKEN" "$endpoint"
   curl --fail-with-body -H "Authorization: Bearer $ADMIN_TOKEN" \
     --json '{"reason":"Abuse report CASE-123: confirmed phishing"}' "$endpoint/suspend"
   ```

3. Suspend blocks new enables and turns remote access off: from then on a sign-in
   opens no machine, and the relay ends the handle's open uplinks and client
   sessions and refuses new ones. An uplink the relay could not be told to end is
   ended by the Cron trigger within 15 minutes. A `409` means a conflicting
   operation may be in progress; repeat the call. Check `status: suspended` and
   `enabled: false`.
4. From `site/`, inspect the audit trail using a verified handle in the SQL
   literal (never interpolate an untrusted URL):

   ```sh
   npx --yes wrangler@4 d1 execute toodo-remote --remote \
     --command "SELECT datetime(created_at, 'unixepoch') AS utc, action, reason FROM audit_log WHERE handle = 'example' ORDER BY id DESC"
   ```
   The audit trail of a deleted account is available for 90 days after deletion.

5. Require operator approval to restore access. After an unsuspend the handle's machines
   uplink to the relay again on their own, within five minutes. Unsuspend does not turn
   remote access back on; the retained machine must enable it again. Handles released before the
   account page stopped offering release stay quarantined for 30 days. Do not
   shorten quarantine or reuse a reported handle as a remediation step.

   ```sh
   curl --fail-with-body -X POST -H "Authorization: Bearer $ADMIN_TOKEN" \
     "$endpoint/unsuspend"
   unset ADMIN_TOKEN
   ```

6. Escalate repeated teardown errors, evasion, severe reports, or possible
   credential exposure to Dubusoft operations/security. Preserve the report and
   relevant audit times, and share only necessary, redacted evidence. Rotate
   credentials if exposed.

# Remote access issuance service

The Worker at `https://toodo.dev` owns accounts, their handles, and machine
authorization. It does not proxy customer requests, and it creates no tunnel, DNS record,
or other Cloudflare resource per handle. An authorized Toodo host turns its handle's
hostname on here and keeps an uplink to `relay.toodo.dev` ([`relay.md`](relay.md)), which
asks this Worker to check the machine's link. `https://<handle>.toodo.dev` is served by the
`toodo-app` Worker (`app/`): the web app built for the relay, told in each page the relay
host id of the handle's primary machine, which it looks up here. The host's application must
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
| `GET /auth/google/callback`, `POST /auth/apple/callback` | Provider | The provider's answer (Apple posts it as a form). Trades the code for an ID token, then answers `303` to `/connect/?code=` when the sign-in carried one, else to `https://<hostname>/` while the account's handle is online, else to `/account/`, setting a session; a link keeps the session it has. A sign-in gives an account without a handle one: the email's local part (without a `+tag`) in handle characters, cut to 27, or `toodo` when nothing is left, then `-` and 4 random lowercase letters or digits, drawn again while the name is taken or quarantined. A handle is never renamed. A failure goes to `/account/?error=` with `cancelled`, `expired`, `taken`, `connected`, or `failed`. |
| `GET /account/session` | Anyone | `account` (as `GET /account`, or `null` when signed out) and `providers`, the configured providers. Renews a live session. |
| `POST /account/logout` | Account | Revokes the current session and expires its cookie. |
| `GET /account` | Account | `identities` (each `provider`, `email` or `null`, `name` or `null`) and `handles` (zero or one entry); each handle has `handle`, `hostname`, `status`, `enabled`, `machine` (the primary machine's name or `null`), and `machines` (each `id`, `name`, `hostId` or `null`, `primary`). Renews the session. |
| `DELETE /account/machines/:id` | Account owner | Signs that machine out of the handle. When it was the primary one, its route goes and the machine linked longest since becomes the primary. |
| `POST /account/machines/:id/primary` | Account owner | Makes that machine the one that serves the hostname: the old primary's route is taken down, and the new primary brings it up the next time it turns remote access on. |
| `DELETE /account/identities/:provider` | Account | Disconnects the provider; 409 when it is the account's last one. |
| `DELETE /handles/:handle` | Account owner | Removes remote access and revokes every machine's authorization; quarantines the name for 30 days. |
| `POST /connect` | Machine, no bearer yet | `machine`; returns `deviceCode`, `userCode`, `verificationUrl`, `expiresAt` (Unix seconds), `interval` (5 seconds). Codes expire in 10 minutes. |
| `POST /connect/token` | Device code | `deviceCode`; returns `status` (`pending`, `approved`, `denied`, or `expired`). Only the first approved exchange returns `machineToken`, `handle`, and `hostname`. |
| `GET /connect/:userCode` | Account | `machine`, `expiresAt` for a pending request. |
| `POST /connect/approve` | Account | `userCode`; links the machine to the account's handle next to the machines it already links, assigning the account one first as a sign-in does when it has none. The first machine of a handle becomes its primary. A handle links at most 16 machines (409 past that); an approval whose machine never collected its token stops counting once its request expires. |
| `POST /connect/deny` | Account | `userCode`; denies the pending request. |
| `GET /remote` | Machine | `handle`, `hostname`, `status`, `enabled`. |
| `POST /remote/enable` | Machine | `{}` (a `port` that older hosts send is ignored); from the primary machine, turns the hostname on. Returns `handle`, `hostname`, `primary` (whether the asking machine is the one the hostname opens), and `connector: null`, which older hosts read as "reached through the relay alone". |
| `POST /remote/disable` | Machine | From the primary machine, turns the hostname off; keeps the handle and machine bearer. From another machine it changes nothing here. |
| `POST /remote/forget` | Machine | Revokes this machine's bearer; keeps the handle and the other machines. When it was the primary one, the hostname goes off as with `DELETE /account/machines/:id`. |
| `GET /handles/:handle/host` | Anyone | `hostId`, the relay host id `https://<handle>.toodo.dev` opens: the primary machine's, while the handle is active, its hostname is on, and that machine has uplinked. 404 otherwise. The `toodo-app` Worker asks this for each page; a host id is public, as in a relay link, and a session to it still needs a sign-in the host gives. |
| `POST /relay/host` | Machine (relay.toodo.dev) | `hostId`; the relay's link check for an uplink it has already proven the host key of. Returns `handle`, and records the host id as this machine's (a host id belongs to the machine that proved it last). 401 for an unknown token, 403 for a suspended handle. |
| `GET /relay/machines` | Machine | `handle` and `machines` (each `id`, `name`, `hostId` or `null`, `primary`, `self`): how a machine finds the relay host id of another machine of its handle. |
| `GET /admin/handles/:handle` | Admin | `handle`, `hostname`, `status` (including `released`), `enabled`, `quarantineUntil`, `reason`. |
| `POST /admin/handles/:handle/suspend` | Admin | `reason`; blocks enable and turns the hostname off. |
| `POST /admin/handles/:handle/unsuspend` | Admin | Restores eligibility; does not turn the hostname back on. |

The site's `/` (outside `/api/v1`) checks the session too: for an account whose handle
has its hostname on and a primary machine that has uplinked to the relay, it answers `302` to `https://<hostname>/` with `Cache-Control: no-store`.
Without a session, without a handle, with the machine offline, for `/?home`, or when
the check fails, it serves the landing page. Every answer has `Vary: Cookie`, and one
to a browser with a session cookie is `Cache-Control: private, no-cache`.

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
- `handles`: unique name and immutable hostname, owner, status, quarantine expiry,
  suspend reason, and whether the hostname is on. A D1 lease serializes changes to a
  handle. Migration `0004` dropped the tunnel, DNS record, transport, and port columns
  of the tunnel era.
- `machine_links`: the machines of a handle, each with a token digest once the machine
  claims it, its relay host id once it has uplinked, and whether it is the primary one
  (at most one per handle, by a partial unique index). Migration `0003` copied the rows of
  `machines`, which held one machine per handle, as primaries; `machines` is no longer
  read and can be dropped by a later migration.
  `connect_requests`: pending and terminal device requests, keyed by device-code hash.
- `rate_limits`: D1 fixed windows keyed by `CF-Connecting-IP`. 20 sign-in starts per
  15 minutes, 30 connect starts per 10 minutes, and ten admin failures per 15 minutes.
- `audit_log`: handle, action, optional reason, and Unix timestamp.

## Deployment

Run the following from `site/` with an authenticated Wrangler CLI in the Dubusoft
account. The production operator performs these steps; `--dry-run` does not
create or configure anything.

1. Run `npx --yes wrangler@4 d1 create toodo-remote` and replace
   `REPLACE_WITH_D1_ID` in `wrangler.jsonc` with the returned database ID.
2. Apply migrations with `npx --yes wrangler@4 d1 migrations apply toodo-remote --remote`
   before deploying code that requires the new schema. The Site workflow applies
   pending migrations before it deploys.
3. Set the secret using `npx --yes wrangler@4 secret put ADMIN_TOKEN`. Use a
   random admin token (at least 32 random bytes) and keep it in the
   operators' secret store. Do not store secrets in `wrangler.jsonc`.
   Sign-in takes `GOOGLE_CLIENT_SECRET` (the Google OAuth web client's secret) and
   `APPLE_PRIVATE_KEY` (the Sign in with Apple key, as the `.p8` PEM) as secrets, and
   `GOOGLE_CLIENT_ID`, `APPLE_CLIENT_ID` (the Services ID), `APPLE_TEAM_ID`, and
   `APPLE_KEY_ID` as vars. A provider whose settings are incomplete is not offered.
   Both providers redirect only to `https://toodo.dev/api/v1/auth/<provider>/callback`.
4. Handles are first-level names (`<handle>.toodo.dev`, `REMOTE_SUFFIX`), which the
   zone's free Universal SSL certificate already covers. A deeper suffix such as
   `r.toodo.dev` would need an
   [edge certificate covering deeper names](https://developers.cloudflare.com/ssl/edge-certificates/universal-ssl/limitations/)
   (Advanced Certificate Manager); the Worker does not issue certificates.
5. The zone needs one proxied wildcard record, `*` `AAAA` `100::`, so that every handle's
   hostname resolves to Cloudflare; the `toodo-app` Worker's route `*.toodo.dev/*` then
   answers it. `relay.toodo.dev` and `www.toodo.dev` carry routes of their own Workers,
   which outrank the wildcard route (a route also outranks a custom domain on the same
   hostname).
6. Deploy through the Site workflow or `npx --yes wrangler@4 deploy`. With a
   controlled handle, verify that `https://<handle>.toodo.dev` opens the host through the
   relay and answers 404 once the hostname is off.

### Moving from tunnels

Earlier versions gave each enabled handle a Cloudflare tunnel named `toodo-<handle>` and a
proxied CNAME `<handle>.toodo.dev` to `<tunnel-id>.cfargotunnel.com`, and the Worker kept a
`CF_API_TOKEN` secret for them. Once this version is deployed and the wildcard record
exists, delete each such CNAME and tunnel once in the Cloudflare dashboard (the wildcard
route already answers those hostnames), then `npx --yes wrangler@4 secret delete
CF_API_TOKEN` from `site/` and revoke that token. A host still running an older release
keeps asking for its connector: it gets `connector: null`, stops its `cloudflared`, and
stays reachable through the relay.

## Capacity and browser isolation

A handle uses no DNS record, tunnel, or other Cloudflare resource of its own: the
wildcard record and route serve every hostname. The relay's Durable Objects are the
per-host cost (one per host id). There are no billing hooks.

Remote hostnames share the registrable domain `toodo.dev` with the account site, and
`toodo.dev` is not on the [Public Suffix List](https://publicsuffix.org/): a remote host
is same-site with `toodo.dev` and with every other remote host, and can set cookies for
`Domain=toodo.dev`. The service is built not to rely on cookie isolation between them:

- The account session is the `__Host-toodo_session` cookie: host-only, `Secure`, `Path=/`,
  so no remote host can set, overwrite, or read it. A cookie a remote host sets for
  `Domain=toodo.dev` may still reach `toodo.dev`, but the Worker reads only that cookie.
- Every cookie-authenticated write requires `Origin: https://toodo.dev` exactly, since
  `SameSite` does not stop requests from a same-site remote host.
- Names the main site uses or may use (`www`, `api`, `app`, `mail`, `admin`, `account`,
  `connect`, `docs`, `status`, ...) are reserved and cannot be taken as handles
  (`site/src/handles.ts`).
- Toodo itself signs browsers in with tokens in `localStorage` and request headers,
  not cookies, so cookies another remote host tosses do not sign anyone in.

Moving remote hosts to a suffix of their own (with a PSL entry and a certificate for
the deeper names) is a later change of `REMOTE_SUFFIX`; existing handles would get new
hostnames, so their PWA installs and push subscriptions would start over.

## Abuse runbook

1. Record the report ID, timestamp, and reported hostname. Parse the hostname
   without opening the reported URL. Require exactly one handle label before
   `.toodo.dev`; look up that handle and confirm the returned hostname matches.
   A released name may have been reassigned, so compare report time with the audit.
2. Retrieve `ADMIN_TOKEN` from the operator secret store and use a shell without
   tracing. Use a case reference and short reason, not sensitive report contents:

   ```sh
   endpoint=https://toodo.dev/api/v1/admin/handles/example
   curl --fail-with-body -H "Authorization: Bearer $ADMIN_TOKEN" "$endpoint"
   curl --fail-with-body -H "Authorization: Bearer $ADMIN_TOKEN" \
     --json '{"reason":"Abuse report CASE-123: confirmed phishing"}' "$endpoint/suspend"
   ```

3. Suspend blocks new enables and turns the hostname off: from then on the address
   answers 404, and the relay refuses the handle's uplinks. A `409` means a conflicting
   operation may be in progress; repeat the call. Check `status: suspended` and
   `enabled: false`.
4. From `site/`, inspect the audit trail using a verified handle in the SQL
   literal (never interpolate an untrusted URL):

   ```sh
   npx --yes wrangler@4 d1 execute toodo-remote --remote \
     --command "SELECT datetime(created_at, 'unixepoch') AS utc, action, reason FROM audit_log WHERE handle = 'example' ORDER BY id DESC"
   ```

5. Require operator approval to restore access. Unsuspend does not turn the
   hostname back on; the retained machine must enable it again. Release is an account-owner
   action, not an admin restore operation: it revokes the machine bearer and
   quarantines the origin for 30 days. Do not shorten quarantine or reuse a
   reported origin as a remediation step.

   ```sh
   curl --fail-with-body -X POST -H "Authorization: Bearer $ADMIN_TOKEN" \
     "$endpoint/unsuspend"
   unset ADMIN_TOKEN
   ```

6. Escalate repeated teardown errors, evasion, severe reports, or possible
   credential exposure to Dubusoft operations/security. Preserve the report and
   relevant audit times, and share only necessary, redacted evidence. Rotate
   credentials if exposed.

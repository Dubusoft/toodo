# toodo.dev

The `toodo-dev` Cloudflare Worker serves the landing, account, privacy, and device
approval pages from `public/`, with no frontend build. Accounts sign in with Google or
Apple (`src/oauth.ts`), and a sign-in lands on the account's handle while it is online, else
on the account page; the header shows Sign in and Sign up, or the account's menu. Requests under `/api/*` and for `/` go to
`src/worker.ts`: `/` sends a signed-in account whose handle is online to that handle,
and serves the landing page through the `ASSETS` binding otherwise (`/?home` always
shows it). The `DB` binding uses the `toodo-remote` D1 database, with migrations
in `migrations/`.

## Preview locally

From `site/`, apply the migration to local D1 and start Wrangler:

```sh
npx --yes wrangler@4 d1 migrations apply toodo-remote --local
npx --yes wrangler@4 dev --infer-origin-from-routes=false --var SERVICE_ORIGIN:http://localhost:8787
```

Open `http://localhost:8787/account/` (use the exact same origin as the override).
Wrangler uses local D1 by default. Do not give local dev a production `CF_API_TOKEN`.
Account and device approval do not require it; enable returns an upstream error without
it. The providers redirect only to toodo.dev, so a local sign-in cannot finish; pass
`--var GOOGLE_CLIENT_SECRET:x --var APPLE_PRIVATE_KEY:x` to show the sign-in buttons. `npm run test:site` from the repository root exercises provisioning and teardown
with a fake Cloudflare API and SQLite running the D1 migration.

## Deploy

The `Site` workflow (`.github/workflows/site.yml`) deploys on a push to `dev` that
touches `site/`, or when dispatched. It uses the `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID` repository secrets. The deploy token is separate from the
Worker's `CF_API_TOKEN` (tunnel and DNS management) and `ADMIN_TOKEN` (abuse response).

Before the first deployment, replace `REPLACE_WITH_D1_ID`, apply the remote D1
migration, set both Worker secrets, and verify edge TLS coverage for remote
hostnames. For all deployment and abuse-response steps, see
[Remote access service](../docs/remote-access-service.md).

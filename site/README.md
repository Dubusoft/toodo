# toodo.dev

The `toodo-dev` Cloudflare Worker serves the landing, account, privacy, and device
approval pages from `public/`, with no frontend build. Accounts sign in with Google or
Apple (`src/oauth.ts`), and a sign-in lands on `https://app.toodo.dev/#host=<hostId>` of the
handle's primary machine while remote access is on there and that machine has uplinked to
the relay, else on the account page. The landing page `/` shows to everyone; its header
shows Sign in and Sign up, or Sign out and Open Toodo once signed in, and Open Toodo
lands where a sign-in does: a desktop browser tries the app's `toodo://` link (`account/open` with
`native=1`) and falls back to the web app when the page keeps focus, and a phone uses the https
link, which Android App Links and iOS universal links open in the app when it is installed.
Requests under `/api/*` go to `src/worker.ts`. The `DB`
binding uses the `toodo-remote` D1 database, with migrations in `migrations/`. The `HOSTS` binding
reaches the relay's Durable Objects in the `toodo-relay` Worker (`relay/`), to end the uplink of a
machine that is unlinked or whose handle is suspended.

## Preview locally

From `site/`, apply the migration to local D1 and start Wrangler:

```sh
npx --yes wrangler@4 d1 migrations apply toodo-remote --local
npx --yes wrangler@4 dev --infer-origin-from-routes=false --var SERVICE_ORIGIN:http://localhost:8787
```

Open `http://localhost:8787/account/` (use the exact same origin as the override).
Wrangler uses local D1 by default. The providers redirect only to toodo.dev, so a local
sign-in cannot finish; pass `--var GOOGLE_CLIENT_SECRET:x --var APPLE_PRIVATE_KEY:x` to show
the sign-in buttons. `npm run test:site` from the repository root exercises sign-in, machine
links, and handles with SQLite running the D1 migrations.

## Deploy

The `Site` workflow (`.github/workflows/site.yml`) deploys on a push to `dev` that
touches `site/`, or when dispatched. It uses the `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID` repository secrets. The deploy token is separate from the
Worker's `ADMIN_TOKEN` (abuse response).

Before the first deployment, replace `REPLACE_WITH_D1_ID`, apply the remote D1
migrations, and set the Worker secrets. For all deployment and abuse-response steps, see
[Remote access service](../docs/remote-access-service.md).

## GitHub App

toodo.dev receives the webhooks of a public GitHub App and queues them for the account's server, which
pulls them (`GET /api/v1/github/events`, see [Remote access service](../docs/remote-access-service.md)).
The App only delivers these webhooks to a current server: Dori reads and writes GitHub with the `gh`
and git sign-ins of the owner's machines. Servers not yet updated still ask toodo.dev for short-lived
installation tokens (`POST /api/v1/github/installation-token`), each for one repository and one fixed
permission profile. Only summaries are stored (event, action, repository name, PR or issue number, SHA, branch, state, and
sender login, never titles, bodies, comments, or commit messages), and rows expire after 3 days. The
operator sets it up once:

1. Register a public GitHub App with Webhook URL `https://toodo.dev/api/v1/github/webhook`, Callback URL
   `https://toodo.dev/api/v1/github/setup`, and "Request user authorization (OAuth) during installation"
   on. Give it these repository permissions, and subscribe it to `pull_request`, `pull_request_review`,
   `pull_request_review_comment`, `issue_comment`, `check_run`, `check_suite`, `status`, `workflow_run`,
   and `issues`. Webhooks need only read access; the write permissions serve the tokens of servers not
   yet updated:
   - Metadata: read, which every installation token carries.
   - Pull requests: write, for tokens that open and merge a lane's pull request; also read its state and reviews.
   - Contents: write, for tokens that merge a pull request or push a lane's branch over HTTPS.
   - Issues: write, for tokens that comment on and close the issue a merged task is bound to.
   - Checks: read, Commit statuses: read, and Actions: read, to follow a pull request's CI.

   An installation token never carries all of them: toodo.dev mints each token for one repository with
   only the permissions of its purpose (`observe`, `pr-create`, `merge`, `issue-close`, or `push`), and
   checks that GitHub granted no more. Owners who installed the App before it asked for write access
   approve the new permissions on GitHub; until then a token that needs them fails with `permissions`.
   The Worker does not subscribe to `push`; pushes to a pull request's base branch are picked up by the
   Dori supervisor's full sync at start and when the host's event queue comes back after a gap (there is
   no periodic reconciliation poll).
2. Set the Worker secrets with `npx --yes wrangler@4 secret put <name>`: `GITHUB_WEBHOOK_SECRET` (the
   webhook secret), `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` (the App's PEM key, PKCS#1 or PKCS#8),
   `GITHUB_CLIENT_ID`, and `GITHUB_CLIENT_SECRET` (the App's OAuth client).
3. Apply migration `0012_github_events.sql` to the remote database:
   `npx --yes wrangler@4 d1 migrations apply toodo-remote --remote`.

A Cron trigger (`*/15 * * * *`) ends relay uplinks of unlinked machines and suspended handles that could not
be ended at the time, deletes expired events, deletes the handles and audit rows of accounts deleted 90 days ago or
longer, and asks GitHub to redeliver webhooks that failed.

The account page connects GitHub by installing the App, lists the installations bound to the account
with the repositories they reach, and disconnects them. `GITHUB_APP_SLUG` in `wrangler.jsonc` names
the App whose install page it links.

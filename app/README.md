# app.toodo.dev

The `toodo-app` Cloudflare Worker serves the web app built for the relay: the same app a Toodo server serves, built
with `VITE_TOODO_RELAY=wss://relay.toodo.dev`, as static files. That app reaches a host through an end-to-end
encrypted session of `toodo-relay/1` ([`docs/relay.md`](../docs/relay.md), "The web app over the relay"), so the Worker
never sees a request, a response, or a token of a host.

It answers two kinds of hostname:

- `https://app.toodo.dev/#host=<hostId>`: the link names the host. The host's Settings > Machines & accounts > Remote
  access shows it while remote access is on.
- `https://<handle>.toodo.dev`: every handle's address, through the route `*.toodo.dev/*` (`src/worker.ts`). For each
  page the Worker asks toodo.dev's Worker (`SITE`) for the relay host id of the handle's primary machine
  (`GET /api/v1/handles/<handle>/host`) and names it in the page as `<meta name="toodo-relay-host">`, with
  `Cache-Control: no-store`. A handle whose hostname is off, or whose primary machine has not uplinked, gets a 404
  page. The primary machine's Settings shows this address and a QR code of it for a phone.

The zone needs a proxied wildcard record (`*` `AAAA` `100::`) for the handles' hostnames to resolve; see
[`docs/remote-access-service.md`](../docs/remote-access-service.md), Deployment.

## Build, test, and run locally

```sh
VITE_TOODO_RELAY=wss://relay.toodo.dev npx vite build
npm run test:app            # from the repository root
npx --yes wrangler@4 dev
```

## Deploy

The `App` workflow (`.github/workflows/app.yml`) builds and deploys on a push to `dev` that touches the web app, or
when dispatched, with the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` repository secrets. `wrangler deploy`
attaches the `app.toodo.dev` custom domain (`app` is a reserved handle on toodo.dev) and the `*.toodo.dev/*` route.
Deploy toodo.dev's Worker first: the route needs its `GET /api/v1/handles/<handle>/host`.

The app is built from `dev`, so it can be newer than a host's server.

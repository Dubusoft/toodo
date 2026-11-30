# app.toodo.dev

The `toodo-app` Cloudflare Worker serves the web app built for the relay: the same app a Toodo server serves, built
with `VITE_TOODO_RELAY=wss://relay.toodo.dev`, as static files. That app reaches a host through an end-to-end
encrypted session of `toodo-relay/1` ([`docs/relay.md`](../docs/relay.md), "The web app over the relay"), so the Worker
never sees a request, a response, or a token of a host.

The Worker has no code of its own: it serves the built files on the `app.toodo.dev` custom domain only.

A link `https://app.toodo.dev/#host=<hostId>` names the host. The host's Settings > Machines & accounts > Remote access
shows it and its QR code while remote access is on, `toodo remote status` prints it, and a sign-in on toodo.dev opens
the one of the account's primary machine.

## Build, test, and run locally

```sh
VITE_TOODO_RELAY=wss://relay.toodo.dev npx vite build
npx --yes wrangler@4 dev
```

## Deploy

The `App` workflow (`.github/workflows/app.yml`) builds and deploys on a push to `dev` that touches the web app, or
when dispatched, with the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` repository secrets. `wrangler deploy`
attaches the `app.toodo.dev` custom domain (`app` is a reserved handle on toodo.dev). A `*.toodo.dev/*` route or a
wildcard DNS record left from earlier deploys isn't removed by `wrangler deploy`; delete it by hand in Cloudflare.

The app is built from `dev`, so it can be newer than a host's server.

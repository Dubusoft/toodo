# app.toodo.dev

The `toodo-app` Cloudflare Worker serves the web app built for the relay: the same app a Toodo server serves, built
with `VITE_TOODO_RELAY=wss://relay.toodo.dev`, as static files and nothing else. That app reaches a host through an
end-to-end encrypted session of `toodo-relay/1` ([`docs/relay.md`](../docs/relay.md), "The web app over the
relay") instead of a tunnel, so the Worker never sees a request, a response, or a token of a host.

A browser opens it with a link that names the host, `https://app.toodo.dev/#host=<hostId>`; the host's Settings >
Machines & accounts > Remote access shows it, and a QR code of it for a phone, while remote access is on.

## Build and run locally

```sh
VITE_TOODO_RELAY=wss://relay.toodo.dev npx vite build
npx --yes wrangler@4 dev
```

## Deploy

The `App` workflow (`.github/workflows/app.yml`) builds and deploys on a push to `dev` that touches the web app, or
when dispatched, with the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` repository secrets. `wrangler deploy`
attaches the `app.toodo.dev` custom domain (`app` is a reserved handle on toodo.dev).

The app is built from `dev`, so it can be newer than a host's server; a host keeps serving its own build on its own
address.

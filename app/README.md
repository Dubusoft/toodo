# app.toodo.dev and dev.toodo.dev

The `toodo-app` Cloudflare Worker serves the web app built for the relay: the same app a Toodo server serves, built
with `VITE_TOODO_RELAY=wss://relay.toodo.dev`, as static files. That app reaches a host through an end-to-end
encrypted session of `toodo-relay/1` ([`docs/relay.md`](../docs/relay.md), "The web app over the relay"), so the Worker
never sees a request, a response, or a token of a host.

The Worker has no code of its own: it serves the built files on the `app.toodo.dev` custom domain only. Its `dev`
environment, the `toodo-app-dev` Worker, serves the same app on `dev.toodo.dev`.

| Host's channel | App | Deployed |
| --- | --- | --- |
| latest (`1.2.3`) | `https://app.toodo.dev` | by hand only |
| dev (`1.2.4-dev.5`) | `https://dev.toodo.dev` | on every push to `dev` that touches the web app |

A link `https://<app>/#host=<hostId>` names the host, at the app of its channel (`RELAY_APPS` in
[`src/lib/remote-access.ts`](../src/lib/remote-access.ts)). The host's Settings > Machines & accounts > Remote access
shows it and its QR code while remote access is on, `toodo remote status` prints it, and a sign-in on toodo.dev opens
the one of the account's primary machine: the host names its app to toodo.dev when it turns remote access on.

## Android App Links and iOS Universal Links

The Android and iOS apps (`mobile/android` and `mobile/ios`) handle links on both origins: the app takes the host
from its `#host=<hostId>` and reconnects. Android verifies that claim with
[`.well-known/assetlinks.json`](.well-known/assetlinks.json), which the `App` workflow copies into the built files
before it deploys. The file lists the SHA-256 fingerprints of the certificates the app is signed with: the upload
key's, for builds installed from the CI artifact, and Google Play's app signing key's, for builds installed from
Play.

iOS verifies the claim with `/.well-known/apple-app-site-association`, generated during deployment from the
`APPLE_TEAM_ID` repository secret and served as `application/json`. Its app ID is
`<APPLE_TEAM_ID>.com.dubusoft.toodo`, and its component claims every path for the app.

## Build, test, and run locally

```sh
VITE_TOODO_RELAY=wss://relay.toodo.dev npx vite build
npx --yes wrangler@4 dev
```

## Deploy

The `App` workflow (`.github/workflows/app.yml`) builds the app with the `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID` repository secrets. A push to `dev` that touches the web app deploys `dev.toodo.dev`
(`wrangler deploy --env dev`). `app.toodo.dev` is deployed only when the workflow is dispatched by hand with target
`production` (`gh workflow run app.yml --ref <branch> -f target=production`), from the branch it names; dispatching
with target `dev` redeploys `dev.toodo.dev`.

`wrangler deploy` attaches each custom domain (`app` and `dev` are reserved handles on toodo.dev). `dev.toodo.dev` also
has a zone route, which outranks the `*.toodo.dev/*` route or wildcard DNS record left from earlier deploys; `wrangler
deploy` doesn't remove those, so delete them by hand in Cloudflare.

The app on `dev.toodo.dev` is built from `dev`, so it can be newer than a dev host's server.

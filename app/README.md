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
[`src/lib/remote-access.ts`](../src/lib/remote-access.ts)). `toodo remote status` prints it while the relay is
online, and a sign-in on toodo.dev opens the one of the account's primary machine: the host names its app to toodo.dev
when its relay comes on, which it does by itself while the machine is signed in to toodo.dev.

## Search engines

The app's `index.html` carries `<meta name="robots" content="noindex">`, so search results show the home page,
`toodo.dev`, and not the app. The Worker answers every path that names no file with that page, on `app.toodo.dev`,
`dev.toodo.dev`, and any `<name>.toodo.dev` address that still reaches it. Don't block these addresses in a `robots.txt`: a crawler that
may not fetch the page never reads its `noindex`.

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

## Mobile update Worker

`updates/` is a second Worker, `toodo-app-updates`, the live-update endpoint of the mobile app's
`@capgo/capacitor-updater` plugin (never Capgo's cloud). It is routed on `app.toodo.dev/mobile-updates/*` only; a zone
route outranks the `toodo-app` custom domain, so the web app on the rest of the host is untouched and is still
deployed separately.

The Mobile bundle workflow (`.github/workflows/mobile-bundle.yml`) writes each channel's newest bundle under
`updates/dist/mobile-updates/<channel>/` (git-ignored): a `manifest.json` of `version`, `nativeVersion`, `file`,
`checksum`, and `sessionKey`, and the encrypted
`bundle-<sha>.zip`. The assets binding serves those files at `/mobile-updates/<channel>/...`. The Worker's code
answers only `POST /mobile-updates/check`: the channel is the request's `defaultChannel` (default `production`,
matching `^[a-z][a-z0-9-]{0,31}$`), `app_id` must be `com.dubusoft.toodo`, and it offers the channel's bundle
(`version`, `url`, `checksum`, `session_key`) only when the app's `version_build` equals the manifest's
`nativeVersion` and its `version_name` differs from the manifest's `version`. Every other case answers `200` with
`kind: "up_to_date"`, which the plugin treats as "no update" rather than an error. The `production` channel is
published on pushes to `main` and the `dev` channel on pushes to `dev`. A `dev` bundle's `nativeVersion` is
`mobile/package.json`'s version plus `-dev` (for example `1.0.1-dev`), and the test app built for the `dev` channel
carries the same `-dev` suffix in its version name, so a store app on `production` never matches a `dev` bundle.
The Worker's assets are replaced wholesale by each deploy, so the workflow downloads the other channel's published
manifest and bundle (`--keep`) and deploys them again with its own.

The bundle is signed: the Capgo CLI encrypts it with the private key of the `MOBILE_UPDATE_PRIVATE_KEY` repository
secret, and the app only applies a bundle that the public key in `mobile/capacitor.config.json` (`publicKey`)
verifies. Its `nativeVersion` (for `production`) is `mobile/package.json`'s version, which every store build that
changes native code bumps, so an app on an older native build never receives a bundle built for a newer one.
`mobile/native-version.json` records that version with a fingerprint of the native side (the tracked files of
`mobile/android` and `mobile/ios`, `mobile/capacitor.config.json`, and the app's `package.json` and lockfile without
their version). `npm run check-mobile-version` fails when either no longer matches, and the bundle script and the
`Android` and `iOS` workflows run that check first, so a native change without a new version publishes no bundle
and makes no store build. `npm run bump:mobile <major|minor|patch|X.Y.Z>` raises the version and records the new
native side; `node scripts/mobile-version.mjs --record` records it without a new version, a deliberate decision for
a native change that needs no new store build.

The web app calls `notifyAppReady()` once it has rendered. A bundle that does not within `appReadyTimeout` (10
seconds) is rolled back to the previous one and kept marked as failed (`autoDeleteFailed: false`): the Worker still
offers that version, but the plugin does not download a version it has seen fail, so a broken bundle is not applied
again on every launch. The next published version replaces it.

The Mobile bundle workflow deploys it after it writes the bundle (`wrangler deploy` in `app/updates/`). Test it with
`bun test ./app/updates`.

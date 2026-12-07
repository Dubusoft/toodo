# push.toodo.dev

The `toodo-push` Cloudflare Worker is the Dubusoft push gateway of `toodo-push/1`
([`src/lib/push-gateway/wire.ts`](../src/lib/push-gateway/wire.ts)): a Toodo server registers its native app devices'
APNs and FCM tokens here and sends them sealed notifications, which the gateway forwards to Apple or Google as they
are. Only Dubusoft holds the APNs key and the Firebase service account, so every server, self-hosted ones included,
pushes to the Toodo app through it. The gateway never sees what a notification says.

- `src/worker.ts`: routes (`/healthz`, `POST /v1/devices`, `DELETE /v1/devices/<handle>`, `POST /v1/push`), the
  per-server rate limit, and forwarding to the providers.
- `src/signature.ts`: the server signature every route needs: an Ed25519 key, a time within 120 s, a nonce, and a
  signature over `signedRequest(...)`. The server's id is derived from its key; there is no signup.
- `src/server.ts` and `src/store.ts`: `PushServer`, one SQLite Durable Object per server id with that server's
  devices (at most 50, one handle per platform and token), the nonces of the last 240 s (a reused nonce is
  refused), and the ids of messages delivered in the last 10 minutes (a repeat is answered `200` and not sent again).
- `src/apns.ts`: APNs with token authentication (an ES256 JWT, minted again every 50 minutes per isolate); a generic
  alert with `mutable-content` that the iOS Notification Service Extension replaces with the decrypted text.
- `src/fcm.ts`: FCM HTTP v1 with an OAuth 2.0 access token minted from the service account; data-only messages the
  Android app decrypts itself.
- `src/messages.ts`: validation of the request bodies.

APNs `410` (or `400` `BadDeviceToken`, `DeviceTokenNotForTopic`, `Unregistered`) and FCM `404 UNREGISTERED` (or
`400 INVALID_ARGUMENT` about the token) are answered `410 gone`, and the device is deleted. A provider's `429` is
answered `429 rate_limited`; any other provider failure is `502 provider` with the provider's reason. A platform whose
secrets are missing answers `503 unavailable`, for registration and push alike.

## Configuration

Secrets (`npx wrangler secret put <NAME>` in `push/`):

- `APNS_KEY_P8`: the APNs auth key, the `.p8` file's PEM as is.
- `APNS_KEY_ID`, `APNS_TEAM_ID`: the key's id and the Apple developer team id.
- `APNS_TOPIC`: the iOS app's bundle id.
- `FCM_SERVICE_ACCOUNT_JSON`: the Firebase project's service account JSON (`project_id`, `client_email`,
  `private_key`), with the Firebase Cloud Messaging API enabled.

`GET /healthz` says which platforms are configured. `SERVER_LIMIT` in `wrangler.jsonc` allows each server 300
requests a minute across all routes.

## Run locally

```sh
npm install
npx wrangler dev
bun test ./push   # from the repository root
```

`wrangler dev` sends over HTTP/1.1, which APNs refuses, so APNs delivery works only when deployed
(cloudflare/workerd#4841); FCM works locally.

## Deploy

The `Push gateway` workflow (`.github/workflows/push-gateway.yml`) deploys on a push to `dev` that touches `push/` or
the shared wire format, or when dispatched, with the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` repository
secrets. `wrangler deploy` attaches the `push.toodo.dev` custom domain and creates the `PushServer` class (migration
`v1`).

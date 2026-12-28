# Push Gateway and Native Push

The iOS and Android apps of Toodo receive native notifications; the server registers both kinds of device and sends
them notifications. Apple and Google deliver only to apps whose publisher holds the
APNs auth key or the Firebase service account, and those keys can't ship inside a self-hosted server. So every Toodo server sends native notifications
through one gateway that Dubusoft runs, `push.toodo.dev`. Servers never hold an APNs or FCM key, need no account, and
pay nothing. The gateway, in turn, never sees what a notification says.

Web Push needs none of this: browsers subscribe to the server directly (see
[Notifications](server.md#notifications)).

## Topology

```
toodo-server --signed HTTPS--> push.toodo.dev (Cloudflare Worker) --HTTP/2--> APNs --> iOS app (NSE opens it)
     ^                                     |
     | PUT /api/push/native                +-----HTTP v1--> FCM --> Android app (FirebaseMessagingService opens it)
     |
  the app (token + X25519 public key)
```

- The app gets a device token from APNs or FCM, makes an X25519 key pair, and registers the token and the public key
  with its own Toodo server (`PUT /api/push/native`).
- The server registers the token at the gateway (`POST /v1/devices`) and keeps the opaque handle it gets back, with
  the device's public key. The token itself stays only at the gateway.
- For each notification the server seals the alert to the device's key and posts the envelope for the handle
  (`POST /v1/push`). The gateway forwards the sealed bytes to APNs or FCM as they are.
- The app opens the envelope with its secret key and shows the alert.

The code:

- [`src/lib/push-gateway/wire.ts`](../src/lib/push-gateway/wire.ts): the wire contract both ends import (routes,
  bodies, signature, error codes).
- [`src/lib/push-gateway/envelope.ts`](../src/lib/push-gateway/envelope.ts): the sealed envelope format.
- [`push/`](../push/README.md): the gateway, the `toodo-push` Cloudflare Worker.
- [`server/src/push/gateway.ts`](../server/src/push/gateway.ts): the server's signed client of the gateway.
- [`server/src/http/push.ts`](../server/src/http/push.ts): the app's registration routes on the server.

## Server Identity and Request Signing

A server proves itself with its own Ed25519 key. There's no signup: the gateway derives the server's id from the key
on every request (`serverIdOf`, the same derivation as a relay host id), and a server can address only the handles it
registered itself.

The server creates the key on first use in the data directory's `push-gateway-key` file (mode `0600`, JSON
`{ "signSecret": "<base64url>" }`). A file that holds anything else is refused rather than replaced. Losing the file
orphans every handle the server registered, and the apps have to register again.

Every request carries four headers (`SignatureHeader`):

| Header | Value |
| --- | --- |
| `x-toodo-push-key` | The server's Ed25519 public key, base64url (32 bytes) |
| `x-toodo-push-time` | Unix seconds when the server signed |
| `x-toodo-push-nonce` | 16 random bytes, base64url, never reused within the allowed clock skew |
| `x-toodo-push-signature` | Ed25519 signature over `signedRequest(...)`, base64url (64 bytes) |

The signed message (`signedRequest`) is the UTF-8 string
`toodo-push/1\0<METHOD>\0<path>\0<time>\0<nonce>\0` followed by the SHA-256 of the body. A request whose time is more
than 120 seconds (`MAX_CLOCK_SKEW_SECONDS`) from the gateway's clock is refused, and so is a nonce the gateway has
seen in the last 240 seconds. The server follows no redirects from the gateway and gives each request 30 seconds.

## Routes

| Route | Body | Answer |
| --- | --- | --- |
| `GET /healthz` | none, unsigned | `{ ok, protocol, version, apns, fcm }`: whether each platform is configured |
| `POST /v1/devices` | `RegisterDevice`: `{ platform: "apns" \| "fcm", token, environment? }` | `RegisteredDevice`: `{ handle }` |
| `DELETE /v1/devices/<handle>` | none | `204` |
| `POST /v1/push` | `PushMessage`: `{ handle, id, urgency, ttl, collapse?, envelope }` | `200` `{}` |

- `token` is the APNs device token (hex) or the FCM registration token. `environment` is `production` (the default)
  or `sandbox`, for APNs only.
- Registering the same token again returns the same handle. Handles are 22 base64url characters (`HANDLE_PATTERN`),
  random and opaque. A server keeps at most 50 devices.
- In a push, `id` is unique per notification, and the gateway answers a repeat of an id it delivered in the last 10
  minutes with `200` without sending it again. `urgency` is `high` or `normal`, `ttl` is the seconds the provider may
  hold the message for an offline device, and `collapse` replaces an earlier notification with the same value on the
  device. `envelope` is the sealed alert, base64url, at most 2900 bytes (`MAX_ENVELOPE_BYTES`) before encoding, so the APNs payload stays within its 4096 bytes.
- Bodies over 8192 bytes are refused. Each server gets 300 requests a minute across all routes (`SERVER_LIMIT` in
  [`push/wrangler.jsonc`](../push/wrangler.jsonc)).

Any answer other than 2xx carries a `GatewayError` body, `{ error, message? }`:

| `error` | Status | Meaning |
| --- | --- | --- |
| `invalid` | 400 | A malformed body |
| `unauthorized` | 401 | Bad signature, time, or nonce |
| `not_found` | 404 | No such handle for this server, or no such route |
| `gone` | 410 | The provider no longer knows the token; the gateway deletes the device and the server forgets it |
| `rate_limited` | 429 | Too many requests from this server, or the provider answered 429 |
| `provider` | 502 | APNs or FCM failed, with the provider's reason |
| `unavailable` | 503 | The platform isn't configured at this gateway, for registration and push alike |

APNs `410`, or `400` with `BadDeviceToken`, `DeviceTokenNotForTopic`, or `Unregistered`, becomes `410 gone`. So does
FCM `404 UNREGISTERED`, or `400 INVALID_ARGUMENT` about the token.

## The Envelope

The envelope is fixed byte for byte as `toodo-push/1`, and the iOS Notification Service Extension and the Android
`FirebaseMessagingService` must open exactly this:

```
envelope = ephemeralPublic (32 bytes) || ciphertext || tag (16 bytes)
```

Sealing (on the server):

1. Make a fresh X25519 key pair for this envelope. Its public key is `ephemeralPublic`.
2. `shared = X25519(ephemeralSecret, devicePublic)`, the 32-byte RFC 7748 output. An all-zero result (a low-order
   device key) is refused.
3. `key (32 bytes) || iv (12 bytes) = HKDF-SHA256(ikm = shared, salt = ephemeralPublic || devicePublic,
   info = UTF-8 "toodo-push/1 envelope", length = 44)`.
4. `ciphertext || tag = AES-256-GCM(key, iv, plaintext)`, with no additional data and a 128-bit tag.

Opening (on the device), with the device's X25519 secret key:

1. Split off the first 32 bytes as `ephemeralPublic`. An envelope shorter than 48 bytes is invalid.
2. `shared = X25519(deviceSecret, ephemeralPublic)`, then the same HKDF, with `devicePublic` computed from the secret.
3. AES-256-GCM decryption, which fails on any changed byte.

The plaintext is the UTF-8 JSON of the notification, the same object the web app's service worker gets through Web
Push, or of the clear signal, which Web Push never carries. A notification to an iOS app may also have `settled`; for
both, see [Clearing Finished Decisions](#clearing-finished-decisions). Each envelope has its own ephemeral key, so a
key and iv are never reused.

How the envelope reaches the app:

- **APNs**: an alert push (`apns-push-type: alert`) whose payload is
  `{ "aps": { "alert": { "title": "Toodo", "body": "New notification" }, "mutable-content": 1, "sound": "default" }, "e": "<envelope>" }`.
  The Notification Service Extension decrypts `e` and replaces the alert's text. If the extension fails, the generic
  alert stays. `apns-priority` is `10` for `high` urgency and `5` otherwise, `apns-expiration` is now plus `ttl`, and
  `collapse` becomes `apns-collapse-id`.
- **FCM**: a data-only message with `data: { "e": "<envelope>" }`, which the app decrypts and handles itself.
  `android.priority` is `HIGH` or `NORMAL`, `android.ttl` is `ttl`, and `collapse` becomes `android.collapse_key`.

The collapse id tells the gateway nothing either: the server sends an HMAC of the notification's tag under a secret
derived from its gateway key, cut to 32 characters.

## Device Registration from the App

The app talks only to its own Toodo server, signed in as a device (a browser on the shared token gets `403`).

- `PUT /api/push/native` with `{ "platform": "apns" | "fcm", "token": "...", "environment"?: "production" | "sandbox",
  "publicKey": "<base64url>", "clears"?: boolean }` registers the token at the gateway and answers as
  `GET /api/push` does. `publicKey` is the device's 32-byte X25519
  public key; a low-order point is refused. `environment` applies to `apns` only. Tokens are 1 to 4096 characters
  without spaces. `clears` says that the app handles the clear signal; left out, it is `false`.
- `DELETE /api/push/native` forgets the registration and queues its handle for deletion at the gateway.
- `GET /api/push` shows the device's registration under `native`: its platform, `clears`, creation time, settings,
  and last failure, never its token or handle.

A device has either a Web Push subscription or an app registration. Saving one replaces the other. When the server
gives up a handle because notifications are turned off in the app, the device is revoked, signed in again or
superseded by a newer sign-in, or its registration is replaced, it queues the handle in its database
(`native_push_removals`) and deletes it at the gateway in the background. The request succeeds while the gateway is
unreachable. A failed removal stays queued and is retried at the next removal, at least hourly, and when the server
starts. Registering the same token again cancels its queued removal. While `TOODO_PUSH_GATEWAY=off`, removals stay
queued. Both native routes answer `404` while native notifications are off. A gateway refusal of the body becomes
an invalid-input error; anything else from the gateway is an external error.

## The iOS App

The iOS side lives in [`mobile/ios/App/`](../mobile/ios/App/). It has two targets: the app, `com.dubusoft.toodo`,
and a Notification Service Extension, `NotificationService` with bundle id `com.dubusoft.toodo.NotificationService`,
which the app embeds.

- [`NotificationService/NotificationService.swift`](../mobile/ios/App/NotificationService/NotificationService.swift)
  reads `e` from the push, opens it, and replaces the placeholder alert with the notification's title and body (the
  title falls back to "Toodo", the body to "Open Toodo to see what changed."). Its `tag` becomes the thread
  identifier, and `taskId`, `chat`, `channelId`, `threadId`, `stickyNoteId`, and `tag` are copied into the
  notification's user info. Before it shows the notification, it removes the delivered ones whose `tag` is listed in
  `settled` (see [Clearing on iOS](#clearing-on-ios)). If the envelope can't be opened, the generic alert from the
  gateway is shown as it is.
- [`Shared/PushEnvelope.swift`](../mobile/ios/App/Shared/PushEnvelope.swift), compiled into both targets, opens the
  envelope with CryptoKit and keeps the device key in the keychain (`PushKeyStore`). The extension only reads the
  key, and only the app creates it.
- [`App/PushKeyPlugin.swift`](../mobile/ios/App/App/PushKeyPlugin.swift) is the `ToodoPushKey` Capacitor plugin. Its
  `get()` creates the key on first call and answers `{ publicKey, environment }`, the public key as 32 bytes of
  unpadded base64url.

The key is a 32-byte raw X25519 private key, stored as a generic password with service `com.dubusoft.toodo.push` and
account `envelope-key`, readable `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`. It sits in the shared access
group `TEAMID.com.dubusoft.toodo.shared`, which both targets list in `keychain-access-groups` and name in the
`ToodoKeychainGroup` key of their `Info.plist`. App Groups aren't used. Since the key never leaves the device, a
restore to a new phone makes a new key, and until the first unlock after a reboot the extension can't read it, so
the generic alert shows.

Registration starts right after sign-in: while the OS notification permission is still undecided (read with the push
plugin's `checkPermissions()`, which doesn't ask), a device that isn't registered yet asks for it at once. The app also
checks once when it starts signed in, which covers devices signed in before it asked. An Android refusal
(`prompt-with-rationale`) also counts as decided. Nobody who already allowed or
refused notifications is asked again; Enable in Settings > Notifications starts the same registration by hand. Either
way it calls `ToodoPushKey.get()`, then asks for permission and gets the APNs token through the Capacitor push plugin, and finally sends `PUT /api/push/native` with the token, the
public key, and the environment ([`src/platform/capacitor.ts`](../src/platform/capacitor.ts),
[`src/web/push.ts`](../src/web/push.ts)). Disable sends `DELETE /api/push/native`. The Android app registers the same
way (see [The Android App](#the-android-app)). Tapping a notification doesn't open its task yet.

When the app starts signed in, or signs in, with permission already granted and a registration on the server, it
registers with the OS again, which iOS needs before the app can read its tray. It sends `PUT /api/push/native` again
only if the app now answers `clears` and the server's registration has `clears: false`. Otherwise the token is sent
only when push is turned on, after sign-in or with Enable.

The environment comes from the build configuration: Debug builds say `sandbox`, every other build `production`. The
`aps-environment` entitlement in the repository is `development`; distribution signing sets it to `production`.

To run it on a device, the Apple Developer account needs:

- Two explicit App IDs, `com.dubusoft.toodo` (Push Notifications and Associated Domains) and
  `com.dubusoft.toodo.NotificationService`. The extension needs no push capability.
- Keychain Sharing on both targets, with the groups `com.dubusoft.toodo` and `com.dubusoft.toodo.shared`.
- A provisioning profile for each App ID, both from the same team so the shared group matches. Automatic signing
  makes them once the team is set on both targets.

Delivery also needs the gateway's `APNS_*` secrets (see [Gateway Configuration](#gateway-configuration)).

## The Android App

The gateway sends FCM a data-only message, `data = { "e": "<envelope>" }`, with `android.priority` `HIGH` for
urgent alerts and `NORMAL` otherwise, so no notification is shown until the app's own code opens the envelope.

- [`ToodoMessagingService.java`](../mobile/android/app/src/main/java/com/dubusoft/toodo/ToodoMessagingService.java)
  replaces the push plugin's `FirebaseMessagingService` through a `tools:node="remove"` manifest entry. It opens `e`
  even when the app process isn't running, because FCM starts the service for data messages, and posts
  the notification on the channel `toodo`. A notification with the same tag replaces the earlier one. When the
  envelope can't be opened it posts a generic "Toodo" / "New notification". A clear signal is the exception: it
  cancels the notification with its tag, posts nothing, and doesn't reach the push plugin's listeners.
  The tap intent carries `google.message_id` and the carried notification keys (`taskId`, `chat`, `channelId`,
  `threadId`, `stickyNoteId`, `tag`), so the push plugin reports the tap as `pushNotificationActionPerformed`, also when the tap launched the app, and the web app opens the chat place or task
  it names (`listenForNativeOpen` in `src/web/push.ts`, the same on iOS). The carried keys are also set as string
  extras on the notification itself, so the push plugin's `getDeliveredNotifications()` returns them in `data`.
- [`PushEnvelope.java`](../mobile/android/app/src/main/java/com/dubusoft/toodo/PushEnvelope.java) opens the
  envelope. X25519 and HKDF come from Tink, since Android below API 31 has no XDH; AES-GCM comes from
  `javax.crypto`. A JVM test vector made with `src/lib/push-gateway/envelope.ts` covers it.
- [`PushKeyStore.java`](../mobile/android/app/src/main/java/com/dubusoft/toodo/PushKeyStore.java) keeps the device
  key, a 32-byte raw X25519 private key, encrypted under an Android Keystore AES key in the private preferences
  file `toodo_push_key`. The file is excluded from backup and device transfer, so a new phone makes a new key.
- [`PushKeyPlugin.java`](../mobile/android/app/src/main/java/com/dubusoft/toodo/PushKeyPlugin.java) is the
  `ToodoPushKey` Capacitor plugin: `get()` creates the key on first call and answers `{ publicKey, clears: true }`.
  The server rejects an `environment` for `fcm`, so registration sends
  `{ platform: "fcm", token, publicKey, clears: true }`.

Delivery uses the Firebase project `project-b2bc1fd7-a0aa-4a3e-ae3`. The `google-services.json` file is gitignored and is not committed;
CI writes it from the `GOOGLE_SERVICES_JSON` repository secret, while local builds copy it into
`mobile/android/app/`. The gateway's `FCM_SERVICE_ACCOUNT_JSON` secret comes from this project's service account.

### Clearing Read Chats from the Tray

When a chat channel or thread is read on a device, the web app takes that place's chat notifications out of that
device's tray (`Platform.clearChatNotifications`, matched by `readChatNotification` in
[`src/web/chat-notifications.ts`](../src/web/chat-notifications.ts)): those whose carried `channelId` and `threadId`
name the place and whose tag is `chat-<message id>` up to the message read, or the thread's `thread-<id>-awaiting`.
The apps list and remove them through the push plugin; on iOS that works only once push registered in the session,
and otherwise they stay. A browser closes them through the service worker's `getNotifications()`; the desktop app has
no service worker, so this closes nothing there. Reading a place clears only that device's tray. Notifications of
finished decisions leave other devices too (see [Clearing Finished Decisions](#clearing-finished-decisions)).

## Delivery

A native device gets the same notifications as a browser: the same settings (`PUT /api/push/settings`), the same
chat holds while another device is in use, the same retries after 1, 2, and 4 seconds when the gateway can't be reached
or answers 429 or 5xx, the same 30 second deadline per device and change, and the same last-failure record in the
settings. The `POST /api/push/test` test notification works for it too. Providers keep a message for an offline
device for a day (`TIME_TO_LIVE`).

When the gateway answers `404` or `410`, the server drops the registration, as it drops a Web Push subscription its
push service reports gone. The app then has to register again.

## Clearing Finished Decisions

A notification about a decision, an agent's question waiting on the person, leaves the tray once the decision is over:
answered on any device, cancelled, or closed by the agent. Other decisions' notifications stay. The server records the
tag of each such notification when it raises it
([`server/src/storage/decision-alerts.ts`](../server/src/storage/decision-alerts.ts)):

| Tag | The decision is over when |
| --- | --- |
| `chat-<message id>`, on a message with open choices or a form | It is answered or the agent closed it, or the message is gone |
| `chat-<message id>` of another message in a waiting thread, `thread-<id>-awaiting` | The thread no longer waits |
| `sticky-<id>-asking` | The note is no longer `asking` |

After every chat or sticky note change, the server finds the decisions that are now over and sends their clear signals.
A notification of such a decision that has not gone out yet, such as one held while another device is in use, is
dropped instead of sent.

### The Clear Signal

Each app registered with `clears: true`, which only the Android app says, gets the sealed JSON
`{ "clear": true, "tag": "<tag>" }`, whatever its notification settings and without waiting for a device in use. It
takes the same `POST /v1/push` as a notification, so the gateway can't tell them apart by content, and carries the
notification's collapse id. Its urgency is always `normal`, because Android lowers the priority of an app whose
high-priority pushes show nothing; a dozing device may therefore get it late. It shows and sounds nothing. Older
Android builds don't say `clears`, since they would show the signal as a notification.

### Clearing on iOS

An iPhone clears a finished decision with the next notification it gets, not at once. Every notification the server
delivers to an `apns` device, except the test notification, carries `"settled": ["<tag>", ...]` in its sealed JSON:
the tags of the decisions settled last, newest first, at most 20 (`SETTLED_TAGS` in
[`server/src/push/deliver.ts`](../server/src/push/deliver.ts)). A decision that still waits is never listed, also when
it was raised again under a tag settled before. The Notification Service Extension removes the delivered notifications
with those tags before it shows the new one. iOS runs the extension for every alert push, so this also works after the
app was force-quit.

The field is left out when nothing has settled, and when the envelope would be longer than `MAX_ENVELOPE_BYTES` with
it, so it never costs a notification. App versions without support ignore it. Android apps and browsers never get it.

The server doesn't send iOS a signal of its own when a decision ends:

- A background push isn't reliable: Apple may defer or drop it, and it doesn't launch an app the user force-quit.
- An alert push always shows something. An extension may show nothing only with Apple's
  `com.apple.developer.usernotifications.filtering` entitlement, which Apple grants on request and the app doesn't
  have.

### Checking while the App Is Open

The app also asks. On start and sign-in, when it comes back to the foreground, and on each chat or sticky note change,
it sends the decision tags its tray shows to `POST /api/push/settled` with `{ "tags": [...] }` and removes those the
answer `{ "tags": [...] }` lists as over. A request takes at most 200 tags of at most 64 characters. Tags the server
never recorded are left out, as are those it settled more than 30 days ago once it has pruned them. Any signed-in
caller may ask.

This is the only way browsers clear: Web Push subscriptions never get the clear signal, because Safari ends
subscriptions whose pushes show nothing. On iOS it clears what no later notification has cleared yet.

The desktop app runs the same check, but it has no service worker to list notifications through, so it removes none.

## Gateway Configuration

The gateway's credentials are Worker secrets, set from `push/`:

```sh
npx wrangler secret put APNS_KEY_P8        # the .p8 file's PEM as is
npx wrangler secret put APNS_KEY_ID        # the key's id
npx wrangler secret put APNS_TEAM_ID       # the Apple developer team id
npx wrangler secret put APNS_TOPIC         # the iOS app's bundle id
npx wrangler secret put FCM_SERVICE_ACCOUNT_JSON  # project_id, client_email, private_key; FCM API enabled
```

A platform with any of its secrets missing answers `503 unavailable`. `GET https://push.toodo.dev/healthz` reports
`apns` and `fcm` as `true` once each is configured; both are at `push.toodo.dev`. Its APNs key covers the sandbox and
production environments, since the gateway sends to both with one key.

An iPhone whose registration was refused with `503` doesn't register again by itself once notifications are allowed:
turn on Receive notifications on this device in Settings > Notifications.

## Server Configuration

`TOODO_PUSH_GATEWAY` picks the gateway (`DEFAULT_PUSH_GATEWAY`, `https://push.toodo.dev`, by default). It must be an
HTTPS origin, or HTTP to `localhost`, `127.0.0.1`, or `[::1]` for local runs, with no credentials, path, query, or
fragment. `off` turns native notifications off: the native routes answer `404` and native devices get nothing. Web
Push is unaffected either way.

## Deployment

The `Push gateway` workflow ([`.github/workflows/push-gateway.yml`](../.github/workflows/push-gateway.yml)) deploys
on a push to `dev` that touches `push/`, `src/lib/push-gateway/`, `src/lib/relay/wire.ts`, or the workflow itself,
and when dispatched by hand. It runs `npx wrangler deploy` with the `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID` repository secrets, which attaches the `push.toodo.dev` custom domain and creates the
`PushServer` Durable Object class (migration `v1`). Run locally and test as [`push/README.md`](../push/README.md)
describes.

## Cloudflare Workers and APNs HTTP/2

APNs speaks only HTTP/2, so whether a Worker can reach it decided whether the gateway could be a Worker at all. It
was measured on 2026-12-03 with a throwaway Worker deployed to workers.dev. An unauthenticated `POST /3/device/...`
to both `api.sandbox.push.apple.com` and `api.push.apple.com` came back `403` with
`{"reason":"MissingProviderToken"}` and an `apns-id` header. That means the HTTP/2 exchange completed and APNs got as
far as its auth check: **a deployed Worker reaches APNs over HTTP/2**, and no VM is needed.

The same run minted an FCM OAuth 2.0 token inside the Worker (RS256 through WebCrypto) and reached FCM HTTP v1; the
send was refused only because that project had the FCM API disabled.

Local `wrangler dev` doesn't negotiate HTTP/2 upstream (cloudflare/workerd#4841), so APNs delivery works only when
deployed. FCM HTTP v1 also takes HTTP/1.1, so it isn't affected (not measured locally).

`push.toodo.dev` was measured with its APNs key on 2026-12-28: a push to a made-up token came back
`400 BadDeviceToken` from both environments, while APNs answers a bad provider token `403 InvalidProviderToken`. So
APNs accepts the gateway's key. A push arriving on an iPhone hasn't been measured.

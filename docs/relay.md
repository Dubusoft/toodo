# Relay protocol (`toodo-relay/1`)

`relay.toodo.dev` connects clients to a Toodo host that sits behind NAT or a firewall, without an open
port on the host. The host dials out once and keeps that **uplink** open; each client opens a **session** to the host
through the relay. Every session is encrypted end to end between the client and the host with the
[Noise Protocol Framework](https://noiseprotocol.org/noise.html): the relay passes ciphertext on and never sees a
request, a response, or a token.

The relay is for remote paths. A Toodo server used on its own machine or its LAN through its own address never talks
to it and needs no toodo.dev account; the app of `app.toodo.dev` or a native shell can also reach a host on the same
machine or LAN straight through the host's direct listener, which speaks the same protocol (see "Direct connections
on the LAN" below). A server takes remote paths through the relay once it is linked to a toodo.dev account with
remote access (Settings > Account & devices, or `toodo remote connect`); turning
remote access off takes the uplink down.

The code:

| Part | Where |
| --- | --- |
| Wire format, limits, close codes | `src/lib/relay/wire.ts` |
| Noise handshake (`Noise_NX_25519_ChaChaPoly_SHA256` on @noble) | `src/lib/relay/noise.ts` |
| Sessions: handshake, host check, window, HTTP streams; the client (`connectSession`) | `src/lib/relay/session.ts` |
| The relay: a Cloudflare Worker with one Durable Object per host | `relay/` |
| The host's uplink and the forwarding to the core | `host/src/relay/uplink.ts` |
| The link check on toodo.dev | `POST /api/v1/relay/host` in `site/src/worker.ts` |
| The host's direct listener: client sessions from loopback and the LAN | `host/src/relay/direct.ts` |
| A measuring client | `host/src/relay/probe.ts` |
| The web app over the relay (`activeServer` of a `VITE_TOODO_RELAY` build) | `src/web/server.ts` |
| `app.toodo.dev`, which serves that build | `app/` |

## Identities

A host has one long-lived **Ed25519 key**, made on first start and kept in the data directory's
`relay-identity.json` (mode `0600`). Its **host id** is the lowercase, unpadded base32 of the first 16 bytes of the
SHA-256 of the Ed25519 public key: 26 characters, the address clients dial. The host id is not a secret; knowing it
lets a client reach the host's sign-in, nothing more.

Each time the host starts it makes a fresh X25519 **Noise static key** and signs it with the Ed25519 key:

```
staticSignature = Ed25519.sign("toodo-relay/1 static\0" || hostId || "\0" || noiseStaticPublic)
```

A client that knows the host id therefore needs no other key material: the handshake gives it the static key, the
signature, and the Ed25519 public key, and it checks that the public key hashes to the host id it dialed.

Rotating the Ed25519 key (deleting `relay-identity.json`) gives the host a new host id; clients must learn the new
one. The Noise static key rotates on every restart without any client noticing.

## Relay

The relay serves:

- `GET /healthz`: `{"ok": true, "protocol": "toodo-relay/1", "version": "<relay version>"}`.
- `GET /v1/host/<hostId>`: a WebSocket upgrade for the host's uplink.
- `GET /v1/client/<hostId>`: a WebSocket upgrade for one client session.

Each host id is served by one Durable Object, which holds the uplink and its sessions on the WebSocket Hibernation
API, so a host whose sessions are idle costs no duration.

### Uplink

1. The relay sends a 32-byte random challenge as the uplink's first binary message.
2. The host answers with one binary message: its Ed25519 public key (32 bytes), its signature over
   `"toodo-relay/1 uplink\0" || relayOrigin || "\0" || hostId || "\0" || challenge` (64 bytes), and its toodo.dev
   machine token (UTF-8, the rest of the message). `relayOrigin` is `wss://relay.toodo.dev` (the scheme and host the
   uplink dialed), so a signature made for one relay does not open an uplink at another.
3. The relay checks that the key hashes to the host id and that the signature verifies, then asks toodo.dev whether
   the machine token is linked to an active handle (`POST https://toodo.dev/api/v1/relay/host` with the token as a
   bearer and `{"hostId"}` as the body, over a service binding). It closes the uplink with `4403` for a failed
   proof and `4401` for a token that is not linked or a suspended handle.
4. Otherwise it sends READY and the uplink is online. A newer uplink for the same host id replaces the older one,
   which is closed with `4409`, and the older uplink's sessions end.
5. When the machine is unlinked, its account deleted, or its handle suspended, toodo.dev calls `unlink` on the host's
   Durable Object with the SHA-256 digest of the machine's token, over a Durable Object binding. The relay keeps that
   digest, never the token, with the uplink; it closes the uplink with `4401` when the digests match, and the uplink's sessions end with
   `4404`. An uplink of another token stays. toodo.dev keeps an unlink the relay did not confirm and repeats it every
   15 minutes.

After READY every uplink message is a binary frame:

```
[type u8][session u32 BE][payload]
```

| Type | Name | Direction | Payload |
| --- | --- | --- | --- |
| 1 | OPEN | relay to host | the client's address as the relay saw it (UTF-8), possibly empty |
| 2 | DATA | both | one message of the session's client WebSocket |
| 3 | CLOSE | both | close code (u16 BE), then an optional UTF-8 reason |
| 4 | ACK | both | total DATA bytes the sender has received on the session so far (u64 BE) |
| 5 | READY | relay to host, session 0 | the handle the host is linked to (UTF-8) |

The host sends the text message `ping` every 30 seconds; the relay answers `pong` without waking the Durable Object.

### Client sessions

A client opens `GET /v1/client/<hostId>`. The relay refuses with `4404` while the host has no uplink and `4429` past
64 sessions; otherwise it accepts the socket, numbers the session, and sends OPEN on the uplink. From then on:

- each binary message of the client is one DATA frame to the host, and each DATA frame of the host is one binary
  message to the client;
- the client acknowledges what it received with the text message `a:<total>` (a decimal integer), which the relay
  passes to the host as ACK; the host's ACK reaches the client as `a:<total>`;
- `ping` is answered with `pong`;
- the end of either side is passed to the other: a client close becomes CLOSE on the uplink with its code, a CLOSE
  from the host closes the client's socket with the host's code.

### Window and backpressure

Each direction of a session may have at most 256 KiB of DATA in flight: bytes sent and not yet acknowledged by the
receiver. Senders wait for acks before passing the window, and receivers acknowledge each time 128 KiB arrived that
they had not acknowledged. The relay counts the same bytes and the same acks, and closes a session that passes the
window with `4413`. Every message is at most 65535 bytes, the largest Noise message (`4413` again past it). Before
the host's first DATA on a session, the client may send at most 4 KiB.

The window bounds what the relay buffers for one session; together with the 64-session limit it bounds what one host
can make the relay hold.

### Limits and close codes

| Limit | Value |
| --- | --- |
| WebSocket upgrades per source address (IPv4 address or IPv6 /64) | 60 per minute, uplinks and sessions alike |
| Sessions per host | 64 |
| Uplink authentication | 10 s |
| A session the host has not answered | 10 s |
| Idle socket (no message and no `ping`) | 90 s |

| Code | Meaning |
| --- | --- |
| 1000 | normal close |
| 4400 | protocol error |
| 4401 | the host is not linked to an active toodo.dev account, was unlinked from it, or the account was suspended |
| 4403 | the host failed its key proof, or a client's host failed its identity check |
| 4404 | the host is offline |
| 4408 | timed out (idle, authentication, or a session the host did not answer) |
| 4409 | the uplink was replaced by a newer one of the same host |
| 4413 | a message too big, or a window passed |
| 4429 | rate limited, or too many sessions |

## Sessions

Inside a session the client and the host run `Noise_NX_25519_ChaChaPoly_SHA256` with the prologue
`"toodo-relay/1\0" || hostId`:

```
-> e
<- e, ee, s, es
```

The client's first message is its ephemeral key (32 bytes). The host answers with its ephemeral key, its encrypted
Noise static key, and an encrypted payload of its Ed25519 public key (32 bytes) followed by `staticSignature` (64
bytes). The client accepts the host only when the Ed25519 key hashes to the host id it dialed and the signature
covers the static key the handshake authenticated; otherwise it closes the session with `4403`. Both sides then
split the keys, and every further DATA message is one Noise transport message (counter nonces, so the relay's
ordered delivery is required; a message that fails to decrypt ends the session).

The client is anonymous at this layer. It signs in to the host inside the encrypted channel exactly as it would over
a direct connection: with its device token or the web token in `Authorization`. The host serves relayed requests on
its remote port on loopback, where no request counts as local, with the client address the relay saw as
`CF-Connecting-IP`, so the sign-in rules of a remote request and the lockout of wrong tokens apply unchanged.

A reconnect is a new session with a new handshake; nothing of an earlier session is resumed.

### Streams

Each transport message carries one frame:

```
[type u8][stream u32 BE][payload]
```

| Type | Name | Direction | Payload |
| --- | --- | --- | --- |
| 1 | REQUEST | client to host | JSON `{"method", "path", "headers": [[name, value], ...]}`; `path` starts with `/` |
| 2 | RESPONSE | host to client | JSON `{"status", "headers": [[name, value], ...]}` |
| 3 | BODY | both | a chunk of the stream's body, at most 65514 bytes |
| 4 | END | both | the sender's body is complete |
| 5 | RESET | both | the stream is abandoned; a UTF-8 reason |

The client numbers its streams from 1 and keeps at most 100 open. A request without a body (GET, HEAD) is complete
with its REQUEST; any other request sends its body as BODY frames and END. The host answers with RESPONSE, BODY
frames as the response is written, and END, so a server-sent event stream arrives event by event. Bodies pass as the
host's server wrote them, compressed or not. A client that stops reading a response sends RESET, which aborts the
request on the host. Frames are acknowledged as they arrive, so neither side lets more than 4 MiB of one body wait
unread: past that it resets the stream.

### Web Push

Web Push does not travel over the relay. The host sends notifications to the browser's push service directly, as it
always does; a phone only registers its subscription with the host, which is an ordinary request through a session.

## The web app over the relay

`https://app.toodo.dev` serves the web app built with `VITE_TOODO_RELAY=wss://relay.toodo.dev` (`app/`), the same app a
server serves, for hosts of the latest channel; `https://dev.toodo.dev` serves the same build of `dev` for hosts of the
dev channel, and everything below holds for it alike. Its every request (commands, the event stream, devices, push subscriptions) goes through one session
to the host instead of to the page's own origin: the session opens on the first request and again after it closed,
a host that cannot be reached counts as a network failure (the offline screen and its probes work as they do
against a server), and the event stream arrives event by event as on a direct connection. The browser signs in to
the host by command inside the session, as anywhere else (`server/src/http/sign-in.ts`), and keeps its device token in
`app.toodo.dev`'s local storage under the host's id; the token never reaches the relay or the Worker.

The app learns the host from its link, `#host=<hostId>`, and keeps it. The relay stays on by itself while the host is
signed in to toodo.dev, and signing in with that account on toodo.dev or in an app opens
`https://app.toodo.dev/#host=<hostId>`: the device reaches the host from anywhere, the host id in the link is the one its identity check pins,
and the device signs in with the command its screen shows. A build without a host offers the
toodo.dev account sign-in and starts nothing else; the browser build shows a sign-in link, and
the native shells open sign-in in the system browser. The Capacitor shell (`mobile/`, whose
`build:web` sets `VITE_TOODO_RELAY`) bundles this build: a link the OS
opens it with (`https://app.toodo.dev/#host=<hostId>` or `toodo://...#host=<hostId>`) reloads it with the link's hash,
and going to the background closes its session, so the first request after it returns opens a new one. The Tauri
desktop shell bundles it too and follows `toodo://...#host=<hostId>` links the same way. Both shells sign in with
toodo.dev in the system browser (on mobile, the in-app browser sheet, which closes when the link comes back), which hands
the grant back as `toodo://open#host=<hostId>&grant=<grant>` ([`desktop.md`](desktop.md#account-sign-in)).

`toodo remote status` prints the same link. A sign-in on toodo.dev, and toodo.dev's `/` for a signed-in account, open
the link of the account's primary machine while remote access is on there and that machine has uplinked
([`remote-access-service.md`](remote-access-service.md)). The `toodo-app` and `toodo-app-dev` Workers only serve the built
files on `app.toodo.dev` and `dev.toodo.dev`.

Requests inside a session carry only the headers the app sets: no `Origin`, no cookies. The host serves them on its
remote port as remote requests, so they need nothing of the page's origin. A service worker on `app.toodo.dev`
caches the app and shows the host's pushes; a notification opens the app there.

Nothing but the relay carries a request to a host: there is no tunnel, and the Workers never see a request, a
response, or a token of a host. Chat apps that call `/mcp` over plain HTTPS need the server's own public address
(`TOODO_PUBLIC_URL`, see [`server.md`](server.md)); `app.toodo.dev` does not serve `/mcp`.

## Direct connections on the LAN

While remote access is on, the host also serves a direct listener (`host/src/relay/direct.ts`) on `TOODO_DIRECT`
(`0.0.0.0:47618` when unset, `host:port` or `[v6]:port` to move it, `off` to never serve one). It speaks the client
side of the relay protocol itself: a client opens `GET /v1/client/<hostId>` on it, and binary messages, `a:<total>`
acks, and `ping`/`pong` work as in "Client sessions" and "Window and backpressure". So `connectSession` reaches it
unchanged with `ws://<address>:47618` in place of the relay. The session, its Noise NX handshake, and the host-id
check are the same as through the relay, and the listener answers with the uplink's own static key, so the client
pins the same host id either way. Each request still goes to the core's remote port as a remote request, with the
same sign-in rules. Only peers on loopback or a private network are accepted; anyone else gets a `403` and goes
through the relay. A port the host can't bind is reported, not fatal: the host keeps running with the relay alone.

`GET /api/host`, behind the sign-in, reports the listener as `direct`: `{ "state": "on", "listen": "<host:port>",
"endpoints": [...] }`, `{ "state": "off" }`, or `{ "state": "failed", "error": "<message>" }`. Each endpoint is a
base URL with no path, such as `ws://127.0.0.1:47618` or `ws://192.168.1.5:47618`, read anew each time so an address
the machine gained or lost shows at once. The app asks for it in the background once a session is open and it's
signed in, and keeps the endpoints in local storage per host (forgetting them when the listener is off). The next
session tries every kept endpoint at once and the relay after a one second head start, or at once when every direct
attempt failed; the first session to open wins and the others are closed. A host out of reach costs a second at
most.

The app uses only loopback and private-network endpoints (IPv4 literals) and ignores any other. An https page dials
only loopback endpoints: a browser treats a `ws:` socket to any other address from an https page as mixed content and
marks the page "Not secure", so `app.toodo.dev` in a browser reaches a host on its own machine directly and goes
through the relay everywhere else.
The desktop shell and the Android app reach LAN addresses too: the Android app allows mixed content and cleartext
traffic for this, except to `toodo.dev` and its subdomains.

## Running it

- The host: `TOODO_RELAY` names the relay (`wss://relay.toodo.dev` when unset, `off` to never dial one). The uplink
  runs while remote access is on. `GET /api/host` reports it as `relay`: `off`, `connecting`, `online` (with the
  handle and the open sessions), or `offline` (with the last close and when it dials again). The host logs
  `HOST_RELAY_ONLINE` and `HOST_RELAY_OFFLINE` lines, and dials again after a drop with a backoff from 1 s to a
  minute (5 minutes after `4401` or `4403`, or at once when remote access comes back on). `TOODO_DIRECT` sets the
  direct listener (see "Direct connections on the LAN"), which logs `HOST_DIRECT_ON` with its endpoints or
  `HOST_DIRECT_FAILED`.
- The relay: see [`relay/README.md`](../relay/README.md) for configuration, local runs, and deployment.
- Dori's runner link: a worker runner that the supervisor cannot reach on a private address links itself to the
  owner's account and uplinks under its own host id, and the supervisor dials it through a session; see "Relay link"
  in [`runner-protocol.md`](../dori/skills/dori-mode/references/runner-protocol.md). One account links any number of
  machines, each with its own host id (`GET /api/v1/relay/machines` on toodo.dev lists them for a machine of the
  account). A runner added by a pasted command on a host signed in to toodo.dev links itself with a link code the host
  got (`POST /api/v1/relay/link-code`) and serves both its private address and the relay; the supervisor takes the
  private address first and the relay when that does not answer.

### Measuring a host

```sh
bun host/src/relay/probe.ts <hostId> --relay wss://relay.toodo.dev --path /api/devices --token-file <device-token-file> --rounds 3
```

prints one JSON line per connection: `sessionMs` (WebSocket and handshake), `requestMs` (the first request through
the session), and the status; the second connection of each round is the reconnect after the first is dropped.
`--token-file` sends a token from a file as `Authorization` for paths that need one. To measure a direct endpoint, name
it as the relay:

```sh
bun host/src/relay/probe.ts <hostId> --relay ws://<lan address>:47618 --path /api/devices --token-file <device-token-file> --rounds 3
```

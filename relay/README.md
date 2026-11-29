# relay.toodo.dev

The `toodo-relay` Cloudflare Worker is a relay for machine-to-machine links that follows
Doriterm's public relay contract ([`docs/transport.md`](https://github.com/sisyphuslabs/doriterm/blob/dev/docs/transport.md),
sections Relay, Relay passes, Relay text messages and Standing in for the relay). A host
switches to it with `doriface-host --relay wss://relay.toodo.dev`; clients reach the host
through the relay its pairing link names. Every session is Noise end to end: the relay
splices ciphertext and never decrypts, logs, or keeps a payload.

- `src/worker.ts`: routes (`/healthz`, `/v1/host/<hostId>`, `/v1/client/<hostId>`,
  `/v1/pair/<slot>`), the per-source and per-key upgrade limits, and relay pass proofs.
- `src/host.ts`: `HostRelay`, one Durable Object per hostId on the WebSocket Hibernation
  API: the uplink's Ed25519 challenge, the session multiplexing, admission caps, pending
  eviction, backpressure and credit, keepalive reaping, and the pairing slot's session
  budget. Socket state lives in the sockets' attachments, so it survives hibernation.
- `src/slot.ts`: `PairSlot`, one Durable Object per typed-code slot: which host holds it,
  and its lookup budget.
- `src/pass.ts`: relay passes (HMAC-SHA256, 30 days), the proofs hosts present with them,
  and `PassKeyStore`, the Durable Object that makes and keeps the relay's own pass key.

## Configuration

- `PASS_KEYS` (secret): `kid:base64url-key` entries separated by commas, each key at least
  32 bytes; a lone key without a kid is kid 1. The first signs new passes; every listed key is accepted, so a key is rotated
  by putting the new one first and dropping the old one 30 days later. Without it the
  relay signs with a key `PassKeyStore` makes on first use and keeps, so passes are on in
  every deployment and in `wrangler dev`.
- The `--var` overrides the contract lists for stand-ins: `PENDING_TIMEOUT_MS`,
  `IDLE_TIMEOUT_MS`, `AUTH_TIMEOUT_MS`, `PASS_TTL_S`, `PROOF_WINDOW_S`, `PASS_REQUEST_S`,
  and `PASS_KEYS_UNAVAILABLE`.
- `CONNECT_LIMIT`, `KEY_LIMIT` and `PAIR_LIMIT` in `wrangler.jsonc` are the contract's 60
  upgrades per source, 60 proven upgrades per host key, and 20 slot lookups per source,
  each per minute.

## Run locally

```sh
npm install
npx wrangler dev
```

## Conformance

Doriterm's relay suites in `tests/relay` start a relay under `wrangler dev` from
`DORIFACE_RELAY_DIR`. From a Doriterm checkout with `bun install` done, and this
directory installed as above:

```sh
DORIFACE_RELAY_DIR=<toodo checkout>/relay bun test --path-ignore-patterns '.relay/**' ./tests/relay
```

## Deploy

The `Relay` workflow (`.github/workflows/relay.yml`) deploys on a push to `dev` that
touches `relay/`, or when dispatched, with the `CLOUDFLARE_API_TOKEN` and
`CLOUDFLARE_ACCOUNT_ID` repository secrets. `wrangler deploy` attaches the
`relay.toodo.dev` custom domain. `npx wrangler secret put PASS_KEYS` sets keys of your
own in place of the stored one. The relay runs on the Workers Paid plan, whose limits a relay
with steady traffic stays within, unlike the free plan's daily ones; keep the account's usage
notifications on for Workers and Durable Objects so a relay whose objects
stop hibernating shows up before the bill does.

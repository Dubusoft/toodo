# relay.toodo.dev

The `toodo-relay` Cloudflare Worker is the relay of Toodo's relay protocol, `toodo-relay/1`
([`docs/relay.md`](../docs/relay.md)): a Toodo host dials out to it once, and clients reach the host through it
with sessions encrypted end to end (Noise NX). The relay passes ciphertext on and never decrypts, logs, or keeps a
payload.

- `src/worker.ts`: routes (`/healthz`, `/v1/host/<hostId>`, `/v1/client/<hostId>`) and the per-source upgrade
  limit.
- `src/host.ts`: `HostRelay`, one Durable Object per host id on the WebSocket Hibernation API: the uplink's key
  proof and its toodo.dev link check, the sessions, their windows, and the timeouts. Socket state lives in the
  sockets' attachments, so it survives hibernation. `unlink(tokenHash)`, which toodo.dev's Worker calls through its
  `HOSTS` binding, ends the uplink a machine token authenticated once that machine is unlinked.
- The wire format and limits are shared with the host and clients in `src/lib/relay/wire.ts`.

## Configuration

- `SITE` (service binding to `toodo-dev`): the link check. An uplink is admitted only when toodo.dev says its
  machine token is linked to an active handle.
- `LINK_CHECK=off` (a `--var` for local runs only): admits every host that proves its key.
- `PENDING_TIMEOUT_MS`, `IDLE_TIMEOUT_MS`, `AUTH_TIMEOUT_MS`: `--var` overrides of the 10 s, 90 s and 10 s
  timeouts.
- `CONNECT_LIMIT` in `wrangler.jsonc`: 60 upgrades per source address per minute.

## Run locally

```sh
npm install
npx wrangler dev --local-upstream 127.0.0.1:8787 --var LINK_CHECK:off
```

`--local-upstream` keeps the URL the Worker sees at the address hosts dial, which their uplink signature covers;
without it the Worker sees `relay.toodo.dev` and refuses every local uplink with `4403`. Point a host at it with
`TOODO_RELAY=ws://127.0.0.1:8787` and measure it with `bun host/src/relay/probe.ts` (see `docs/relay.md`).

## Deploy

The `Relay` workflow (`.github/workflows/relay.yml`) deploys on a push to `dev` that touches `relay/` or the shared
wire format, or when dispatched, with the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` repository secrets.
`wrangler deploy` attaches the `relay.toodo.dev` custom domain. Migration `v3` removes the Durable Object classes of
the relay this one replaced.

The relay runs on the Workers Paid plan. A host whose sessions are idle costs nothing while its object hibernates;
keep the account's usage notifications on for Workers and Durable Objects so a relay whose objects stop hibernating
shows up before the bill does.

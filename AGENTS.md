# AGENTS.md

Guidance for AI coding agents (and humans) working in this repository.

## Language Policy (mandatory)

| Artifact | Language |
| --- | --- |
| Documentation (`README.md`, `docs/`, `AGENTS.md`, ADRs) | English |
| Code, identifiers, code comments, docstrings | English |
| Commit messages, branch names, PR titles and descriptions | English |
| Log messages, error messages, CLI/UI strings in source | English |
| Test names and test fixtures | English |
| Replies to the user in chat/conversation | **Korean** |

Rules:

- Everything written into the repository is English. No Korean text in tracked files,
  except for user-facing localization resources: the web app's Korean catalog in
  `src/locales/ko/` and the `ko` texts of the stores' release notes in `mobile/release-notes/`.
- Exception for `dori/`: text Dori writes for its owner stays in that owner's language and
  counts as a localization resource. This covers the Korean report and message templates
  and the strings Dori sends to the owner, plus the translated READMEs
  (`dori/README.ko.md`, `dori/README.ja.md`, `dori/README.zh-CN.md`). Everything else in
  `dori/` (comments, identifiers, test names, log and error messages) follows the rules
  above; Korean that predates the move into this repository is being translated.
- Only conversational responses to the user are written in Korean. When quoting code,
  paths, commands, or identifiers in a Korean reply, keep them verbatim in English.
- If the user writes a requirement in Korean, translate it into English before recording
  it in docs, comments, task descriptions, or commit messages.

## Project Summary

Toodo is a task tracker for planned work, used by people and coding agents. It keeps two
things:

1. **Task dependencies (DAG)**: tasks grouped in **workspaces**, `depends_on` edges,
   related links, and readiness: a planned task is ready once every task it depends on
   is done. The timeline and plan views show them.
2. **Work memory**: each task's description, progress, decision, and blocker notes, its
   completion note, its references (`refs` such as `lane:<key>` or `pr:<url>`), and its
   status history with the reason recorded for each start, pause, and completion.

Dori (`dori/`) is Toodo's executor and the agent the chat names by default: it creates
worktrees, runs coding agents, and opens pull requests, then records the result through
MCP: `start_task`, notes, `update_task` with status `in_review`, then `complete_task` or
`conclude_task`. A lane's own status changes move its task too: a done claim sets
`in_review` with `pr:` refs, a pause or resume of the lane pauses or resumes the task, and
a not-done objection, or an owner's message to the lane, returns it to `in_progress`. A
person or another agent records work the same way, through MCP or the web app. The Toodo
server itself runs no git, gh, ssh, herdr, tmux, or agent CLI.

Toodo doubles as the record for a year-end performance report: every task status change
is timestamped and kept as history (planned, started, in review, completed), and the
task DAG is shown on a time axis rather than as a free-form graph.

See [`docs/architecture.md`](docs/architecture.md) for the domain model and
[`docs/workflow.md`](docs/workflow.md) for the task lifecycle.

## Platform and Stack

- **Target**: `toodo-server` on Linux, used through the web app (PWA) it serves to
  browsers on any device; see `docs/server.md`. Native shells (Tauri 2 desktop, Capacitor
  mobile) load the same bundled build (`npm run build:shell`) through `src/platform/`. The
  Capacitor 8.6 mobile shell lives in `mobile/` and the Tauri 2 desktop shell in `desktop/`
  (`docs/desktop.md`; see below). The server already registers the mobile apps' devices and
  sends them notifications through the push gateway (`docs/push-gateway.md`).
- **Prerequisite**: none beyond the server itself, which calls no other program. Dori is
  part of every install: `toodo init` sets it up with the server (`host/src/dori-install.ts`).
- **Backend**: TypeScript on Bun (`server/`): commands over HTTP, events over server-sent
  events, MCP, and Web Push. The web app and the server share the API's types
  (`src/lib/api.ts`).
- **Frontend**: React, Vite, TypeScript, TanStack Query, Tailwind CSS, Astryx
  (`@astryxdesign/core`), built as an installable web app with a service worker.
- **DAG editor**: React Flow (`@xyflow/react`) laid out on a timeline (see
  `docs/architecture.md`, Timeline View).
- **Storage**: SQLite via `bun:sqlite` in the server's data directory.
- **Tests**: Vitest for the frontend, `bun test` for the server and the host, Playwright
  for the web app end to end.

## Repository Status

The React frontend lives in `src/`, the server in `server/`. Keep the **Commands** section
below in sync with `package.json` scripts.

Layout:

- `src/`: React frontend. `@/` is an alias for `src/`.
  - `src/lib/api.ts`: the API the web app and the server share, edited by hand: every
    type that crosses `/api/rpc` and the event stream, the commands (`makeCommands`,
    typed `Commands`) with the arguments they send, and the events (`makeEvents`, typed
    `Events`). It imports nothing, so the server imports it directly.
  - `src/lib/bindings.ts`: the web app's client of that API (`commands`, `events`, and
    every type), over `src/web/core.ts` and `src/web/event.ts`.
  - `src/components/button.tsx`: the app's `Button` and `IconButton`, the Astryx ones plus
    `changesData` (disabled while the server is unreachable; on for submit buttons) and
    `autoFocus`. Use them instead of importing the Astryx buttons directly.
  - `src/components/setup-wizard.tsx`: the first-run setup a fresh server shows: link it
    to the owner's toodo.dev account (go to toodo.dev and approve the machine), or set a
    server password and sign in instead, over `src/web/setup.ts`.
  - `src/lib/i18n.tsx` and `src/locales/`: the web app's UI language and time zone. The
    Date display time zone in Settings > General (`get_display_time_zone` /
    `set_display_time_zone`, the server's `display_time_zone` setting in
    `server/src/storage/display-time-zone.ts`, shared by every device, always shown) sets the
    zone the shared formatters of `src/lib/timeline.ts` show dates in. While it is unset (or the
    server is older than it) the app follows Dori's `displayTimeZone`, else this device's zone;
    saving it also saves Dori's `displayTimeZone` when Dori's config lets the app edit that key,
    so the times Dori writes match. Settings > General also holds the
    theme and, in its Language section, the two language settings (App language and Agent language,
    Dori's language), and the account menu (the account row at the foot of the
    sidebar, `src/components/account-menu.tsx`) offers the same as a shortcut: the theme and,
    under Language, the two language settings, plus Dori's usage (Usage). App language (`get_app_language` /
    `set_app_language`, the server's `app_language` setting in
    `server/src/storage/app-language.ts`, shared by every device) picks the language of the
    screens: `ko` shows `src/locales/ko/`, `en` shows `src/locales/en/`. While it is unset
    the screens follow the browser's language (Korean when `navigator.language`'s primary
    subtag is `ko`, English otherwise), and the menu checks the language shown; Dori's language
    never changes the screens, and a browser that has shown a language starts in it.
    Dori's language (Dori's `ownerLanguage`, `src/lib/dori-config.ts`) is the language Dori
    and its lanes write to the owner in; its first change sets the unset App language to the
    language shown, so it never changes the screens. The menu offers it unset, Korean, or
    English; a language set on the host outside these shows as unset. A key the Korean
    catalog lacks shows its English text. Each catalog has one module per area
    (`common`, `app`, `tasks`, `details`, `chat`, `settings`, `review`, `alerts`); `en` defines the
    keys and their types (a message with values is a function of them), `ko` is a
    `Partial` of each area. Components read them with `useMessages()` (or `useI18n()` for
    the locale of dates), and a sentence with elements in it is a catalog string with
    `{name}` placeholders rendered by `fill`; text built outside React, such as browser
    notifications, reads `currentMessages()`. Write UI strings there, never inline, and add
    the Korean text with each new key.
  - `src/lib/astryx-theme.ts`: the Astryx theme (defaults with the brand accent);
    `src/index.css` points the app's Tailwind color names at its tokens.
  - `src/platform/`: the adapter (`platform`, `types.ts`) between the app and its runtime:
    `detectPlatformKind` picks Tauri (`window.__TAURI_INTERNALS__`), Capacitor
    (`window.Capacitor.isNativePlatform()`), or web, and each runtime reaches its shell through
    those injected globals, with no npm dependency. `server-compat.ts` checks that the server
    the app talks to is a Toodo server this build supports. `src/main.tsx` registers the
    service worker and the install offer only on the web. `npm run build:shell` builds
    `dist-web` with relative asset URLs for the shells; the default build is unchanged.
  - `src/web/`: browser modules the bindings and the app use to talk to `toodo-server`:
    commands (`core.ts`), events over SSE (`event.ts`), the streams all tabs share over plain HTTP
    (`stream-hub.ts`, in a SharedWorker), server access and devices, connection state, Web Push,
    and install prompts. PWA artwork is in `src/web/pwa/`.
- `server/`: the Toodo server on Bun (`toodo-server`). It was ported from a Rust server,
  now removed, and keeps its database, messages, and answers byte for byte.
  - `server/src/storage/database.ts`: `bun:sqlite` connections: one writer and a
    separate read-only reader, each with WAL, a 5 second busy timeout, and foreign keys
    on. A new database gets the baseline schema of `schema.sql`; the writer migrates a
    database from `BASELINE_SCHEMA_VERSION` up to `SCHEMA_VERSION` with `MIGRATIONS`, and
    the reader opens only `SCHEMA_VERSION` (see **Schema Changes** below).
  - `server/src/storage/storage.ts`: `Storage`, the storage operations on one connection
    (workspaces, tasks and their dependencies, status history, waits, notes,
    criteria, search, and related links), each module beside its tests.
    Failures are a `StorageError` (`errors.ts`).
  - `server/src/storage/` chat, device, push, decision notification (`decision-alerts.ts`), OAuth, review,
    backup, and import modules: functions over a connection that take the time they act at. Staging a
    backup migrates it to `SCHEMA_VERSION` first.
  - `server/src/storage/schema.sql`: the baseline schema (version 56), never edited;
    `server/src/storage/testing.ts` creates the storage tests' databases from it.
  - `server/src/commands/`: the commands over `Storage`: workspaces, tasks,
    issues, chat, backups, the update check, completion, and reviews (`review.ts`, saved
    reviews in `snapshots.ts`, summaries of periods in `review-summaries.ts`, and the
    Markdown and CSV reports in `report/`, which reads
    days and time zones through Temporal in `report/calendar.ts`). Each is typed
    `Command<"<name>">` from `Commands` in `src/lib/api.ts` (`AsyncCommand` when it waits
    on the network, or with `Args` and `Reply` when it takes more state than `Storage`),
    so it takes the arguments the web app sends and returns the shape it expects, and
    `npm run typecheck` fails when the two drift apart.
    Failures are a `CommandError` with a code, kind, and message (`errors.ts`);
    `types.ts` converts between those shapes and the domain model and validates inputs,
    and `chat-types.ts` does so for the chat. `events.ts` names the events the server
    sends, with their payloads from `Events`.
  - `server/src/push/`: Web Push delivery, and native delivery to the iOS and Android app
    through the push gateway (`gateway.ts`, signed with the data directory's
    `push-gateway-key`; `TOODO_PUSH_GATEWAY`, `docs/push-gateway.md`): `aes128gcm` encryption and the VAPID key
    (`crypto.ts`, the data directory's `push-key` file), what deserves a notification
    (`alerts.ts`), which devices the owner is using (`presence.ts`, reported by the web
    app's `src/web/activity.ts`), and sending with retries and the per-device deadline
    (`push.ts`, posting and send errors in `transport.ts`), delivery to every device and the
    test notification (`deliver.ts`), the change worker that holds chat notifications for the
    other devices meanwhile and clears those of finished decisions (`worker.ts`, `docs/push-gateway.md`),
    and checking a browser's subscription (`subscription.ts`), the same for both kinds of device.
    `registrations.ts` registers
    apps at the gateway and deletes revoked or replaced device handles there, with retries.
    Its HTTP routes are in `server/src/http/push.ts`, `PUT`/`DELETE /api/push/native` among
    them.
  - `server/src/http/`: the HTTP surface on one `Bun.serve` port (`server.ts`): every
    command of the API over `/api/rpc` (`rpc.ts`, whose table is checked against
    `src/lib/api.ts` by `rpc.test.ts`), events over SSE with
    replay and resync (`event-log.ts`), the `/api` gate of the shared web token, device
    tokens, read-only devices, the lockout of wrong tokens, sign-in by command (a browser's
    one-time code, approved on the server's machine with the shared token) (`auth.ts`,
    `devices.ts`, `sign-in.ts`), sign-in with the server password that `toodo password`
    (`host/src/password-cli.ts`) sets on the server's machine, taken only from this machine,
    over HTTPS through a proxy on it, or over plain HTTP from a private network unless
    `TOODO_PASSWORD_OVER_HTTP` is `off` (`password.ts`, `Connection.secure`,
    `Connection.privateNetwork`), first-run setup of a fresh server, which sets the server
    password or links the server to a toodo.dev account (`POST /api/setup/link`) from a
    browser on such a connection (`setup.ts`), the open `GET /api/sign-in/account` that
    tells a browser this server's relay host for signing in with toodo.dev, the same routes for requests the host's relay uplink
    forwards (`Core.remoteFetch`), where no request is local and the client address is the
    one the relay saw, backup export, download, and restore
    (`files.ts`), chat attachments (`attachments.ts`), Web Push routes (`push.ts`), the
    Dori status panel's latest snapshot and its stream (`supervisor-status.ts`), the
    scheduled jobs panel's requests, which the host hands to the supervisor
    (`supervisor-schedules.ts`), requests for a review summary from Dori's lead, handed over the same way
    (`review-summary-request.ts`), the pause and resume of a task's lanes, which the supervisor confirms before the
    task's status changes (`task-lanes.ts`), Settings > Agent's computer requests and job stream, which
    the host hands to and relays from the supervisor (`machines.ts`), the downloads and the
    enrollment exchange of a computer added by a pasted command (`runner-enroll.ts`), remote
    access through toodo.dev, which the host runs and only this machine may switch
    (`remote.ts`), and the web build. `services.ts` holds what the routes share and announces changes;
    `config.ts` reads the `TOODO_*` environment. `/mcp` and `/mcp/attachments` are served
    from `server/src/mcp/`, and `/oauth` and `/.well-known` from `server/src/oauth/` in
    public mode.
  - `server/src/mcp/`: the MCP server on `/mcp` (`McpEndpoint` in
    `mcp.ts`): loopback peers that bear the MCP token reach it, with the `401` answers and the
    lockout of `server/src/http/auth.ts`, and the agent's chat attachments are served on
    `/mcp/attachments`. In public mode (`TOODO_PUBLIC_URL`, the server's own HTTPS address)
    chat apps also reach it from
    anywhere with an OAuth access token; they get the chat instructions and only the tools
    their grant's scopes allow (`oauthRefusal` in `protocol.ts`), and no chat attachments.
    `protocol.ts` answers as the Rust server's `rmcp` stateless JSON transport does, for
    clients that `initialize` and for the 2026-07-28 protocol with per-request `_meta`,
    `server/discover`, and `subscriptions/listen`. `tools.json` is `tools/list`, the tools'
    descriptions and input schemas, served as is; `tools/` holds the tool logic, with the
    arguments read as the Rust server's `serde` derives read them (`args.ts`,
    `tools/requests.ts`), and `resources.ts` the task resources and their subscriptions.
    The instructions and the skill (`toodo-skill.md`) are rendered by `instructions.ts`;
    rules both state live once in `shared/` and are filled in where a template says
    `{{name}}`; see `docs/agents.md`.
  - `server/src/oauth/`: the OAuth authorization server for chat
    apps, mounted only in public mode: discovery metadata, dynamic registration, the
    consent page, and the token and revocation endpoints with PKCE and refresh rotation
    (`routes.ts`), client registration metadata and client ID metadata documents
    (`clients.ts`, fetched from public addresses only through `server/src/net.ts`), the
    OAuth error answers (`errors.ts`), and the owner and scopes of grants (`scopes.ts`).
    Grants and tokens are stored by `server/src/storage/oauth.ts`.
  - `server/src/main.ts`: `toodo-server` (`bun server/src/main.ts`, with `import FILE`),
    which creates the data directory's database when it is missing.
  - `server/src/net.ts`: the public-address checks for outbound requests to URLs from
    outside the server, and the GET URL criteria are checked with.
  - `server/src/domain/`: the domain model and rules (task DAG, status transitions,
    completion criteria, plans, refs, timeline, review, slugs), pure logic with its tests
    beside each module. `rust.ts` holds the Rust standard
    library behavior they depend on (whitespace, `{:?}` quoting, float printing, string
    order), so messages and results match the Rust server byte for byte.
- `host/`: the one-process host (Bun) that replaces the `toodo-server` and
  `dori-supervisor` services on the owner's host as `toodo.service` (`host/toodo.service`;
  see `docs/host.md`). `host/src/main.ts` serves the core of `server/src/main.ts`
  (`openCore`, on the same `TOODO_*` environment) on the main thread at `TOODO_LISTEN`
  (default `127.0.0.1:47616`) and runs the supervisor in a Worker
  (`dori/skills/dori-mode/scripts/src/supervise-worker.ts`), which reads `~/.toodo/env`
  itself so the unit holds no secret; `host/src/supervisor.ts` keeps that Worker alive with
  a 30 second heartbeat watchdog, a restart backoff, and a breaker that stops restarting a
  Worker that keeps failing. `TOODO_SUPERVISOR=off` is safe mode (the core alone); `SIGHUP`
  reloads only the Worker, with the code on disk. `GET /api/host` answers with the
  supervisor's state, without a token only on direct loopback (`mainPortClient`). `host/src/healthcheck.ts` pings the healthchecks.io URLs of
  `~/.config/host-healthcheck.env` every minute. The host's own code on the main thread
  makes no `*Sync` calls (`host/src/sync-check.test.ts` walks its imports, stopping at the
  core). `host/src/protocol.ts` holds the messages both threads exchange. `host/src/remote/`
  is remote access (Settings > Account & devices): it signs the machine in to toodo.dev with
  the device flow, keeps the sign-in in the data directory's `remote-access.json`, and turns
  remote access on and off there; `src/lib/remote-access.ts` is the
  contract it, the core, the web app, and the toodo.dev Worker share. Remote access runs through
  the relay alone: no tunnel or connector runs on the machine. `host/src/relay/` is the uplink to `relay.toodo.dev` (`docs/relay.md`):
  while remote access is on it keeps the host's relay key in `relay-identity.json`, proves it
  and the toodo.dev link to the relay, and answers each end-to-end session by forwarding its
  requests to the core's remote port on loopback (`uplink.ts`), serves the same sessions straight to loopback and LAN
  peers on `TOODO_DIRECT` (`direct.ts`); `probe.ts` measures a session
  through the relay.
  `src/lib/relay/` is the protocol it, the relay, and clients share: the wire format
  (`wire.ts`), the Noise NX handshake on @noble (`noise.ts`), and sessions (`session.ts`).
  `host/src/cli.ts`
  is the `toodo` command, the owner's one command on the host (`update`, `status`, `quota`,
  `doctor`, `review`, `service install`), linked from `package.json`;
  `update`, `status`, `quota`, and `doctor` run dori's CLI in the same checkout rather than
  copying it. `dori` stays the internal CLI of the lead, lanes, and runners.
- `dori/`: Dori, the executor that runs coding agents in lanes and reports to Toodo, moved
  here from `Dubusoft/dori-mode` with its history (`git subtree`). The skill is
  `dori/skills/dori-mode/` and the `dori` CLI (Bun) is `dori/skills/dori-mode/scripts/`;
  `dori/install.sh` installs both from a clone of this repository.
- `site/`: toodo.dev static pages and the Cloudflare Worker of accounts, handles, and machine
  links, with the D1 migrations in `site/migrations/`.
- `app/`: `app.toodo.dev` (and `dev.toodo.dev`, its `dev` environment for hosts of the dev channel), an assets-only
  Cloudflare Worker that serves the web app built with
  `VITE_TOODO_RELAY`, which reaches the host named by its `#host=` link through the relay
  (`src/web/server.ts`, `docs/relay.md`); see `app/README.md`.
- `app/updates/`: `toodo-app-updates`, a Cloudflare Worker routed at `app.toodo.dev/mobile-updates/*` that
  answers the mobile app's live-update check (`@capgo/capacitor-updater`, no Capgo cloud) and serves the
  signed bundles of `app/updates/dist/`, which the `Mobile bundle` workflow writes with
  `scripts/mobile-bundle.mjs` on every push to `main` (production channel) and `dev` (dev channel).
- `relay/`: the relay at `relay.toodo.dev`, a Cloudflare Worker with one Durable Object
  per host that carries end-to-end encrypted sessions between clients and a host's uplink
  under Toodo's relay protocol (`docs/relay.md`); see `relay/README.md`.
- `push/`: the push gateway at `push.toodo.dev`, a Cloudflare Worker with one Durable Object
  per signing server that holds the APNs key and the Firebase service account for every
  Toodo server and forwards sealed notifications to APNs and FCM (`docs/push-gateway.md`);
  see `push/README.md`. `src/lib/push-gateway/` is the contract it and the server share:
  the routes, bodies, and request signature (`wire.ts`) and the sealed envelope the apps
  open (`envelope.ts`).
- `desktop/`: the Tauri 2 desktop shell for Windows, macOS, and Linux (crate `toodo-desktop`):
  the bundled `dist-web`, tray, updater, notifications, `toodo:` deep links, keychain, and
  the server install commands `src/platform/tauri.ts` calls; see `docs/desktop.md`.
- `npm/toodo/`: the `@dubusoft/toodo` npm package (launcher `bin/toodo.js`, README).
- `host/src/bin.ts`: the `toodo` binary of a release, compiled with Bun by
  `scripts/build-binary.sh`: `serve` runs the host (with the supervisor from the bundle's
  `dori-src/` that `toodo init` sets up), and `init`, `start`, `stop`, `restart`, and `status` (`host/src/install.ts`)
  install it as a systemd user service, a launchd agent, or a background process; `uninstall` removes it again with
  the machine's toodo.dev sign-in, a Dori runner installed on it, and the runners its Dori installed on other machines
  (`host/src/machine-uninstall.ts`, over `dori runner remove`; with `--purge`,
  the data and the Toodo root too, plus a legacy or linked `~/.dori`).
  `scripts/package-release.sh` packages it with the web app as the release asset of a
  platform, and `scripts/install.sh` installs that asset (the `install.sh` of a release).
- `scripts/package-npm.mjs`: stages `@dubusoft/toodo`, which fetches the release asset of
  its platform and checks it against the SHA-256 in its `checksums.json`;
  `scripts/smoke-npm.mjs` installs the staged package from a local registry against the
  staged assets and checks that `toodo init` brings up a working server (see the
  "Releases" section of `README.md`).

## Commands

Run from the repository root unless noted. Package manager is npm.

- Install: `npm install`
- Dev (web app): `npm run dev` (Vite dev server; forwards `/api` and `/mcp` to a running
  server at `TOODO_SERVER`, default `http://127.0.0.1:47616`)
- Build (web app): `npm run build` (typecheck, then build into `dist-web/`)
- Build (web app for the native shells): `npm run build:shell` (the same, with relative
  asset URLs)
- Mobile shell (Capacitor 8.6, iOS and Android, in `mobile/`): `npm --prefix mobile run
  build:web+sync` (`build:shell`, then `cap sync`); open with `npx cap open ios` or
  `npx cap open android` in `mobile/`. The UI is always the bundled `dist-web` (no
  `server.url`). Android handles App Links of `app.toodo.dev` and `dev.toodo.dev`
  (`app/.well-known/assetlinks.json`) and provides `ToodoSecureStorage`, `ToodoPushKey`, `ToodoFiles`, and `BarcodeScanner`
  as local plugins; a release build is signed from the `TOODO_ANDROID_KEYSTORE_FILE`,
  `TOODO_ANDROID_KEYSTORE_PASSWORD`, `TOODO_ANDROID_KEY_ALIAS`, and `TOODO_ANDROID_KEY_PASSWORD`
  environment. The version in `mobile/package.json` decides store releases (`.github/workflows/mobile-release.yml`): a
  push to `main` that raises it runs the `iOS` and `Android` workflows with `submit`, which submit the apps to App
  Review and to Play's production track, released on approval; a push to `dev` that changes it uploads the dev test app
  (channel `dev`) to Play's internal testing track. Any other push starts no store build, and a run started by hand
  without `submit` stops at TestFlight or internal testing. The "What's new" text is in `mobile/release-notes/`
  (`<version>.json`, else `default.json`). Uploads to Play need the `PLAY_UPLOAD` variable to be `true`
  (`PLAY_RELEASE_STATUS`, default `completed`, applies to internal testing); the first AAB is uploaded by hand in Play
  Console. See `docs/architecture.md`, Mobile releases.
  iOS push needs APNs signing for the app and its `NotificationService` extension, which share a keychain
  group (`docs/push-gateway.md`, The iOS App); Android push
  opens envelopes in `ToodoMessagingService` with the key `ToodoPushKey` creates (`docs/push-gateway.md`,
  The Android App) and needs `google-services.json`, supplied later. See `docs/architecture.md`, Native shells.
- Dev / build (desktop shell, in `desktop/`): `npm run tauri dev`, `npm run tauri build`
- Test (frontend): `npm test`
- Typecheck (frontend, `server/`, `host/`, `site/`, and `relay/`): `npm run typecheck`
- Test (TypeScript server): `npm run test:server`
- Test (host): `npm run test:host`
- Test (site Worker): `npm run test:site`
- Test (push gateway Worker): `npm run test:push`
- Search benchmark: `bun scripts/search-eval.ts --db <file> --questions <file.json> [--json <out>]
  [--time]` (`docs/architecture.md`, Search benchmark); real databases and questions stay outside
  the repository
- Dev (site Worker): `npx --yes wrangler@4 dev` in `site/`; see `site/README.md` for local D1 setup
- Dev (relay Worker): `npm install`, then
  `npx wrangler dev --local-upstream 127.0.0.1:8787 --var LINK_CHECK:off` in `relay/`; see
  `relay/README.md`
- Host: `bun host/src/main.ts` (`TOODO_LISTEN`, `TOODO_SUPERVISOR=off` for safe mode)
- Typecheck and test (`dori`): `bun install`, then `bun run typecheck` and `bun test` in
  `dori/skills/dori-mode/scripts/`
- Astryx docs (the project's pinned version): `npm run astryx -- search '<what>'`,
  `npm run astryx -- component <Name>`, `npm run astryx -- docs <topic>`
- Test (web app end to end): `npm run test:e2e`, which builds `dist-web/` itself first
  (`TOODO_E2E_WEB_DIR` skips the build and must point at an existing one); see the
  "End-to-End Tests" section of `README.md`
- Server: `bun server/src/main.ts` (creates the database of `TOODO_DATA_DIR` when it is
  missing)
- Audit (dependencies): `npm audit`
- Mobile app version: `npm run bump:mobile <major|minor|patch|X.Y.Z>` (raises `mobile/package.json`'s version and
  records the native side in `mobile/native-version.json`), `npm run check-mobile-version` (fails when native code
  changed without a new mobile version; the bundle script and the `Android` and `iOS` workflows run it)

After changing a command signature, change `src/lib/api.ts` with the server; `npm run
typecheck` fails while the two disagree, and `server/src/http/rpc.test.ts` checks that the
server serves every command of the API with the arguments it sends.

CI only typechecks (`npm run typecheck` for the frontend, `server/`, `host/`, `site/`, `relay/`, and `app/`,
`bun run typecheck` for `dori/`); it runs no tests, lints, or format checks. Run the tests
locally before opening a pull request.

## Schema Changes

The schema starts at version 56 (`BASELINE_SCHEMA_VERSION`), the last one the Rust server
migrated to, which `server/src/storage/schema.sql` creates. Change it with a migration:

- Append the SQL to `MIGRATIONS` in `server/src/storage/database.ts`; the first one is
  version 57. The writer applies each pending migration in its own transaction when it
  opens a database, and refuses to commit one that leaves a row referring to a missing one.
- Never edit `schema.sql` or a migration that has shipped: databases already carry it.
- A database below version 56 is refused; the last Rust release migrates it there
  (`docs/host.md`).

## Conventions

- Keep changes small and focused; one concern per commit.
- Before UI work, read the Astryx docs through the project-pinned CLI
  (`npm run astryx -- search '<what>'`, `npm run astryx -- component <Name>`,
  `npm run astryx -- docs <topic>`) rather than the package files or a global install.
- On phone widths, give buttons and rows a touch target of at least 44px with the patterns the app already uses
  (`max-md:min-h-11`, `max-md:gap-2`, `pointer-coarse:*`). Text links inside prose are exempt.
- Wrap a long name with hyphens or slashes in `breakAtHyphens` (`src/components/break-at-hyphens.tsx`) where it would
  otherwise break in the middle of a word.
- When a change leaves a locale key unused, remove it from both `src/locales/en` and `src/locales/ko`.
- Keep comment lines you add or edit within 120 columns.
- When a change alters behavior a test pins on purpose, update the expected values. Do not weaken, skip, or delete the
  test, or change its inputs to hide the difference.
- Tests use no fixed sleeps or real timers: inject the clock and the sleep. Dori's tests also stay off the network and
  out of the real `~/.toodo`; they work in `mkdtemp` directories.
- Text from GitHub events is untrusted: Dori's event lines carry only numbers, logins, and URLs. No token may reach an
  event line, a log line, an error message, or a command's arguments.
- Write docs as short descriptions of how things work now, without the history of the change. Keep the four Dori
  READMEs (`dori/README*.md`) in step with each other.
- Commit messages: imperative mood, English, e.g. `Add decision notes to the review report`.
- This repository is public. Do not commit secrets, SSH keys, internal hostnames, or host-specific paths, and keep
  private conversations, usage and cost numbers, and plan or review documents out of it.
- Treat the task DAG as an invariant: reject edges that would create a cycle.
- The lane sandbox is a minimal safety net. It refuses only what cannot be undone (deleting files outside the
  work areas, overwriting Toodo's own state and keys) and the ways around that; everything else stays open. When
  it gets in the way of work, open it in the sandbox scripts instead of adding a `dori` or `toodo` command that
  wraps or relays git, gh or a shell.
- Keep execution out of Toodo: the server stores what an executor reports (status,
  notes, refs) and does not call git, gh, ssh, herdr, tmux, or agent CLIs. The only
  outside call is the HTTP GET of a `url` completion criterion.

# Desktop Shell

`desktop/` is the Tauri 2 app shared by Windows, macOS, and Linux. It opens one window on the
web app bundled into it, keeps running in the tray, and adds what a browser can't: the OS
keychain, app updates, notifications, `toodo:` deep links, a single instance, and the commands
that install and update a local Toodo server.

The window always loads the bundled `dist-web` built by `npm run build:shell`. It never loads a
remote UI URL. That build sets `VITE_TOODO_RELAY=wss://relay.toodo.dev`, so the app reaches
hosts through the relay (see [architecture.md](architecture.md#native-shells)).

## Layout

| Path | What it holds |
| --- | --- |
| `desktop/Cargo.toml` | crate `toodo-desktop`, lib `toodo_desktop`; its `version` is never read |
| `desktop/tauri.conf.json` | product `Toodo`, identifier `dev.toodo.app`, `"version": "../package.json"`, window, CSP, bundle, deep-link and updater config |
| `desktop/capabilities/default.json` | what the `main` window may call: `core:default`, `notification:default`, `deep-link:default`, and `opener:allow-open-url` for `http://*` and `https://*` |
| `desktop/tauri.macos.conf.json` | macOS override: stages the server archives before the build and bundles `server/` as a resource |
| `desktop/scripts/web.mjs` | runs the root web scripts for `beforeDevCommand` and `beforeBuildCommand` |
| `desktop/scripts/server-archives.mjs` | fetches and checks the server release archives a macOS build bundles |
| `desktop/server/` | the staged archives; its `.gitignore` keeps them out of git |
| `desktop/src/lib.rs` | plugins, window close to tray, deep links, command registration |
| `desktop/src/tray.rs` | the tray icon and menu |
| `desktop/src/updater.rs` | update checks and installs |
| `desktop/src/secure_store.rs` | the keychain commands |
| `desktop/src/server.rs`, `desktop/src/server/` | `ensure_server` and the server commands; archive checks and extraction; version ordering |
| `desktop/icons/` | app and tray icons |

`desktop/target/`, `desktop/gen/schemas`, and `desktop/node_modules` are git-ignored.

## Run and Build

Prerequisites: Node and npm, a Rust toolchain, and the [Tauri 2 system
prerequisites](https://v2.tauri.app/start/prerequisites/) for your OS. Run `npm install` at
the repository root and in `desktop/`.

```sh
cd desktop
npm install
npm run tauri dev     # or: npm run dev
npm run tauri build   # or: npm run build
```

- Dev runs `node scripts/web.mjs dev`, which starts `npm run dev` at the root; the window
  loads Vite at `http://localhost:5173`.
- Build runs `node scripts/web.mjs build`, which runs `npm run build:shell` at the root with
  `VITE_TOODO_RELAY=wss://relay.toodo.dev`, then bundles `../dist-web` (`frontendDist`).
- On macOS, `tauri.macos.conf.json` also runs `node scripts/server-archives.mjs`. It downloads
  `toodo-v<version>-<platform>.tar.gz` from the GitHub release, checks it against the
  release's `.sha256`, and writes it to `desktop/server/`, replacing any archive staged
  before. The version is `TOODO_VERSION`, else the root `package.json` one; the architecture
  follows `TAURI_ENV_TARGET_TRIPLE`, else the host's, and a universal build stages both
  `darwin-aarch64` and `darwin-x86_64`. The build needs network and a published release of
  that version, and fails without them.
- Lint: `cargo clippy --all-targets -- -D warnings` in `desktop/`. It needs a built
  `../dist-web`.
- Test: `cargo test` in `desktop/` covers `ensure_server`, archive extraction, and version
  ordering without network. `TOODO_PROBE_VERSION=<version> cargo test -- --ignored
  --nocapture real_release` stages a real release asset from GitHub, with no install.

## Commands

`src/platform/tauri.ts` calls these commands (`TAURI_SHELL_COMMANDS`); `lib.rs` registers them.

| Command | Arguments | Returns | Where |
| --- | --- | --- | --- |
| `secure_store_get` | `key` | the value or `null` | `secure_store.rs` |
| `secure_store_set` | `key`, `value` | nothing | `secure_store.rs` |
| `secure_store_remove` | `key` | nothing; a missing key is fine | `secure_store.rs` |
| `server_install` | none | nothing | `server.rs` |
| `server_status` | none | `{ installed, running, version, service, linger }` | `server.rs` |
| `server_update` | none | nothing | `server.rs` |
| `server_uninstall` | none | nothing | `server.rs` |
| `server_enable_linger` | none | nothing | `server.rs` |

Secrets live in the OS keychain (Keychain, Credential Manager, Secret Service) under the
service `dev.toodo.app`. Links open through `plugin:opener|open_url`, limited to `http` and
`https` by the capability. The updater has no permission in the capability, so the page can't
drive it.

## Window and Tray

Closing the main window hides it; the app keeps running. The tray menu has **Open Toodo**,
**Check for updates**, and **Quit**, which is the only way to end the app. A left click on the
tray icon opens the window, and the menu stays on the right click. On macOS the dock icon
also brings the window back.

## Deep Links

The scheme is `toodo` (`plugins.deep-link.desktop.schemes`). Installers register it on Linux
and Windows; a debug build on those systems registers it itself. Every link the app is opened
with is sent to the web app as the `deep-link` event, a list of URL strings, and the window
comes to the front. A link that launched the app can arrive before the page listens, so the
page can read it again with `plugin:deep-link|get_current`.

`tauri-plugin-single-instance` is registered first, with its `deep-link` feature. A second
launch hands its arguments and links to the running app and exits; the running app shows its
window.

## Updates

The updater reads the static `latest.json` of the latest GitHub release
(`https://github.com/Dubusoft/toodo/releases/latest/download/latest.json`, in
`plugins.updater.endpoints`). At startup the app checks once; when an update exists it shows
a notification and relabels the tray item **Install update &lt;version&gt;**, but installs
nothing. Choosing that item, or **Check for updates**, downloads and installs the update and
restarts. One update operation runs at a time. Every outcome is logged with the `updater:`
prefix.

Updates must be signed with the release's minisign key, which the owner holds. The
`plugins.updater.pubkey` in `tauri.conf.json` is a placeholder, so a build without an override
can't verify any update and never installs one. A release build passes the private key in
the environment and the public key as a config override:

```sh
TAURI_SIGNING_PRIVATE_KEY=... TAURI_SIGNING_PRIVATE_KEY_PASSWORD=... \
  npm run build -- --config '{"plugins":{"updater":{"pubkey":"<release public key>"}}}'
```

With `bundle.createUpdaterArtifacts` on, Tauri writes each updater artifact with a `.sig`
beside it. Build `latest.json` from them:

```sh
node scripts/desktop-latest-json.mjs --version <version> [--notes-file <notes.md>] \
  [--base-url <url>] --out latest.json \
  darwin-aarch64=<artifact> windows-x86_64=<artifact> linux-x86_64=<artifact>
```

Platform keys are `<os>-<arch>` with an optional installer suffix. The URLs default to
`https://github.com/Dubusoft/toodo/releases/download/v<version>/<artifact name>`, the same
release as the server assets. Upload `latest.json` and every artifact it names to that
release; the updater only sees it once the release is the latest.

## Local Server

`server_install` and `server_update` call `ensure_server(source, mode, host)`. The source is
the release archive bundled with the app (`<resource_dir>/server/toodo-v<version>-<platform>.<ext>`)
when there is one, else the GitHub release of the app's own version, so the app and the server
it installs move together.

- **Verification**: a downloaded release must be a published version (`X.Y.Z` or
  `X.Y.Z-dev.N`), comes with its `.sha256`, and must match it. A bundled archive is covered by
  the app's code signature and needs no checksum. Extraction refuses entries and links that
  would land outside the staging directory, and the staged `toodo --version` must report the
  expected version.
- **Downgrade guard**: `server_install` refuses a staged version older than the installed one
  and runs the same version again to repair the install. `server_update` leaves an installed
  server of the same or a newer version alone, since the server also updates itself on its
  channel.
- **Install**: the staged release's own `toodo init` copies it to `~/.local/lib/toodo` and
  registers the per-user service (`host/src/install.ts`). The staging directory is removed
  however it ends. Only one install or update runs at a time.

At startup the app looks for a bundled archive and, without blocking the window, installs
its server when nothing is installed and updates it when the bundled version is newer than
the installed one. A notification reports the installed version or the failure. A build
with no bundled archive, or an install that is current or newer, is left alone, except that
an installed server that does not answer `toodo status` is started with `toodo start`, so a
server stopped with `toodo stop` is back at the next launch; a failed start is reported by a
notification, and no start runs while an install or update does.

`server_status` reads `install.json` under `$XDG_CONFIG_HOME/toodo` (default
`~/.config/toodo`), runs the installed `toodo --version`, and treats `toodo status` exiting 0
as running. Its `service` is `systemd`, `launchd`, or `process`, or `null` when the server
isn't installed or its manager isn't recorded; `linger` is `true` or `false` for a Linux
systemd user service, and `null` otherwise.

On Linux, `toodo init` registers the `toodo.service` systemd user unit when the host selects
systemd; otherwise it runs a background process when there is no user systemd. `server_status`
reports whether the systemd user service has linger enabled, and `server_enable_linger`
enables it. `server_uninstall` runs `toodo uninstall` without purging data. When the shell
runs any `toodo` command, it removes the AppImage variables `APPDIR`, `APPIMAGE`, `ARGV0`,
and `OWD`, and drops entries under `APPDIR` from PATH-like variables, so the service unit
does not point into the AppImage mount.

The server is an independent service. The app never runs it as its child; it only runs
one-shot `toodo` commands, and quitting the app leaves the server running.

## Per-OS Follow-ups

This crate is the shared core. Each platform's packaging comes later:

- **macOS**: the DMG, signing, and notarization.
- **Windows**: the NSIS installer, Authenticode signing, and the Scheduled Task that runs the
  server.
- **Linux**: AppImage, deb, and rpm packaging and their CI.
- CI workflows, store releases, and a push gateway are not part of the shell yet.

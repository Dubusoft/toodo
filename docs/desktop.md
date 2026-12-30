# Desktop Shell

`desktop/` is the Tauri 2 app shared by Windows, macOS, and Linux. It opens one window on the
web app bundled into it, keeps running in the tray, and adds what a browser can't: the OS
keychain, app updates, notifications, `toodo:` deep links, a single instance, and the commands
that install and update a local Toodo server.

The app gets no Web Push: its `tauri://` page cannot register a service worker. Notifications
turned on in Settings > Notifications are local to the computer and show while the app runs
(see [Notifications](server.md#notifications)).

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
| `desktop/tauri.windows.conf.json` | Windows override: stages the server archive before the build, bundles `server/` as a resource, and builds the per-user NSIS installer |
| `desktop/windows/installer-hooks.nsh` | the NSIS uninstall hook that offers to remove the local server (see [Windows Installer](#windows-installer)) |
| `desktop/scripts/web.mjs` | runs the root web scripts for `beforeDevCommand` and `beforeBuildCommand` |
| `desktop/scripts/server-archives.mjs` | fetches and checks the server release archives a macOS or Windows build bundles |
| `desktop/server/` | the staged archives; its `.gitignore` keeps them out of git |
| `desktop/src/lib.rs` | plugins, window close to tray, deep links, command registration |
| `desktop/src/tray.rs` | the tray icon and menu |
| `desktop/src/updater.rs` | update checks and installs |
| `desktop/src/shell_texts.rs` | the tray, update notification, and first-close notice texts the web app sends, kept for the next launch |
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
- On Windows, `tauri.windows.conf.json` runs the same script, which stages
  `toodo-v<version>-windows-x86_64.zip`, checked against its `.sha256`, in `desktop/server/`.
  It needs the same network and published release.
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
| `server_status` | none | `{ installed, running, version, service, linger, error }` | `server.rs` |
| `server_remote` | `op` (optional) | the local host's remote-access view | `server/remote.rs` |
| `server_update` | none | nothing | `server.rs` |
| `server_uninstall` | none | nothing | `server.rs` |
| `server_enable_linger` | none | nothing | `server.rs` |
| `shell_set_texts` | `texts`: `{ open, checkForUpdates, quit, restartToUpdate, downloadUpdate, updateAvailable, upToDate, updateCheckFailed, updateReady, updateFailed, stillRunning }` | nothing | `shell_texts.rs` |
| `desktop_app_status` | none | `{ version, latest, error }`, checked without installing | `updater.rs` |
| `desktop_app_update` | none | nothing; checks now and downloads an update it finds, returning once it's ready or the download failed (a deb or rpm install opens the release page) | `updater.rs` |
| `desktop_app_update_ready` | none | the version downloaded, verified, and ready to install, or `null` | `updater.rs` |
| `desktop_app_restart_to_update` | none | nothing; installs the ready update with no installer UI and relaunches the app, or does nothing when none is ready | `updater.rs` |

Secrets live in the OS keychain (Keychain, Credential Manager, Secret Service) under the
service `dev.toodo.app`. Links open through `plugin:opener|open_url`, limited to `http` and
`https` by the capability. The updater has no permission in the capability, so the page can't
drive it.

## Window and Tray

Closing the main window hides it; the app keeps running, and the first close shows a one-time
notification saying so and how to quit (right-click the icon, choose **Quit**). The tray menu
has **Open Toodo**, **Check for updates**, and **Quit**, which is the only way to end the
app. A left click on the tray icon opens the window, and the menu stays on the right click.
On macOS the dock icon also brings the window back. The tray menu and the first-close notice
follow the app language: the page sends its texts with `shell_set_texts` whenever the language
is known or changes, and the shell keeps the last ones for the next launch, English until then.

## Deep Links

The scheme is `toodo` (`plugins.deep-link.desktop.schemes`). Installers register it on Linux
and Windows; a debug build on those systems registers it itself. Every link the app is opened
with is sent to the web app as the `deep-link` event, a list of URL strings, and the window
comes to the front. A link that launched the app can arrive before the page listens, so the
page can read it again with `plugin:deep-link|get_current`.

The web app's `platform.onOpenUrl` (`src/platform/tauri.ts`) listens to that event and reads the
launch links once, for its first subscriber. `followOpenedLinks` (`src/web/server.ts`) follows
each link that names a host, `toodo://<anything>#host=<hostId>` with an optional `&grant=`: the
page reloads with the link's hash, so it reaches that host through the relay and signs in with the
grant as a page opened with the link would. Other links are ignored.

### Account Sign-in

On Windows, macOS, and Linux, an app that knows no host yet opens on **Sign in with your
toodo.dev account**. Native shells open the account sign-in in the system browser; the browser
build shows a link to the toodo.dev sign-in. When sign-in returns to the app, it opens the
account's server directly, also when the app asked for a host the account does not hold, such
as one kept from before a logout. When the account's server is linked
but not online (`toodo://open#error=machine&server=offline`), the app stays on the sign-in and
says to check that Toodo runs there, or to disconnect it on toodo.dev first to use another
server; it offers no install. Only when toodo.dev answers that the account has no server
(`toodo://open#error=machine`) does the app say so and offer one main button and an
advanced link:

- **Start Toodo on this computer**: the app installs and starts the Toodo server here, links
  it to your toodo.dev account, and then opens the browser sign-in, in one step with no
  click. An already installed server is updated at startup when the bundled version is newer
  and started if it is down. The screen shows one line, "Getting this computer ready…", until
  the browser approval; when a step fails, it shows why, with **Try again**.
- **Run on another computer**, a small link below it: run the one-line install on that machine
    (`curl -fsSL https://toodo.dev/install.sh | bash` on macOS or Linux,
    `irm https://toodo.dev/install.ps1 | iex` in Windows PowerShell; a dev build shows these,
    which install the newest 2.x release, while a release build shows the install script of its own
    release, pinned to it with `--version`), finish its first-run setup in a browser with **Link to your
    toodo.dev account** (and the setup code `toodo init` printed, when the page asks for it),
    then choose **Connect to the server** to go on as below.

Each step has **Back**, and the demo stays below the card. Managing or deleting the toodo.dev
account is in Settings > Account & devices after you sign in.

To switch to another server, disconnect the current one first: Settings > Account & devices >
**Disconnect server** opens the server on the toodo.dev account page, where **Disconnect
server** signs it out of the account, and takes the app back to its first screen, which says
what comes next. The disconnected server keeps its tasks and data, and running the account
page's install command there connects it again. toodo.dev refuses a second server while the
account has one, with a message that names it; Dori runners link next to the server as before.

The app itself can also forget the server it opens, without disconnecting it: Settings >
Account & devices > **Use a different server** asks for confirmation, then returns the app to its first
screen. When the server does not answer before sign-in, its screen offers the toodo.dev sign-in,
which opens the account's current server instead.

To use this computer as your first Toodo machine, choose **Start Toodo on this computer**:

1. The app installs, starts and links the server in one step, showing "Getting this computer
   ready…", and opens toodo.dev in your system browser for approval. If a step fails, the
   screen shows the reason with **Try again**.
2. Sign in there, check that the approval code matches the one in the app, and approve this
   computer.
3. When this computer is connected to toodo.dev, the app opens the browser sign-in for
   this computer. Let the browser open Toodo again to finish signing in.

If the local server is already linked and online, the app skips approval. You do not need a
terminal or another machine.

The window never shows toodo.dev, so signing in with a toodo.dev account happens in the system
browser. The sign-in screen's **Sign in with your toodo.dev account**, which is also the first
screen of an app that knows no host yet, opens
`https://toodo.dev/api/v1/account/open?host=<hostId>&native=1` (without `host` on the first
screen: the account's primary machine) through `plugin:opener|open_url`, and the app says to
finish signing in in the browser. Once the browser holds an account session, right away or after
the sign-in toodo.dev sends it to first, toodo.dev answers `303` to
`toodo://open#host=<hostId>&grant=<grant>`: the hash of the relay app's link with a one-time
grant. The OS hands that link to the app, which follows it as above and trades the grant for a
device token of its own. In a browser, the same button stays a plain link to `account/open`
without `native`.

`tauri-plugin-single-instance` is registered first, with its `deep-link` feature. A second
launch hands its arguments and links to the running app and exits; the running app shows its
window.

## Updates

The updater reads a static `latest.json` (`plugins.updater.endpoints`): the latest GitHub
release (`https://github.com/Dubusoft/toodo/releases/latest/download/latest.json`), the default
in `tauri.conf.json`, which CI builds set as well. Desktop apps are built and released only from
`main` (the latest channel), so this is the only feed. The prerelease `updater-dev`, which fed
dev-channel builds, still exists on GitHub but is no longer updated, so an installed dev desktop
build receives no updates (see [macOS Release](#macos-release)). The app checks at startup and
again every 6 hours while it runs. When an update exists, the shell downloads it in the
background into the app cache dir (`updates/`, one file per version). A cached file for the
same version is reused when it still verifies, and other versions' files are deleted; a check
that finds no update clears the dir. Once the download is verified, the update is ready: the
tray item reads **Restart to update (&lt;version&gt;)** and the page gets the
`app-update-ready` event with the version. A scheduled download shows no notification, and a
failed scheduled check is only logged.

No dialog asks anything. The web app shows a banner, **Restart to update**, that doesn't block
the page and can be dismissed for the version on offer until the page reloads, and Settings >
General > Version shows the ready version with the same button. Both call
`desktop_app_restart_to_update`, as the tray item does while an update is ready: the update
installs with no installer UI and the app relaunches. If the install fails, a notification
says so, the ready update and its cached file are dropped, and the item returns to **Check for
updates**. When nobody restarts, the update installs as the app quits (`RunEvent::Exit`, which
the tray's **Quit** triggers) without relaunching, so the next launch runs the new version.

**Check for updates**, from the tray or the window's `desktop_app_update`, checks now and
downloads what it finds, reporting with notifications: up to date (with the running version),
the check failed, or the update is ready to restart into. On Windows the NSIS installer runs
quietly: `tauri.windows.conf.json` sets `plugins.updater.windows.installMode` to `"quiet"`
(`/S /UPDATE`, plus `/R` to relaunch on a restart to update but not on quit). A deb or rpm
install can't update itself (the updater only has the AppImage), so there nothing is
downloaded: a notification tells of the update once per version, and the item reads
**Download update &lt;version&gt;** and opens that version's GitHub release page. One update
operation runs at a time. Every outcome is logged with the `updater:` prefix. The update
notifications and the tray items use the same texts as the tray menu, in the app language (`{version}` in a text is replaced by the
version).

Updates must be signed with the release's minisign key, which the owner holds. The
`plugins.updater.pubkey` in `tauri.conf.json` is a placeholder, so a build without an override
can't verify any update and never installs one. CI builds take the public key from the
repository variable `vars.TAURI_UPDATER_PUBKEY` (see [macOS Release](#macos-release)). A local
release build passes the private key in the environment and the public key as a config
override:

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
release; an app only sees it once the release is the latest.

## macOS Release

CI builds the macOS app for `darwin-aarch64` and `darwin-x86_64` and puts it on the release
`v<version>`, the same release as the server binaries. For each architecture it uploads:

- `toodo-desktop-v<version>-<platform>.dmg`: signed, notarized, and stapled. The `.app`
  inside is signed, notarized, and stapled too.
- `toodo-desktop-v<version>-<platform>.app.tar.gz` and its `.app.tar.gz.sig`: the updater
  payload and its minisign signature.

One `latest.json` covering both architectures goes up last, so the updater only sees a
complete set.

The jobs live in `.github/workflows/npm.yml`:

```
plan -> build -> release -> publish          (npm; never waits on desktop)
  |                     |-> desktop [aarch64, x86_64] (macos-15) --\
  |                     \-> desktop-windows (windows-latest) ------+
  \-> desktop-linux [x86_64, aarch64] (ubuntu-22.04, ubuntu-22.04-arm) -> desktop-release (ubuntu)
```

- `desktop` runs after `release`, because the build bundles the server archives from the
  published release. `tauri build --target <target> --bundles app` gets the version and
  the updater pubkey as a config override; Tauri signs, notarizes, and staples the `.app` and
  signs the updater tarball. dmgbuild then makes the DMG from
  `desktop/scripts/dmg-settings.py` (window 660x400, 128 px icons, app on the left and
  Applications on the right), because Tauri's `bundle_dmg.sh` skips the Finder layout on CI.
  A temporary keychain made after that signs the DMG, `notarytool submit --wait` notarizes
  it, and `stapler staple` staples it. The job fails
  unless `spctl --assess --type execute` accepts the `.app` and `stapler validate` and
  `spctl -a -t open --context context:primary-signature` accept the DMG.
- `desktop-release` builds `latest.json` with `scripts/desktop-latest-json.mjs` (notes from
  `docs/releases/v<version>.md` on the latest channel) and uploads the DMGs, tarballs,
  signatures, and `latest.json` last with `gh release upload --clobber`. Files are replaced on
  a re-run, not skipped, so `latest.json` always carries the signatures of the tarballs on the
  release.

Only the latest channel runs them. A push to `main` makes `release.yml` dispatch `npm.yml` with
`dist-tag=latest`; a push to `dev` publishes the server prerelease `<next patch>-dev.<run>` and
the npm `dev` tag and builds no desktop app: `desktop`, `desktop-linux`, `desktop-windows`, and
`desktop-release` are skipped. `plan`'s `updater-endpoint` output, which every signed desktop
build sets in `plugins.updater.endpoints`, is `releases/latest/download/latest.json`. The
prerelease `updater-dev` is no longer updated. The cleanup of older dev prereleases only matches
`v<x.y.z>-dev.<n>` tags, so it never deletes `updater-dev`.
When every secret below is set, `release.yml` counts a release as done only once
`latest.json` is on it, along with the Linux and Windows `.sha256` files.

Until all nine values are set, `plan` sets `desktop=false` and prints one `::notice::` that
lists the missing ones. The macOS `desktop` job still runs on every latest-channel run: `tauri build --target
<target> --bundles app` and the same dmgbuild step, with no `APPLE_*` variable and
`bundle.createUpdaterArtifacts` set to `false`, so the app is neither signed with a Developer
ID nor notarized and no updater tarball is made. The job checks that it made one `.app` and
one DMG, then uploads `toodo-desktop-v<version>-<platform>.dmg` and its `.sha256` only as the
CI artifact `macos-unsigned-<platform>`, with a `::notice::` naming the missing values. That
name doesn't
match the `desktop-*` pattern `desktop-release` downloads, so an unnotarized DMG never reaches
the release or `latest.json`. The server release, npm publish, Linux packages, and Windows
installer go ahead, and `release.yml` doesn't wait for a macOS `latest.json`.

Secrets go under Settings > Secrets and variables > Actions > Secrets; the variable goes under
the Variables tab.

| Name | Kind | Value and how to create it |
| --- | --- | --- |
| `APPLE_CERTIFICATE` | secret | Base64 of the Developer ID Application `.p12`. Create the certificate at developer.apple.com > Certificates (type "Developer ID Application", CSR from Keychain Access) and install it. In Keychain Access > My Certificates, export the certificate and key as `.p12` with a password, then run `openssl base64 -A -in cert.p12 -out cert-base64.txt`. |
| `APPLE_CERTIFICATE_PASSWORD` | secret | The password chosen at the `.p12` export. |
| `APPLE_SIGNING_IDENTITY` | secret | The identity name, such as `Developer ID Application: Dubusoft (TEAMID)`. `security find-identity -v -p codesigning` lists it. |
| `APPLE_API_ISSUER` | secret | The Issuer ID shown above the keys table at App Store Connect > Users and Access > Integrations > App Store Connect API. |
| `APPLE_API_KEY` | secret | The Key ID of a key created on that page with the Developer role. |
| `APPLE_API_PRIVATE_KEY` | secret | The full contents of the downloaded `AuthKey_<KEYID>.p8`, which can be downloaded only once. CI writes it to `$RUNNER_TEMP/AuthKey.p8` and sets `APPLE_API_KEY_PATH`. |
| `TAURI_SIGNING_PRIVATE_KEY` | secret | The updater minisign private key. Run `cd desktop && npx tauri signer generate -w ~/.tauri/toodo.key` and set a password; the secret is the contents of `~/.tauri/toodo.key`. |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | secret | The password given to `tauri signer generate`. |
| `TAURI_UPDATER_PUBKEY` | variable | The contents of `~/.tauri/toodo.key.pub`. It's injected as `plugins.updater.pubkey` and replaces the placeholder. Don't rotate it casually: installed apps only accept updates signed with the matching private key. |

## Linux Release

`desktop-linux` builds the app on `ubuntu-22.04` (x86_64) and `ubuntu-22.04-arm` (aarch64).
The 22.04 runners keep the glibc floor low. It needs only `plan`, since Linux packages bundle
no server archive, and it runs on both channels without any secret. For each architecture
`desktop-release` uploads to the release `v<version>`:

- `toodo-desktop-v<version>-linux-<arch>.AppImage`, `.deb`, and `.rpm`, each with its
  `.sha256` (the same line format as the server assets).
- `toodo-desktop-v<version>-linux-<arch>.AppImage.sig`, only when signed.

The AppImage is the updater artifact and updates itself. The deb and rpm are plain
downloads; reinstall a newer package to update.

Signing needs `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, and
`TAURI_UPDATER_PUBKEY` (see the table above), without the Apple secrets. With all three,
`plan` sets `updater=true`, Tauri signs the AppImage, and `linux-x86_64` and `linux-aarch64`
join the one `latest.json` that `desktop-release` uploads last, beside any darwin entries.
Without them, `plan` prints a `::notice::`, the packages are built unsigned, and they get no
`latest.json` entry. When neither OS has a signed artifact, no `latest.json` is uploaded.

`desktop-release` waits for `desktop-linux`, `desktop-windows`, and `desktop`, signed or
unsigned, and also runs when `desktop` was skipped. `release.yml` counts a release as done
only once `toodo-desktop-v<version>-windows-x86_64-setup.exe.sha256` and all six Linux
`.sha256` files are on it, and also `latest.json` when the macOS secrets or the three updater
values are set.

## Windows Release

`desktop-windows` builds the NSIS installer natively on `windows-latest` for `x86_64`
(`x86_64-pc-windows-msvc`). It runs after `release`, like the macOS build, because the
installer bundles `toodo-v<version>-windows-x86_64.zip` from the published release. It runs
on both channels without any secret. `desktop-release` uploads to the release `v<version>`:

- `toodo-desktop-v<version>-windows-x86_64-setup.exe` with its
  `toodo-desktop-v<version>-windows-x86_64-setup.exe.sha256` (the same line format as the
  server assets).
- `toodo-desktop-v<version>-windows-x86_64-setup.exe.sig`, only when signed.

The setup exe is the Windows updater artifact. Signing needs the same three values as the
AppImage: `TAURI_SIGNING_PRIVATE_KEY`, `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`, and
`TAURI_UPDATER_PUBKEY`. With all three, `plan` sets `updater=true`, Tauri writes the `.sig`,
and `windows-x86_64` joins the one `latest.json` beside the darwin and Linux entries. The job
fails if the `.sig` is missing then. Without them, the build sets
`bundle.createUpdaterArtifacts` to `false`, so the installer is unsigned and gets no
`latest.json` entry.

Before the upload, the job smoke-tests the installer without starting the app. It runs the
setup exe with `/S` (a silent per-user install) and requires exit code 0, then checks that
`%LOCALAPPDATA%\Toodo\toodo-desktop.exe` exists and that exactly one uninstall entry named
`Toodo` sits under `HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall`, and that
`HKCU\Software\Classes\toodo\shell\open\command` points to `toodo-desktop.exe`. It runs that
entry's uninstaller with `/S`, requires exit code 0, and waits up to 60 seconds for the exe,
entry, and `HKCU\Software\Classes\toodo` key to go, since the NSIS uninstaller finishes from
a temporary copy. Any failure fails the job.

Neither the installer nor the app exe is Authenticode-signed yet.

## Windows Installer

`tauri.windows.conf.json` builds only the NSIS installer (`bundle.targets` `["nsis"]`); MSI
needs WiX, which runs only on Windows. `installMode` is `currentUser`, so the
`-setup.exe` asks for no administrator rights: it installs the app to
`%LOCALAPPDATA%\Toodo` (Tauri's default, `$LOCALAPPDATA\${PRODUCTNAME}`), or to the folder
of a previous install, and records it under `HKCU`.

Uninstalling the app leaves the local server alone by default, as quitting it does. The
`NSIS_HOOK_PREUNINSTALL` hook in `desktop/windows/installer-hooks.nsh` asks **Also remove the
local Toodo server?** (default **No**) when `%LOCALAPPDATA%\Programs\toodo\bin\toodo.exe`
exists and a person runs the uninstall: not silent (`/S`), not passive (`/P`), and not the
updater replacing the app (`/UPDATE`). **Yes** runs that `toodo.exe uninstall` and waits:
the service, logon task, and release go, and the data directory stays, as with
`server_uninstall`. A failure is written to the uninstall log and the app's uninstall goes
on.

CI builds the installer natively on `windows-latest` (see [Windows Release](#windows-release)).
Locally, the Windows app can be cross-built on macOS with `cargo-xwin`:

```sh
brew install nsis llvm
cargo install --locked cargo-xwin
rustup target add x86_64-pc-windows-msvc
cd desktop
npm run tauri build -- --runner cargo-xwin --target x86_64-pc-windows-msvc
```

The installer lands in
`desktop/target/x86_64-pc-windows-msvc/release/bundle/nsis/Toodo_<version>_x64-setup.exe`.
It isn't Authenticode-signed yet.

## Local Server

`server_install` and `server_update` call `ensure_server(source, mode, host)`. The source is
the release archive bundled with the app (`<resource_dir>/server/toodo-v<version>-<platform>.<ext>`)
when there is one, else the GitHub release of the app's own version, so the app and the server
it installs move together.

- **Verification**: a downloaded release must be a published version (`X.Y.Z` or
  `X.Y.Z-dev.N`), comes with its `.sha256`, and must match it; on Windows that's
  `toodo-v<version>-windows-x86_64.zip` and `.zip.sha256`. A bundled archive is checked when
  the build stages it and then ships inside the app, covered by its code signature (the
  Windows app isn't Authenticode-signed yet), so it needs no checksum. Server release
  archives carry no signature of their own: the `.sha256` fetched over HTTPS from GitHub is
  the check. Extraction refuses entries and links that would land outside the staging
  directory, and the staged `toodo --version` must report the expected version.
- **Downgrade guard**: `server_install` refuses a staged version older than the installed one
  and runs the same version again to repair the install. `server_update` leaves an installed
  server of the same or a newer version alone, since the server also updates itself on its
  channel.
- **Install**: the staged release's own `toodo init` copies it to `~/.local/lib/toodo` and
  registers the per-user service (`host/src/install.ts`). On Windows it copies it to
  `%LOCALAPPDATA%\Programs\toodo` (fallback `<home>\AppData\Local\Programs\toodo`), writes
  `install.json` to `%APPDATA%\toodo` (fallback `<home>\AppData\Roaming\toodo`), registers
  the user's logon task `\toodo\toodo-server-<user>` (`"manager": "task"`; see
  [server.md](server.md)), and starts it. Home is `HOME`,
  else `USERPROFILE`, else the OS home.
- **Update**: the staged release's own `toodo init` does it, with `--no-service` when
  `install.json` names the `process` manager, so a server run as a background process stays
  one, as `toodo update` keeps it. On Windows it stops the
  `\toodo\toodo-server-<user>` task and its server processes, replaces the release, and starts the
  task again. The staging directory is removed however it ends. Only one install or update
  runs at a time.

At startup the app looks for a bundled archive and, without blocking the window, updates an
already installed server when the bundled version is newer. A notification reports the
installed version or the failure. A build with no bundled archive, or an installed server
that is current or newer, is left alone, except that an installed server that does not
answer `toodo status` is started with `toodo start`, so a server stopped with `toodo stop`
is back at the next launch; a failed start is reported by a notification, and no start runs
while an update does. The local server is installed only when the user chooses **Start Toodo
on this computer**.

A failed install, update, or start is also kept, with the tail of the `toodo` output, until the
next one succeeds, and `server_status` returns it as `error`. While `error` is set and the server
is not running, the first screen shows it with a retry button that calls `server_install` again.

`server_status` reads `install.json` under `$XDG_CONFIG_HOME/toodo` (default
`~/.config/toodo`), or `%APPDATA%\toodo` on Windows, runs the installed `toodo --version`,
and treats `toodo status` exiting 0 as running. Its `service` is `systemd`, `launchd`, `task`
(the Windows logon task), or `process`, or `null` when the server isn't installed or its manager isn't recorded; `linger` is `true` or `false` for a Linux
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

## Downloads on toodo.dev

The Install section of [toodo.dev](https://toodo.dev/#install) offers the app for each OS,
so people who don't use a terminal get the server through the app's
[Local Server](#local-server) install. The site Worker (`site/src/downloads.ts`) serves:

- `GET /download/<target>`: a `302` to the GitHub release asset of the target's newest build,
  or a plain-text `404` while no release carries it (or the target is unknown), and `502` when
  GitHub can't be read.
- `GET /api/v1/downloads`: one entry per target, `{ target, available: true, version,
  prerelease, asset, size, url }` or `{ target, available: false }`, where `url` is the
  `https://toodo.dev/download/<target>` link.

Both are cached for five minutes. The newest non-draft stable release carrying the asset wins;
without one, the newest prerelease carrying it does. The page shows only available targets and
highlights the visitor's OS.

Target ids: `windows-x86_64`, `macos-aarch64`, `macos-x86_64`, `linux-x86_64-appimage`,
`linux-x86_64-deb`, `linux-x86_64-rpm`, `linux-aarch64-appimage`, `linux-aarch64-deb`, and
`linux-aarch64-rpm`. The macOS targets stay unavailable until a signed DMG is published.

## Per-OS Follow-ups

This crate is the shared core. Each platform's packaging comes later:

- **macOS**: CI builds the signed, notarized DMG and the updater artifacts (see
  [macOS Release](#macos-release)). No signed DMG is published yet, so toodo.dev lists macOS
  as not released. A universal build isn't released.
- **Windows**: the shell installs and updates the server and its logon task, and CI builds
  and smoke-tests the per-user NSIS installer and its updater artifact (see
  [Windows Release](#windows-release)). Authenticode signing remains.
- **Linux**: CI builds the AppImage, deb, and rpm (see [Linux Release](#linux-release)).
  Repository hosting for deb and rpm isn't set up.
- CI builds the macOS, Linux, and Windows apps. Authenticode signing, store releases, and a
  push gateway aren't part of the shell yet.

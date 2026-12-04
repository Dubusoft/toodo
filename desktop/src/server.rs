//! The local Toodo server the shell installs and updates. A release archive, bundled with the
//! app or downloaded from GitHub, is verified and unpacked in a temporary directory, and its
//! own `toodo init` copies it to the lib directory and registers the per-user service
//! (host/src/install.ts): ~/.local/lib/toodo with a systemd or launchd service on Linux and
//! macOS, %LOCALAPPDATA%\Programs\toodo with the logon task \toodo\toodo-server-<user> on Windows. Its
//! install.json lies in toodo's config directory, ~/.config/toodo or %APPDATA%\toodo. The app
//! never runs the server as its child: it only runs one-shot `toodo` commands.

mod archive;
mod linux_env;
pub mod remote;
mod version;

use std::cmp::Ordering;
use std::env;
use std::ffi::OsString;
use std::fs::{self, File};
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::Mutex as StdMutex;
use std::thread;
use std::time::{Duration, Instant};

use tauri::async_runtime::Mutex;
use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;
use tempfile::TempDir;

pub use version::Version;

const RELEASES: &str = "https://github.com/Dubusoft/toodo/releases/download";
const EXE: &str = if cfg!(windows) { "toodo.exe" } else { "toodo" };
const VERSION_TIMEOUT: Duration = Duration::from_secs(30);
/// `toodo status` waits on the server's HTTP answer, which has no timeout of its own.
const STATUS_TIMEOUT: Duration = Duration::from_secs(10);
/// `toodo start` waits up to 30 s for the server to answer (HEALTH_SECONDS of host/src/install.ts).
const START_TIMEOUT: Duration = Duration::from_secs(60);
const LOGINCTL_TIMEOUT: Duration = Duration::from_secs(10);
/// `loginctl enable-linger` may wait on a polkit prompt the person answers.
const ENABLE_LINGER_TIMEOUT: Duration = Duration::from_secs(120);
const TAIL_LINES: usize = 20;

#[derive(Debug, thiserror::Error)]
pub enum ServerError {
    #[error("a server install or update is already running")]
    Busy,
    #[error("Toodo has no server release for {0}")]
    UnsupportedPlatform(String),
    #[error("{0:?} is not a published Toodo version")]
    BadVersion(String),
    #[error("could not download {url}: {source}")]
    Download {
        url: String,
        source: Box<ureq::Error>,
    },
    #[error("{0} holds no SHA-256")]
    BadChecksum(String),
    #[error("SHA-256 mismatch for {asset}: expected {expected}, got {actual}")]
    ChecksumMismatch {
        asset: String,
        expected: String,
        actual: String,
    },
    #[error("{0} is not a .tar.gz or .zip release archive")]
    UnknownArchive(String),
    #[error("refusing the archive entry {0}: it would land outside the staging directory")]
    UnsafeEntry(String),
    #[error("could not read the zip archive: {0}")]
    Zip(#[from] zip::result::ZipError),
    #[error("{context}: {source}")]
    Io { context: String, source: io::Error },
    #[error("the staged toodo --version printed {0:?}, not a toodo version")]
    UnreadableVersion(String),
    #[error("the release archive holds toodo {found}, expected {expected}")]
    WrongVersion { expected: Version, found: Version },
    #[error("refusing to replace the installed server {installed} with the older {staged}")]
    Downgrade { staged: Version, installed: Version },
    #[error("{command} failed ({status}):\n{tail}")]
    Failed {
        command: &'static str,
        status: String,
        tail: String,
    },
    #[error("no Toodo server is installed")]
    NotInstalled,
}

pub(crate) fn io_error(context: impl Into<String>, source: io::Error) -> ServerError {
    ServerError::Io {
        context: context.into(),
        source,
    }
}

/// Where the server release comes from.
#[derive(Clone, Debug)]
pub enum ServerSource {
    /// A release archive already on disk, checked against `sha256` when it is given.
    Archive {
        path: PathBuf,
        sha256: Option<String>,
    },
    /// The release asset of this version, downloaded with its `.sha256` and checked against it.
    Release { version: String },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    /// Installs even the version already installed, so `toodo init` repairs the install.
    Install,
    /// Leaves an install of the same or a newer version alone: the server updates itself too.
    Update,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Outcome {
    Installed(Version),
    AlreadyCurrent(Version),
}

/// What `ensure_server` needs from the machine, so tests run without network or an install.
pub trait Host {
    /// Saves the body of an HTTPS GET of `url` to `to`.
    fn download(&self, url: &str, to: &Path) -> Result<(), ServerError>;
    /// The installed server's version; None when none is installed or it does not run.
    fn installed_version(&self) -> Option<Version>;
    /// Runs `toodo init` of the staged release.
    fn init(&self, toodo: &Path) -> Result<(), ServerError>;
}

/// The real machine: GitHub over HTTPS and the per-user install of host/src/install.ts (a
/// systemd or launchd service, or the Windows logon task).
pub struct System {
    agent: ureq::Agent,
}

impl System {
    pub fn new(app_version: &str) -> Self {
        let agent = ureq::Agent::config_builder()
            .user_agent(format!("toodo-desktop/{app_version}"))
            .timeout_connect(Some(Duration::from_secs(30)))
            .timeout_recv_response(Some(Duration::from_secs(60)))
            .build()
            .into();
        Self { agent }
    }
}

impl Host for System {
    fn download(&self, url: &str, to: &Path) -> Result<(), ServerError> {
        let mut response = self
            .agent
            .get(url)
            .call()
            .map_err(|source| ServerError::Download {
                url: url.to_owned(),
                source: Box::new(source),
            })?;
        let context = || format!("could not download {url} to {}", to.display());
        let mut file = File::create(to).map_err(|err| io_error(context(), err))?;
        // A release archive is far above ureq's default 10 MB body limit.
        let mut body = response.body_mut().with_config().limit(u64::MAX).reader();
        io::copy(&mut body, &mut file).map_err(|err| io_error(context(), err))?;
        Ok(())
    }

    fn installed_version(&self) -> Option<Version> {
        let toodo = installed_toodo()?;
        read_version(&toodo)
            .inspect_err(|err| log::warn!("server: installed version unknown: {err}"))
            .ok()
    }

    fn init(&self, toodo: &Path) -> Result<(), ServerError> {
        run_init(toodo)
    }
}

/// Installs the release of `source` with its own `toodo init`, unless the same or a newer version
/// is installed already: `Mode::Update` leaves it alone, and `Mode::Install` refuses to downgrade
/// it. Blocks; the staging directory is removed however it ends.
pub fn ensure_server(
    source: &ServerSource,
    mode: Mode,
    host: &dyn Host,
) -> Result<Outcome, ServerError> {
    let staged = stage(source, host)?;
    if let Some(installed) = host.installed_version() {
        match staged.version.cmp(&installed) {
            Ordering::Less | Ordering::Equal if mode == Mode::Update => {
                return Ok(Outcome::AlreadyCurrent(installed));
            }
            Ordering::Less => {
                return Err(ServerError::Downgrade {
                    staged: staged.version,
                    installed,
                });
            }
            _ => {}
        }
    }
    host.init(&staged.toodo)?;
    Ok(Outcome::Installed(staged.version))
}

/// A release unpacked in a temporary directory, which is removed when this is dropped.
struct Staged {
    _dir: TempDir,
    toodo: PathBuf,
    version: Version,
}

fn stage(source: &ServerSource, host: &dyn Host) -> Result<Staged, ServerError> {
    let dir = tempfile::Builder::new()
        .prefix("toodo-server-")
        .tempdir()
        .map_err(|err| io_error("could not create a staging directory", err))?;
    let (archive, sha256, expected) = match source {
        ServerSource::Archive { path, sha256 } => {
            let sha256 = sha256
                .as_deref()
                .map(|text| {
                    archive::parse_sha256(text)
                        .ok_or_else(|| ServerError::BadChecksum(format!("{text:?}")))
                })
                .transpose()?;
            (path.clone(), sha256, None)
        }
        ServerSource::Release { version } => {
            let parsed = Version::parse(version)
                .filter(Version::is_published)
                .ok_or_else(|| ServerError::BadVersion(version.clone()))?;
            let platform = platform()?;
            let asset = format!("toodo-v{parsed}-{platform}.{}", archive_ext(platform));
            let url = format!("{RELEASES}/v{parsed}/{asset}");
            let archive = dir.path().join(&asset);
            host.download(&url, &archive)?;
            let sums = dir.path().join(format!("{asset}.sha256"));
            host.download(&format!("{url}.sha256"), &sums)?;
            let text = fs::read_to_string(&sums)
                .map_err(|err| io_error(format!("could not read {asset}.sha256"), err))?;
            let sha256 = archive::parse_sha256(&text)
                .ok_or_else(|| ServerError::BadChecksum(format!("{asset}.sha256")))?;
            (archive, Some(sha256), Some(parsed))
        }
    };
    if let Some(expected) = sha256 {
        let actual = archive::sha256_file(&archive)?;
        if actual != expected {
            return Err(ServerError::ChecksumMismatch {
                asset: archive.display().to_string(),
                expected,
                actual,
            });
        }
    }
    let unpacked = dir.path().join("unpacked");
    fs::create_dir(&unpacked).map_err(|err| io_error("could not create a staging directory", err))?;
    archive::extract(&archive, &unpacked)?;
    let toodo = unpacked.join("bin").join(EXE);
    let version = read_version(&toodo)?;
    if let Some(expected) = expected
        && version != expected
    {
        return Err(ServerError::WrongVersion {
            expected,
            found: version,
        });
    }
    Ok(Staged {
        _dir: dir,
        toodo,
        version,
    })
}

/// The platform part of a release asset name (scripts/package-release.sh).
fn platform() -> Result<&'static str, ServerError> {
    Ok(match (env::consts::OS, env::consts::ARCH) {
        ("linux", "x86_64") if musl() => "linux-x86_64-musl",
        ("linux", "x86_64") => "linux-x86_64",
        ("linux", "aarch64") if musl() => "linux-aarch64-musl",
        ("linux", "aarch64") => "linux-aarch64",
        ("macos", "x86_64") => "darwin-x86_64",
        ("macos", "aarch64") => "darwin-aarch64",
        ("windows", "x86_64") => "windows-x86_64",
        (os, arch) => return Err(ServerError::UnsupportedPlatform(format!("{os}-{arch}"))),
    })
}

/// Musl as scripts/install.sh detects it: a musl loader in /lib, or `ldd --version` naming musl.
fn musl() -> bool {
    let loader = fs::read_dir("/lib").is_ok_and(|entries| {
        entries
            .flatten()
            .any(|entry| entry.file_name().to_string_lossy().starts_with("ld-musl-"))
    });
    loader
        || Command::new("ldd")
            .arg("--version")
            .output()
            .is_ok_and(|out| {
                let text = [out.stdout, out.stderr].concat();
                String::from_utf8_lossy(&text).to_lowercase().contains("musl")
            })
}

fn archive_ext(platform: &str) -> &'static str {
    if platform.starts_with("windows") {
        "zip"
    } else {
        "tar.gz"
    }
}

/// The release archive bundled with the app for this platform,
/// `<resource_dir>/server/toodo-v<version>-<platform>.<ext>`, if there is one.
pub fn bundled_archive(resource_dir: &Path) -> Option<PathBuf> {
    let platform = platform().ok()?;
    let suffix = format!("-{platform}.{}", archive_ext(platform));
    fs::read_dir(resource_dir.join("server"))
        .ok()?
        .flatten()
        .map(|entry| entry.path())
        .find(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with("toodo-v") && name.ends_with(&suffix))
        })
}

/// The version in the file name of a bundled archive, `toodo-v<version>-<platform>.<ext>`.
fn bundled_version(archive: &Path) -> Option<Version> {
    let platform = platform().ok()?;
    let suffix = format!("-{platform}.{}", archive_ext(platform));
    archive
        .file_name()?
        .to_str()?
        .strip_prefix("toodo-v")?
        .strip_suffix(&suffix)
        .and_then(Version::parse)
}

/// What the app does at startup about the server it bundles: update the installed one when it
/// is older, else leave it alone. It never installs a server that is not installed: that
/// happens only when the user chooses this computer (`server_install`).
fn startup_mode(bundled: &Version, installed: Option<&Version>) -> Option<Mode> {
    installed.and_then(|installed| (installed < bundled).then_some(Mode::Update))
}

/// The bundled archive, else the release of the app's own version: the app and the server it
/// installs move together.
fn source_for(app: &AppHandle) -> ServerSource {
    match app
        .path()
        .resource_dir()
        .ok()
        .and_then(|dir| bundled_archive(&dir))
    {
        // The app's code signature covers its resources, so the bundled archive needs no checksum.
        Some(path) => ServerSource::Archive { path, sha256: None },
        None => ServerSource::Release {
            version: app.package_info().version.to_string(),
        },
    }
}

/// The non-empty value of the variable `name` from `var`, as a path.
fn var_path(var: &impl Fn(&str) -> Option<OsString>, name: &str) -> Option<PathBuf> {
    var(name)
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

/// HOME, else USERPROFILE (Windows sets no HOME), else `os_home` (`homeOf` of
/// host/src/install.ts).
fn home_from(
    var: impl Fn(&str) -> Option<OsString>,
    os_home: impl FnOnce() -> Option<PathBuf>,
) -> Option<PathBuf> {
    var_path(&var, "HOME")
        .or_else(|| var_path(&var, "USERPROFILE"))
        .or_else(os_home)
}

/// toodo's config directory, which holds install.json (`toodoConfigDir` of
/// server/src/home/install-record.ts): %APPDATA%\toodo on Windows, else
/// $XDG_CONFIG_HOME/toodo, each from `home` when the variable is missing.
fn config_dir_from(
    var: impl Fn(&str) -> Option<OsString>,
    home: Option<&Path>,
    windows: bool,
) -> Option<PathBuf> {
    let config = if windows {
        var_path(&var, "APPDATA").or_else(|| home.map(|home| home.join("AppData").join("Roaming")))
    } else {
        var_path(&var, "XDG_CONFIG_HOME").or_else(|| home.map(|home| home.join(".config")))
    }?;
    Some(config.join("toodo"))
}

/// The lib directory `toodo init` copies the release to when install.json names none:
/// %LOCALAPPDATA%\Programs\toodo on Windows (%LOCALAPPDATA% from `home` when it is missing),
/// else ~/.local/lib/toodo.
fn default_lib_from(
    var: impl Fn(&str) -> Option<OsString>,
    home: Option<&Path>,
    windows: bool,
) -> Option<PathBuf> {
    if windows {
        let local = var_path(&var, "LOCALAPPDATA")
            .or_else(|| home.map(|home| home.join("AppData").join("Local")))?;
        Some(local.join("Programs").join("toodo"))
    } else {
        home.map(|home| home.join(".local").join("lib").join("toodo"))
    }
}

/// The process environment as a variable lookup.
fn process_var(name: &str) -> Option<OsString> {
    env::var_os(name)
}

/// The user's home directory, as host/src/install.ts reads it.
fn home() -> Option<PathBuf> {
    home_from(process_var, env::home_dir)
}

/// `<config>/toodo/install.json`, which `toodo init` writes (`paths()` of host/src/install.ts).
fn install_record() -> Option<PathBuf> {
    let config = config_dir_from(process_var, home().as_deref(), cfg!(windows))?;
    Some(config.join("install.json"))
}

fn read_install_record() -> Result<serde_json::Value, String> {
    let path = install_record().ok_or_else(|| ServerError::NotInstalled.to_string())?;
    let text = fs::read_to_string(&path)
        .map_err(|err| format!("could not read {}: {err}", path.display()))?;
    serde_json::from_str(&text)
        .map_err(|err| format!("could not parse {}: {err}", path.display()))
}

/// The installed `toodo`, in the `lib` that install.json names, else in the default lib
/// directory of this platform; None when it is not installed.
fn installed_toodo() -> Option<PathBuf> {
    let install = read_install_record().ok()?;
    let lib = install["lib"]
        .as_str()
        .map(PathBuf::from)
        .or_else(|| default_lib_from(process_var, home().as_deref(), cfg!(windows)))?;
    Some(lib.join("bin").join(EXE))
}

/// The service manager `toodo init` picked (`manager` in install.json, `pickManager` of
/// host/src/install.ts).
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Service {
    Systemd,
    Launchd,
    /// The Windows logon task \toodo\toodo-server-<user>, one per Windows user (`taskName` of
    /// host/src/install.ts). The app reaches it only through `toodo start`, `status`, and
    /// `uninstall`, which name it.
    Task,
    Process,
}

impl Service {
    /// The service of an install.json `manager`; None for one this app does not know.
    fn from_manager(manager: &str) -> Option<Self> {
        match manager {
            "systemd" => Some(Self::Systemd),
            "launchd" => Some(Self::Launchd),
            "task" => Some(Self::Task),
            "process" => Some(Self::Process),
            _ => None,
        }
    }
}

fn installed_service() -> Option<Service> {
    let install = read_install_record().ok()?;
    Service::from_manager(install["manager"].as_str()?)
}

fn command(program: &Path) -> Command {
    let mut command = Command::new(program);
    if cfg!(target_os = "linux") {
        linux_env::leave_appimage(&mut command);
    }
    // Keeps a console window from flashing up for each command.
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command.stdin(Stdio::null());
    command
}

/// Runs `command` with its output captured, killing it after `timeout`. Only for commands
/// that print a few lines: output beyond the pipe buffer would stall the command until then.
fn output_within(command: &mut Command, timeout: Duration) -> io::Result<Output> {
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let deadline = Instant::now() + timeout;
    while child.try_wait()?.is_none() {
        if Instant::now() >= deadline {
            child.kill()?;
            child.wait()?;
            return Err(io::Error::new(
                io::ErrorKind::TimedOut,
                format!("no exit within {} s", timeout.as_secs()),
            ));
        }
        thread::sleep(Duration::from_millis(50));
    }
    child.wait_with_output()
}

/// The version `toodo --version` reports (`toodo <version>`).
fn read_version(toodo: &Path) -> Result<Version, ServerError> {
    let out = output_within(command(toodo).arg("--version"), VERSION_TIMEOUT)
        .map_err(|err| io_error(format!("could not run {} --version", toodo.display()), err))?;
    let text = String::from_utf8_lossy(&out.stdout).trim().to_owned();
    text.strip_prefix("toodo ")
        .and_then(Version::parse)
        .filter(|_| out.status.success())
        .ok_or(ServerError::UnreadableVersion(text))
}

/// Ok when `command` exited 0, else `ServerError::Failed` with the tail of its output.
fn check(out: Output, command: &'static str) -> Result<(), ServerError> {
    if out.status.success() {
        return Ok(());
    }
    let text = String::from_utf8_lossy(&[out.stdout, out.stderr].concat()).into_owned();
    let lines: Vec<&str> = text.trim_end().lines().collect();
    Err(ServerError::Failed {
        command,
        status: out.status.to_string(),
        tail: lines[lines.len().saturating_sub(TAIL_LINES)..].join("\n"),
    })
}

/// `toodo start` of the installed server: boots it out and back in, then waits until it answers.
fn run_start(toodo: &Path) -> Result<(), ServerError> {
    let out = output_within(command(toodo).arg("start"), START_TIMEOUT)
        .map_err(|err| io_error(format!("could not run {} start", toodo.display()), err))?;
    check(out, "toodo start")
}

/// Whether the server answers: `toodo status` exits 0 when it does and 3 when it does not.
fn is_running(toodo: &Path) -> bool {
    output_within(command(toodo).arg("status"), STATUS_TIMEOUT)
        .is_ok_and(|out| out.status.success())
}

/// Runs `start` unless `running` says the server answers; None when it does.
fn start_unless_running(
    running: impl FnOnce() -> bool,
    start: impl FnOnce() -> Result<(), ServerError>,
) -> Option<Result<(), ServerError>> {
    (!running()).then(start)
}

/// Starts the installed server when it is not running, unless an install or update holds
/// `ServerState.running`, which then leaves the server to it.
async fn start_if_down(app: &AppHandle) {
    let state = app.state::<ServerState>();
    let Ok(_running) = state.running.try_lock() else {
        log::info!("server: an install or update is running, not starting the server");
        return;
    };
    let started = tauri::async_runtime::spawn_blocking(|| {
        let toodo = installed_toodo()?;
        start_unless_running(
            || is_running(&toodo),
            || {
                log::info!("server: the installed server is not running, starting it");
                run_start(&toodo)
            },
        )
    })
    .await;
    match started {
        Ok(Some(Ok(()))) => {
            log::info!("server: started the installed server");
            state.set_failure(None);
        }
        Ok(Some(Err(err))) => {
            log::warn!("server: start failed: {err}");
            state.set_failure(Some(format!("Toodo server start failed: {err}")));
            notify(app, format!("Toodo server start failed: {err}"));
        }
        Ok(None) => {}
        Err(err) => log::warn!("server: the server start task failed: {err}"),
    }
}

/// Runs `toodo init`, preserving process management for an installed process-managed server.
fn run_init(toodo: &Path) -> Result<(), ServerError> {
    let out = command(toodo)
        .args(init_args(installed_service()))
        .output()
        .map_err(|err| io_error(format!("could not run {} init", toodo.display()), err))?;
    check(out, "toodo init")
}

/// The `toodo init` arguments: `--no-service` keeps a process-managed install that way, as `toodo update` does.
fn init_args(service: Option<Service>) -> Vec<&'static str> {
    if service == Some(Service::Process) {
        vec!["init", "--no-service"]
    } else {
        vec!["init"]
    }
}

/// `toodo uninstall` of the installed server, without --purge: the data stays.
fn run_uninstall() -> Result<(), ServerError> {
    let toodo = installed_toodo().ok_or(ServerError::NotInstalled)?;
    let out = command(&toodo)
        .arg("uninstall")
        .output()
        .map_err(|err| io_error(format!("could not run {} uninstall", toodo.display()), err))?;
    check(out, "toodo uninstall")
}

/// Whether `loginctl show-user` printed that the user lingers.
fn linger_enabled(output: &str) -> bool {
    output.trim() == "Linger=yes"
}

/// Whether the user's systemd services keep running after logout; None when loginctl cannot tell.
fn linger() -> Option<bool> {
    let user = env::var("USER").ok().filter(|user| !user.is_empty())?;
    let mut loginctl = command(Path::new("loginctl"));
    loginctl.args(["show-user", &user, "--property=Linger"]);
    let out = output_within(&mut loginctl, LOGINCTL_TIMEOUT)
        .inspect_err(|err| log::warn!("server: could not run loginctl show-user: {err}"))
        .ok()?;
    out.status
        .success()
        .then(|| linger_enabled(&String::from_utf8_lossy(&out.stdout)))
}

fn enable_linger() -> Result<(), ServerError> {
    let mut loginctl = command(Path::new("loginctl"));
    loginctl.arg("enable-linger");
    let out = output_within(&mut loginctl, ENABLE_LINGER_TIMEOUT)
        .map_err(|err| io_error("could not run loginctl enable-linger", err))?;
    check(out, "loginctl enable-linger")
}

/// State shared by the server commands, managed by the app.
#[derive(Default)]
pub struct ServerState {
    /// Held while an install or update runs, so only one runs at a time.
    running: Mutex<()>,
    /// The message of the last install, update, or start that failed; cleared when one succeeds.
    failure: StdMutex<Option<String>>,
}

impl ServerState {
    fn set_failure(&self, failure: Option<String>) {
        *self.failure.lock().unwrap_or_else(|err| err.into_inner()) = failure;
    }

    fn failure(&self) -> Option<String> {
        self.failure
            .lock()
            .unwrap_or_else(|err| err.into_inner())
            .clone()
    }
}

#[derive(serde::Serialize)]
pub struct ServerStatus {
    pub installed: bool,
    pub running: bool,
    pub version: Option<String>,
    pub service: Option<Service>,
    /// Only for the systemd user service on Linux.
    pub linger: Option<bool>,
    /// The last install, update, or start failure, with the tail of the `toodo` output; the
    /// install command retries it.
    pub error: Option<String>,
}

/// Runs `ensure_server` for `mode` from the app's source, one install or update at a time, and
/// logs the outcome.
async fn install_or_update(
    app: &AppHandle,
    state: &ServerState,
    mode: Mode,
) -> Result<Outcome, ServerError> {
    let Ok(_running) = state.running.try_lock() else {
        return Err(ServerError::Busy);
    };
    let source = source_for(app);
    let host = System::new(&app.package_info().version.to_string());
    log::info!("server: {mode:?} from {source:?}");
    let outcome = tauri::async_runtime::spawn_blocking(move || ensure_server(&source, mode, &host))
        .await
        .map_err(|err| io_error("the server install task failed", io::Error::other(err)))
        .and_then(|outcome| outcome);
    match &outcome {
        Ok(Outcome::Installed(version)) => {
            log::info!("server: installed {version}");
            state.set_failure(None);
        }
        Ok(Outcome::AlreadyCurrent(version)) => {
            log::info!("server: {version} is current");
            state.set_failure(None);
        }
        Err(err) => {
            log::warn!("server: {mode:?} failed: {err}");
            state.set_failure(Some(err.to_string()));
        }
    }
    outcome
}

/// Updates the installed server when the app bundles a newer one, and starts it when it is
/// down, without blocking the setup. It never installs a missing server, and builds without a
/// bundled archive do nothing.
pub fn ensure_on_startup(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let Some(archive) = app
            .path()
            .resource_dir()
            .ok()
            .and_then(|dir| bundled_archive(&dir))
        else {
            log::info!("server: no bundled server, leaving the installed one alone");
            return;
        };
        let Some(bundled) = bundled_version(&archive) else {
            log::warn!("server: {} names no version", archive.display());
            return;
        };
        let app_version = app.package_info().version.to_string();
        let found = tauri::async_runtime::spawn_blocking(move || {
            let installed = System::new(&app_version).installed_version();
            let has_record = install_record().is_some_and(|record| record.is_file());
            (installed, has_record)
        })
        .await;
        let (installed, has_record) = match found {
            Ok(found) => found,
            Err(err) => {
                log::warn!("server: could not look for the installed server: {err}");
                return;
            }
        };
        let Some(mode) = startup_mode(&bundled, installed.as_ref()) else {
            match &installed {
                Some(installed) => {
                    log::info!(
                        "server: installed {installed} needs no change for the bundled {bundled}"
                    );
                    start_if_down(&app).await;
                }
                None if has_record => log::warn!(
                    "server: install.json exists but its toodo reports no version; leaving it alone"
                ),
                None => log::info!(
                    "server: none installed; it is installed when the user chooses this computer"
                ),
            }
            return;
        };
        let state = app.state::<ServerState>();
        match install_or_update(&app, &state, mode).await {
            Ok(Outcome::Installed(version)) => {
                notify(&app, format!("Toodo server {version} installed"));
            }
            Ok(Outcome::AlreadyCurrent(_)) => {}
            Err(err) => {
                let action = format!("{mode:?}").to_lowercase();
                notify(&app, format!("Toodo server {action} failed: {err}"));
            }
        }
    });
}

/// Shows a desktop notification, logging when it cannot be shown.
fn notify(app: &AppHandle, body: String) {
    if let Err(err) = app
        .notification()
        .builder()
        .title("Toodo")
        .body(body)
        .show()
    {
        log::warn!("server: could not show the notification: {err}");
    }
}

fn status(error: Option<String>) -> ServerStatus {
    let installed = install_record().is_some_and(|record| record.is_file());
    let toodo = installed.then(installed_toodo).flatten();
    let version = toodo
        .as_deref()
        .and_then(|toodo| read_version(toodo).ok())
        .map(|version| version.to_string());
    let running = toodo.is_some_and(|toodo| is_running(&toodo));
    let service = installed.then(installed_service).flatten();
    let linger = (cfg!(target_os = "linux") && service == Some(Service::Systemd))
        .then(linger)
        .flatten();
    ServerStatus {
        installed,
        running,
        version,
        service,
        linger,
        error,
    }
}

#[tauri::command]
pub async fn server_install(
    app: tauri::AppHandle,
    state: tauri::State<'_, ServerState>,
) -> Result<(), String> {
    install_or_update(&app, &state, Mode::Install)
        .await
        .map(drop)
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn server_status(state: tauri::State<'_, ServerState>) -> Result<ServerStatus, String> {
    let error = state.failure();
    tauri::async_runtime::spawn_blocking(move || status(error))
        .await
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn server_update(
    app: tauri::AppHandle,
    state: tauri::State<'_, ServerState>,
) -> Result<(), String> {
    install_or_update(&app, &state, Mode::Update)
        .await
        .map(drop)
        .map_err(|err| err.to_string())
}

#[tauri::command]
pub async fn server_enable_linger() -> Result<(), String> {
    log::info!("server: enabling linger");
    tauri::async_runtime::spawn_blocking(enable_linger)
        .await
        .map_err(|err| err.to_string())?
        .map_err(|err| {
            log::warn!("server: enabling linger failed: {err}");
            err.to_string()
        })
}

#[tauri::command]
pub async fn server_uninstall(state: tauri::State<'_, ServerState>) -> Result<(), String> {
    let Ok(_running) = state.running.try_lock() else {
        return Err(ServerError::Busy.to_string());
    };
    log::info!("server: uninstalling");
    tauri::async_runtime::spawn_blocking(run_uninstall)
        .await
        .map_err(|err| err.to_string())?
        .map_err(|err| {
            log::warn!("server: uninstall failed: {err}");
            err.to_string()
        })?;
    log::info!("server: uninstalled");
    Ok(())
}

#[cfg(all(test, unix))]
mod tests {
    use std::cell::{Cell, RefCell};
    use std::collections::HashMap;

    use super::archive::testing::{Entry, write_tar_gz};
    use super::*;

    #[test]
    fn init_args_preserve_process_management() {
        assert_eq!(init_args(Some(Service::Process)), ["init", "--no-service"]);
        assert_eq!(init_args(None), ["init"]);
        assert_eq!(init_args(Some(Service::Launchd)), ["init"]);
    }

    /// A release archive whose bin/toodo is a shell script reporting `version`.
    fn fake_release(dir: &Path, name: &str, version: &str) -> PathBuf {
        let script = format!(
            "#!/bin/sh\nif [ \"$1\" = --version ]; then echo 'toodo {version}'; exit 0; fi\nexit 9\n"
        );
        let path = dir.join(name);
        write_tar_gz(
            &path,
            &[
                Entry::File {
                    name: "bin/toodo",
                    data: script.as_bytes(),
                    mode: 0o755,
                },
                Entry::File {
                    name: "web/index.html",
                    data: b"<!doctype html>",
                    mode: 0o644,
                },
            ],
        );
        path
    }

    #[derive(Default)]
    struct Fake {
        installed: Option<&'static str>,
        /// The local file served for each URL.
        assets: HashMap<String, PathBuf>,
        inits: RefCell<Vec<PathBuf>>,
    }

    impl Host for Fake {
        fn download(&self, url: &str, to: &Path) -> Result<(), ServerError> {
            let from = self.assets.get(url).unwrap_or_else(|| panic!("unexpected {url}"));
            fs::copy(from, to).unwrap();
            Ok(())
        }

        fn installed_version(&self) -> Option<Version> {
            self.installed.and_then(Version::parse)
        }

        fn init(&self, toodo: &Path) -> Result<(), ServerError> {
            assert!(toodo.is_file(), "init runs the staged toodo");
            self.inits.borrow_mut().push(toodo.to_owned());
            Ok(())
        }
    }

    fn archive_source(path: &Path, sha256: Option<String>) -> ServerSource {
        ServerSource::Archive {
            path: path.to_owned(),
            sha256,
        }
    }

    fn sha256_line(path: &Path) -> String {
        format!(
            "{}  {}\n",
            archive::sha256_file(path).unwrap(),
            path.file_name().unwrap().to_string_lossy()
        )
    }

    /// A Fake serving `archive` as the release asset of `version`, with `sums` as its .sha256.
    fn release_host(dir: &Path, version: &str, archive: &Path, sums: &str) -> Fake {
        let platform = platform().unwrap();
        let asset = format!("toodo-v{version}-{platform}.tar.gz");
        let url = format!("{RELEASES}/v{version}/{asset}");
        let sums_path = dir.join(format!("{asset}.sha256"));
        fs::write(&sums_path, sums).unwrap();
        Fake {
            assets: HashMap::from([
                (url.clone(), archive.to_owned()),
                (format!("{url}.sha256"), sums_path),
            ]),
            ..Fake::default()
        }
    }

    #[test]
    fn archive_with_matching_sha256_is_installed_and_staging_removed() {
        let dir = tempfile::tempdir().unwrap();
        let archive = fake_release(dir.path(), "toodo.tar.gz", "2.1.0");
        let host = Fake::default();
        let source = archive_source(&archive, Some(sha256_line(&archive)));
        let outcome = ensure_server(&source, Mode::Install, &host).unwrap();
        assert_eq!(outcome, Outcome::Installed(Version::parse("2.1.0").unwrap()));
        let inits = host.inits.borrow();
        assert_eq!(inits.len(), 1);
        assert!(!inits[0].exists(), "the staging directory is removed");
    }

    #[test]
    fn archive_with_mismatched_sha256_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let archive = fake_release(dir.path(), "toodo.tar.gz", "2.1.0");
        let host = Fake::default();
        let source = archive_source(&archive, Some("0".repeat(64)));
        let err = ensure_server(&source, Mode::Install, &host).unwrap_err();
        assert!(matches!(err, ServerError::ChecksumMismatch { .. }), "{err}");
        assert!(host.inits.borrow().is_empty());
    }

    #[test]
    fn release_is_downloaded_and_verified() {
        let dir = tempfile::tempdir().unwrap();
        let archive = fake_release(dir.path(), "built.tar.gz", "2.0.1-dev.391");
        let host = release_host(dir.path(), "2.0.1-dev.391", &archive, &sha256_line(&archive));
        let source = ServerSource::Release {
            version: "2.0.1-dev.391".into(),
        };
        let outcome = ensure_server(&source, Mode::Install, &host).unwrap();
        assert_eq!(outcome, Outcome::Installed(Version::parse("2.0.1-dev.391").unwrap()));
        assert_eq!(host.inits.borrow().len(), 1);
    }

    #[test]
    fn release_with_mismatched_sha256_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let archive = fake_release(dir.path(), "built.tar.gz", "2.1.0");
        let other = fake_release(dir.path(), "other.tar.gz", "2.1.1");
        let host = release_host(dir.path(), "2.1.0", &archive, &sha256_line(&other));
        let source = ServerSource::Release {
            version: "2.1.0".into(),
        };
        let err = ensure_server(&source, Mode::Install, &host).unwrap_err();
        assert!(matches!(err, ServerError::ChecksumMismatch { .. }), "{err}");
        assert!(host.inits.borrow().is_empty());
    }

    #[test]
    fn release_holding_another_version_is_rejected() {
        let dir = tempfile::tempdir().unwrap();
        let archive = fake_release(dir.path(), "built.tar.gz", "2.0.9");
        let host = release_host(dir.path(), "2.1.0", &archive, &sha256_line(&archive));
        let source = ServerSource::Release {
            version: "2.1.0".into(),
        };
        let err = ensure_server(&source, Mode::Install, &host).unwrap_err();
        assert!(matches!(err, ServerError::WrongVersion { .. }), "{err}");
        assert!(host.inits.borrow().is_empty());
    }

    #[test]
    fn unpublished_release_version_is_refused_before_downloading() {
        let host = Fake::default();
        let source = ServerSource::Release {
            version: "2.1.0-rc.1".into(),
        };
        let err = ensure_server(&source, Mode::Install, &host).unwrap_err();
        assert!(matches!(err, ServerError::BadVersion(_)), "{err}");
    }

    #[test]
    fn install_refuses_a_downgrade() {
        let dir = tempfile::tempdir().unwrap();
        let archive = fake_release(dir.path(), "toodo.tar.gz", "2.0.1-dev.389");
        let host = Fake {
            installed: Some("2.0.1-dev.391"),
            ..Fake::default()
        };
        let err = ensure_server(&archive_source(&archive, None), Mode::Install, &host).unwrap_err();
        assert_eq!(
            err.to_string(),
            "refusing to replace the installed server 2.0.1-dev.391 with the older 2.0.1-dev.389"
        );
        assert!(host.inits.borrow().is_empty());
    }

    #[test]
    fn update_leaves_a_newer_installed_server_alone() {
        let dir = tempfile::tempdir().unwrap();
        let archive = fake_release(dir.path(), "toodo.tar.gz", "2.0.1-dev.389");
        let host = Fake {
            installed: Some("2.0.1-dev.391"),
            ..Fake::default()
        };
        let outcome = ensure_server(&archive_source(&archive, None), Mode::Update, &host).unwrap();
        assert_eq!(outcome, Outcome::AlreadyCurrent(Version::parse("2.0.1-dev.391").unwrap()));
        assert!(host.inits.borrow().is_empty());
    }

    #[test]
    fn update_to_the_installed_version_is_already_current() {
        let dir = tempfile::tempdir().unwrap();
        let archive = fake_release(dir.path(), "toodo.tar.gz", "2.1.0");
        let host = Fake {
            installed: Some("2.1.0"),
            ..Fake::default()
        };
        let outcome = ensure_server(&archive_source(&archive, None), Mode::Update, &host).unwrap();
        assert_eq!(outcome, Outcome::AlreadyCurrent(Version::parse("2.1.0").unwrap()));
        assert!(host.inits.borrow().is_empty());
    }

    #[test]
    fn install_of_the_installed_version_runs_init_again() {
        let dir = tempfile::tempdir().unwrap();
        let archive = fake_release(dir.path(), "toodo.tar.gz", "2.1.0");
        let host = Fake {
            installed: Some("2.1.0"),
            ..Fake::default()
        };
        let outcome = ensure_server(&archive_source(&archive, None), Mode::Install, &host).unwrap();
        assert_eq!(outcome, Outcome::Installed(Version::parse("2.1.0").unwrap()));
        assert_eq!(host.inits.borrow().len(), 1);
    }

    #[test]
    fn update_to_a_newer_version_runs_init() {
        let dir = tempfile::tempdir().unwrap();
        let archive = fake_release(dir.path(), "toodo.tar.gz", "2.0.1");
        let host = Fake {
            installed: Some("2.0.1-dev.391"),
            ..Fake::default()
        };
        let outcome = ensure_server(&archive_source(&archive, None), Mode::Update, &host).unwrap();
        assert_eq!(outcome, Outcome::Installed(Version::parse("2.0.1").unwrap()));
        assert_eq!(host.inits.borrow().len(), 1);
    }

    #[test]
    fn failed_init_reports_the_tail_of_its_output() {
        let dir = tempfile::tempdir().unwrap();
        let toodo = dir.path().join("toodo");
        let lines: String = (1..=30).map(|n| format!("echo line {n}\n")).collect();
        fs::write(&toodo, format!("#!/bin/sh\n{lines}echo broken >&2\nexit 1\n")).unwrap();
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&toodo, fs::Permissions::from_mode(0o755)).unwrap();
        let err = run_init(&toodo).unwrap_err();
        let ServerError::Failed { command, status, tail } = &err else {
            panic!("{err}");
        };
        assert_eq!(*command, "toodo init");
        assert!(status.contains('1'), "{status}");
        assert!(tail.ends_with("line 30\nbroken"), "{tail}");
        assert!(!tail.contains("line 11\n"), "{tail}");
        assert_eq!(tail.lines().count(), TAIL_LINES);
    }

    fn start_failure() -> ServerError {
        ServerError::Failed {
            command: "toodo start",
            status: "exit status: 1".into(),
            tail: "no answer".into(),
        }
    }

    #[test]
    fn running_server_is_not_started() {
        let outcome = start_unless_running(|| true, || panic!("start must not run"));
        assert!(outcome.is_none());
    }

    #[test]
    fn server_that_is_down_is_started() {
        let starts = Cell::new(0);
        let outcome = start_unless_running(
            || false,
            || {
                starts.set(starts.get() + 1);
                Ok(())
            },
        );
        assert!(matches!(outcome, Some(Ok(()))));
        assert_eq!(starts.get(), 1);
    }

    #[test]
    fn failed_start_is_surfaced() {
        let err = start_unless_running(|| false, || Err(start_failure()))
            .unwrap()
            .unwrap_err();
        assert_eq!(err.to_string(), "toodo start failed (exit status: 1):\nno answer");
    }

    #[test]
    fn linger_is_on_only_when_loginctl_says_yes() {
        assert!(linger_enabled("Linger=yes\n"));
        assert!(!linger_enabled("Linger=no\n"));
        assert!(!linger_enabled(""));
    }

    /// A variable lookup over `vars`, standing in for the process environment.
    fn vars(vars: &[(&str, &str)]) -> impl Fn(&str) -> Option<OsString> {
        let vars: HashMap<String, OsString> = vars
            .iter()
            .map(|(name, value)| (name.to_string(), OsString::from(value)))
            .collect();
        move |name| vars.get(name).cloned()
    }

    #[test]
    fn home_is_home_else_userprofile_else_the_os_home() {
        let os_home = || Some(PathBuf::from("/os"));
        let both = vars(&[("HOME", "/h"), ("USERPROFILE", "C:\\Users\\a")]);
        assert_eq!(home_from(both, os_home), Some(PathBuf::from("/h")));
        let profile = vars(&[("HOME", ""), ("USERPROFILE", "C:\\Users\\a")]);
        assert_eq!(home_from(profile, os_home), Some(PathBuf::from("C:\\Users\\a")));
        assert_eq!(home_from(vars(&[]), os_home), Some(PathBuf::from("/os")));
    }

    #[test]
    fn config_dir_is_appdata_on_windows_and_xdg_elsewhere() {
        let home = Path::new("/h");
        let set = vars(&[("APPDATA", "/roaming"), ("XDG_CONFIG_HOME", "/xdg")]);
        let windows = config_dir_from(&set, Some(home), true);
        assert_eq!(windows, Some(Path::new("/roaming").join("toodo")));
        let unix = config_dir_from(&set, Some(home), false);
        assert_eq!(unix, Some(Path::new("/xdg").join("toodo")));
        let unset = vars(&[("APPDATA", "")]);
        assert_eq!(
            config_dir_from(&unset, Some(home), true),
            Some(home.join("AppData").join("Roaming").join("toodo"))
        );
        assert_eq!(
            config_dir_from(&unset, Some(home), false),
            Some(home.join(".config").join("toodo"))
        );
        assert_eq!(config_dir_from(&unset, None, true), None);
    }

    #[test]
    fn default_lib_is_local_programs_on_windows_and_local_lib_elsewhere() {
        let home = Path::new("/h");
        let set = vars(&[("LOCALAPPDATA", "/local")]);
        assert_eq!(
            default_lib_from(&set, Some(home), true),
            Some(Path::new("/local").join("Programs").join("toodo"))
        );
        assert_eq!(
            default_lib_from(vars(&[]), Some(home), true),
            Some(home.join("AppData").join("Local").join("Programs").join("toodo"))
        );
        assert_eq!(
            default_lib_from(&set, Some(home), false),
            Some(home.join(".local").join("lib").join("toodo"))
        );
        assert_eq!(default_lib_from(vars(&[]), None, false), None);
    }

    #[test]
    fn manager_names_its_service() {
        assert_eq!(Service::from_manager("task"), Some(Service::Task));
        assert_eq!(Service::from_manager("systemd"), Some(Service::Systemd));
        assert_eq!(Service::from_manager("launchd"), Some(Service::Launchd));
        assert_eq!(Service::from_manager("process"), Some(Service::Process));
        assert_eq!(Service::from_manager("cron"), None);
        assert_eq!(serde_json::to_value(Service::Task).unwrap(), "task");
    }

    #[test]
    fn bundled_archive_of_this_platform_is_found() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(bundled_archive(dir.path()), None);
        let server = dir.path().join("server");
        fs::create_dir(&server).unwrap();
        let platform = platform().unwrap();
        fs::write(server.join("toodo-v2.1.0-windows-arm64.zip"), "").unwrap();
        let ours = server.join(format!("toodo-v2.1.0-{platform}.{}", archive_ext(platform)));
        fs::write(&ours, "").unwrap();
        assert_eq!(bundled_archive(dir.path()), Some(ours));
    }

    #[test]
    fn bundled_version_is_read_from_the_archive_name() {
        let platform = platform().unwrap();
        let ext = archive_ext(platform);
        let named = |name: String| bundled_version(Path::new(&name));
        assert_eq!(
            named(format!("toodo-v2.0.1-dev.396-{platform}.{ext}")),
            Version::parse("2.0.1-dev.396")
        );
        assert_eq!(
            named(format!("toodo-v2.1.0-{platform}.{ext}")),
            Version::parse("2.1.0")
        );
        assert_eq!(named(format!("toodo-v2.1.0-windows-arm64.{ext}")), None);
        assert_eq!(named(format!("toodo-vnext-{platform}.{ext}")), None);
    }

    #[test]
    fn startup_updates_or_leaves_the_server_alone() {
        let v = |text: &str| Version::parse(text).unwrap();
        let bundled = v("2.1.0");
        let decide = |installed: Option<&str>| startup_mode(&bundled, installed.map(v).as_ref());
        assert_eq!(decide(None), None);
        assert_eq!(decide(Some("2.0.1-dev.396")), Some(Mode::Update));
        assert_eq!(decide(Some("2.1.0")), None);
        assert_eq!(decide(Some("2.2.0")), None);
    }

    /// Stages a real release asset from GitHub, with no install:
    /// `TOODO_PROBE_VERSION=<version> cargo test -- --ignored --nocapture real_release`.
    #[test]
    #[ignore = "downloads a real release asset from GitHub"]
    fn real_release_asset_is_staged() {
        let version = env::var("TOODO_PROBE_VERSION").expect("TOODO_PROBE_VERSION");
        let staged = stage(&ServerSource::Release { version }, &System::new("probe")).unwrap();
        let out = command(&staged.toodo).arg("--version").output().unwrap();
        println!(
            "staged {} --version: {}",
            staged.toodo.display(),
            String::from_utf8_lossy(&out.stdout).trim()
        );
        assert_eq!(
            String::from_utf8_lossy(&out.stdout).trim(),
            format!("toodo {}", staged.version)
        );
    }
}

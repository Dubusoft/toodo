//! The environment of the commands the shell runs from an AppImage. Its runtime sets APPDIR,
//! APPIMAGE, ARGV0 and OWD and puts `$APPDIR/...` entries first in PATH, LD_LIBRARY_PATH,
//! XDG_DATA_DIRS and the GIO/GTK/GSETTINGS variables. `$APPDIR` is a mount that ends with the
//! app, so a `toodo` command must not see them: `toodo init` writes PATH into the systemd unit,
//! and the bundled libraries would load into git, systemctl and bun.

use std::env;
use std::process::Command;

/// The variables the AppImage runtime adds, removed whatever their value.
const APPIMAGE_VARS: [&str; 4] = ["APPDIR", "APPIMAGE", "ARGV0", "OWD"];

#[derive(Debug, PartialEq, Eq)]
pub enum EnvChange {
    Set(String, String),
    Remove(String),
}

/// What to change in `vars` so that nothing points into `appdir`: the AppImage's own variables
/// are removed, and every `:`-separated entry under `appdir` is dropped, with the variable
/// removed when no entry is left. Variables with nothing under `appdir` are left alone.
pub fn scrub<'a>(
    appdir: &str,
    vars: impl IntoIterator<Item = (&'a str, &'a str)>,
) -> Vec<EnvChange> {
    let appdir = appdir.trim_end_matches('/');
    let under = |entry: &str| {
        entry
            .strip_prefix(appdir)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    };
    vars.into_iter()
        .filter_map(|(name, value)| {
            if APPIMAGE_VARS.contains(&name) {
                return Some(EnvChange::Remove(name.to_owned()));
            }
            if !value.split(':').any(under) {
                return None;
            }
            let kept: Vec<&str> = value.split(':').filter(|entry| !under(entry)).collect();
            Some(if kept.iter().all(|entry| entry.is_empty()) {
                EnvChange::Remove(name.to_owned())
            } else {
                EnvChange::Set(name.to_owned(), kept.join(":"))
            })
        })
        .collect()
}

/// Gives `command` this process's environment without the AppImage's, when it runs from one
/// (APPDIR set and not empty); otherwise leaves it alone.
pub fn leave_appimage(command: &mut Command) {
    let Some(appdir) = env::var("APPDIR").ok().filter(|dir| !dir.is_empty()) else {
        return;
    };
    // A variable that is not UTF-8 is left as it is: the AppImage runtime sets none.
    let vars: Vec<(String, String)> = env::vars_os()
        .filter_map(|(name, value)| Some((name.into_string().ok()?, value.into_string().ok()?)))
        .collect();
    let vars = vars
        .iter()
        .map(|(name, value)| (name.as_str(), value.as_str()));
    for change in scrub(&appdir, vars) {
        match change {
            EnvChange::Set(name, value) => command.env(name, value),
            EnvChange::Remove(name) => command.env_remove(name),
        };
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::EnvChange::{Remove, Set};
    use super::*;

    const APPDIR: &str = "/tmp/.mount_ToodoAbC";

    #[test]
    fn appimage_variables_are_removed() {
        let vars = [
            ("APPDIR", APPDIR),
            ("APPIMAGE", "/home/me/Toodo.AppImage"),
            ("ARGV0", "./Toodo.AppImage"),
            ("OWD", "/home/me"),
        ];
        assert_eq!(
            scrub(APPDIR, vars),
            vec![
                Remove("APPDIR".into()),
                Remove("APPIMAGE".into()),
                Remove("ARGV0".into()),
                Remove("OWD".into()),
            ]
        );
    }

    #[test]
    fn path_entries_under_appdir_are_dropped() {
        let path = format!("{APPDIR}/usr/bin:{APPDIR}/usr/sbin:/home/me/.local/bin:/usr/bin");
        assert_eq!(
            scrub(APPDIR, [("PATH", path.as_str())]),
            vec![Set("PATH".into(), "/home/me/.local/bin:/usr/bin".into())]
        );
    }

    #[test]
    fn variable_with_only_appdir_entries_is_removed() {
        let libs = format!("{APPDIR}/usr/lib:{APPDIR}/usr/lib/x86_64-linux-gnu:");
        let schemas = format!("{APPDIR}/usr/share/glib-2.0/schemas/");
        assert_eq!(
            scrub(
                APPDIR,
                [
                    ("LD_LIBRARY_PATH", libs.as_str()),
                    ("GSETTINGS_SCHEMA_DIR", schemas.as_str()),
                    ("APPDIR_ROOT", APPDIR),
                ]
            ),
            vec![
                Remove("LD_LIBRARY_PATH".into()),
                Remove("GSETTINGS_SCHEMA_DIR".into()),
                Remove("APPDIR_ROOT".into()),
            ]
        );
    }

    #[test]
    fn variables_outside_appdir_are_left_alone() {
        let sibling = format!("{APPDIR}2/usr/bin:/usr/bin");
        let vars = [
            ("HOME", "/home/me"),
            ("PATH", sibling.as_str()),
            ("XDG_DATA_DIRS", "/usr/local/share:/usr/share"),
            ("LANG", "en_US.UTF-8"),
        ];
        assert_eq!(scrub(&format!("{APPDIR}/"), vars), vec![]);
    }
}

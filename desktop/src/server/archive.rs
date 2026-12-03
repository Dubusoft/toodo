//! Release archives on disk: their SHA-256 and their extraction into a staging directory.

use std::fs::{self, File};
use std::io::{self, BufReader, Read};
use std::path::{Component, Path};

use flate2::read::GzDecoder;
use sha2::{Digest, Sha256};

use super::{ServerError, io_error};

/// The lowercase hex SHA-256 of the file at `path`.
pub fn sha256_file(path: &Path) -> Result<String, ServerError> {
    let context = || format!("could not read {}", path.display());
    let mut file = File::open(path).map_err(|err| io_error(context(), err))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0; 64 * 1024];
    loop {
        let read = file
            .read(&mut buffer)
            .map_err(|err| io_error(context(), err))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect())
}

/// The hash of a `sha256sum` line (`<hex>  <name>`) or of a bare hex digest, lowercased.
pub fn parse_sha256(text: &str) -> Option<String> {
    let hash = text.split_whitespace().next()?;
    (hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .then(|| hash.to_ascii_lowercase())
}

/// Unpacks a `.tar.gz` or `.zip` release archive into `into`, refusing any entry (or link
/// target) that would land outside it.
pub fn extract(archive: &Path, into: &Path) -> Result<(), ServerError> {
    let name = archive
        .file_name()
        .map(|name| name.to_string_lossy())
        .unwrap_or_default();
    if name.ends_with(".tar.gz") || name.ends_with(".tgz") {
        extract_tar_gz(archive, into)
    } else if name.ends_with(".zip") {
        extract_zip(archive, into)
    } else {
        Err(ServerError::UnknownArchive(archive.display().to_string()))
    }
}

/// Whether `path`, taken relative to the staging directory, leaves it: an absolute path, or
/// more `..` than the directories before them.
fn escapes(path: &Path) -> bool {
    let mut depth = 0usize;
    for component in path.components() {
        match component {
            Component::Normal(_) => depth += 1,
            Component::CurDir => {}
            Component::ParentDir => match depth.checked_sub(1) {
                Some(up) => depth = up,
                None => return true,
            },
            Component::RootDir | Component::Prefix(_) => return true,
        }
    }
    false
}

fn extract_tar_gz(archive: &Path, into: &Path) -> Result<(), ServerError> {
    let context = || format!("could not unpack {}", archive.display());
    let file = File::open(archive).map_err(|err| io_error(context(), err))?;
    let mut tar = tar::Archive::new(GzDecoder::new(BufReader::new(file)));
    // Keeps bin/toodo executable.
    tar.set_preserve_permissions(true);
    for entry in tar.entries().map_err(|err| io_error(context(), err))? {
        let mut entry = entry.map_err(|err| io_error(context(), err))?;
        let path = entry
            .path()
            .map_err(|err| io_error(context(), err))?
            .into_owned();
        let unsafe_entry = || ServerError::UnsafeEntry(path.display().to_string());
        if escapes(&path) {
            return Err(unsafe_entry());
        }
        let kind = entry.header().entry_type();
        if kind.is_symlink() || kind.is_hard_link() {
            let target = entry
                .link_name()
                .map_err(|err| io_error(context(), err))?
                .ok_or_else(unsafe_entry)?;
            // A symlink resolves from its own directory, a hard link from the archive's root.
            let resolved = if kind.is_symlink() {
                path.parent().unwrap_or(Path::new("")).join(&target)
            } else {
                target.into_owned()
            };
            if escapes(&resolved) {
                return Err(unsafe_entry());
            }
        }
        // unpack_in refuses what it judges unsafe as well, by returning false.
        if !entry
            .unpack_in(into)
            .map_err(|err| io_error(context(), err))?
        {
            return Err(unsafe_entry());
        }
    }
    Ok(())
}

fn extract_zip(archive: &Path, into: &Path) -> Result<(), ServerError> {
    let context = || format!("could not unpack {}", archive.display());
    let file = File::open(archive).map_err(|err| io_error(context(), err))?;
    let mut zip = zip::ZipArchive::new(BufReader::new(file))?;
    for index in 0..zip.len() {
        let mut entry = zip.by_index(index)?;
        // A release zip holds no links (`zip -r` stores what they point to).
        let relative = entry
            .enclosed_name()
            .filter(|_| !entry.is_symlink())
            .ok_or_else(|| {
                let name = entry.name().map_or_else(|_| format!("#{index}"), Into::into);
                ServerError::UnsafeEntry(name)
            })?;
        let out = into.join(relative);
        if entry.is_dir() {
            fs::create_dir_all(&out).map_err(|err| io_error(context(), err))?;
            continue;
        }
        if let Some(parent) = out.parent() {
            fs::create_dir_all(parent).map_err(|err| io_error(context(), err))?;
        }
        let mut file = File::create(&out).map_err(|err| io_error(context(), err))?;
        io::copy(&mut entry, &mut file).map_err(|err| io_error(context(), err))?;
        #[cfg(unix)]
        if let Some(mode) = entry.unix_mode() {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&out, fs::Permissions::from_mode(mode & 0o777))
                .map_err(|err| io_error(context(), err))?;
        }
    }
    Ok(())
}

/// Writes test archives with raw entry names, which `tar::Builder`'s path setters refuse when
/// they escape.
#[cfg(test)]
pub(super) mod testing {
    use std::fs::File;
    use std::path::Path;

    use flate2::Compression;
    use flate2::write::GzEncoder;

    pub enum Entry<'a> {
        File {
            name: &'a str,
            data: &'a [u8],
            mode: u32,
        },
        Symlink {
            name: &'a str,
            target: &'a str,
        },
    }

    pub fn write_tar_gz(path: &Path, entries: &[Entry<'_>]) {
        let gz = GzEncoder::new(File::create(path).unwrap(), Compression::fast());
        let mut builder = tar::Builder::new(gz);
        for entry in entries {
            let mut header = tar::Header::new_old();
            let (name, data, mode, kind) = match entry {
                Entry::File { name, data, mode } => (name, *data, *mode, tar::EntryType::Regular),
                Entry::Symlink { name, target } => {
                    header.as_old_mut().linkname[..target.len()]
                        .copy_from_slice(target.as_bytes());
                    (name, &[][..], 0o777, tar::EntryType::Symlink)
                }
            };
            header.as_old_mut().name[..name.len()].copy_from_slice(name.as_bytes());
            header.set_size(data.len() as u64);
            header.set_mode(mode);
            header.set_entry_type(kind);
            header.set_cksum();
            builder.append(&header, data).unwrap();
        }
        builder.into_inner().unwrap().finish().unwrap();
    }
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use super::testing::{Entry, write_tar_gz};
    use super::*;

    #[test]
    fn hashes_a_known_input() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("abc");
        fs::write(&path, "abc").unwrap();
        assert_eq!(
            sha256_file(&path).unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn parses_sha256sum_lines_and_bare_digests() {
        let hash = "BA7816BF8F01CFEA414140DE5DAE2223B00361A396177A9CB410FF61F20015AD";
        let lower = hash.to_ascii_lowercase();
        assert_eq!(
            parse_sha256(&format!("{hash}  toodo.tar.gz\n")),
            Some(lower.clone())
        );
        assert_eq!(parse_sha256(&lower), Some(lower.clone()));
        assert_eq!(parse_sha256("Not Found"), None);
        assert_eq!(parse_sha256(&lower[1..]), None);
        assert_eq!(parse_sha256(""), None);
    }

    #[test]
    fn unpacks_files_and_links_inside_the_directory() {
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("release.tar.gz");
        write_tar_gz(
            &archive,
            &[
                Entry::File {
                    name: "bin/toodo",
                    data: b"#!/bin/sh\n",
                    mode: 0o755,
                },
                Entry::Symlink {
                    name: "web/current",
                    target: "../bin",
                },
            ],
        );
        let out = dir.path().join("out");
        fs::create_dir(&out).unwrap();
        extract(&archive, &out).unwrap();
        assert_eq!(fs::read(out.join("bin/toodo")).unwrap(), b"#!/bin/sh\n");
        assert!(out.join("web/current/toodo").is_file());
    }

    #[test]
    fn refuses_a_tar_entry_that_escapes() {
        for name in ["../evil", "bin/../../evil", "/tmp/evil"] {
            let dir = tempfile::tempdir().unwrap();
            let archive = dir.path().join("release.tar.gz");
            write_tar_gz(
                &archive,
                &[Entry::File {
                    name,
                    data: b"x",
                    mode: 0o644,
                }],
            );
            let out = dir.path().join("out");
            fs::create_dir(&out).unwrap();
            let err = extract(&archive, &out).unwrap_err();
            assert!(
                matches!(&err, ServerError::UnsafeEntry(entry) if entry == name),
                "{name}: {err}"
            );
            assert!(!dir.path().join("evil").exists());
        }
    }

    #[test]
    fn refuses_a_tar_symlink_that_points_outside() {
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("release.tar.gz");
        write_tar_gz(
            &archive,
            &[
                Entry::Symlink {
                    name: "bin/out",
                    target: "../../",
                },
                Entry::File {
                    name: "bin/out/evil",
                    data: b"x",
                    mode: 0o644,
                },
            ],
        );
        let out = dir.path().join("out");
        fs::create_dir(&out).unwrap();
        let err = extract(&archive, &out).unwrap_err();
        assert!(
            matches!(&err, ServerError::UnsafeEntry(entry) if entry == "bin/out"),
            "{err}"
        );
        assert!(!dir.path().join("evil").exists());
    }

    #[test]
    fn refuses_a_zip_entry_that_escapes() {
        let dir = tempfile::tempdir().unwrap();
        let archive = dir.path().join("release.zip");
        let mut zip = zip::ZipWriter::new(File::create(&archive).unwrap());
        let options = zip::write::SimpleFileOptions::default()
            .compression_method(zip::CompressionMethod::Stored);
        zip.start_file("bin/toodo.exe", options).unwrap();
        zip.write_all(b"MZ").unwrap();
        zip.start_file("../evil", options).unwrap();
        zip.write_all(b"x").unwrap();
        zip.finish().unwrap();
        let out = dir.path().join("out");
        fs::create_dir(&out).unwrap();
        let err = extract(&archive, &out).unwrap_err();
        assert!(
            matches!(&err, ServerError::UnsafeEntry(entry) if entry == "../evil"),
            "{err}"
        );
        assert!(!dir.path().join("evil").exists());
    }
}

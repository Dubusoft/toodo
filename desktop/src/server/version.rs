//! Server versions, ordered as `compareVersions` of `src/platform/server-compat.ts` orders them:
//! semver with prereleases, an optional `v` prefix, and build metadata ignored. The `semver`
//! crate is not used because it orders by build metadata and rejects the `v` prefix.

use std::cmp::Ordering;
use std::fmt;

#[derive(Clone, Debug)]
pub struct Version {
    core: [u64; 3],
    pre: Vec<String>,
}

impl Version {
    /// `major.minor.patch` with an optional `-prerelease` and `+build`; None for anything else.
    pub fn parse(text: &str) -> Option<Self> {
        let text = text.trim();
        let text = text.strip_prefix('v').unwrap_or(text);
        let (text, build) = match text.split_once('+') {
            Some((text, build)) => (text, Some(build)),
            None => (text, None),
        };
        let (core, pre) = match text.split_once('-') {
            Some((core, pre)) => (core, Some(pre)),
            None => (text, None),
        };
        if build.is_some_and(|build| !is_identifiers(build))
            || pre.is_some_and(|pre| !is_identifiers(pre))
        {
            return None;
        }
        let mut parts = core.split('.');
        let mut numbers = [0; 3];
        for number in &mut numbers {
            let part = parts.next().filter(|part| is_numeric(part))?;
            *number = part.parse().ok()?;
        }
        if parts.next().is_some() {
            return None;
        }
        let pre = pre.map_or_else(Vec::new, |pre| pre.split('.').map(str::to_owned).collect());
        Some(Self { core: numbers, pre })
    }

    /// Whether the release workflow publishes this version: `X.Y.Z` or a dev-channel
    /// `X.Y.Z-dev.N`, the tags `scripts/install.sh` accepts.
    pub fn is_published(&self) -> bool {
        match self.pre.as_slice() {
            [] => true,
            [dev, n] => dev == "dev" && is_numeric(n),
            _ => false,
        }
    }
}

/// The characters `compareVersions` allows in a prerelease or build: `[0-9A-Za-z.-]+`.
fn is_identifiers(text: &str) -> bool {
    !text.is_empty()
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'.' || byte == b'-')
}

fn is_numeric(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit())
}

fn compare_identifier(a: &str, b: &str) -> Ordering {
    match (is_numeric(a), is_numeric(b)) {
        // By value, at any length: leading zeros dropped, then the longer number is larger.
        (true, true) => {
            let (a, b) = (a.trim_start_matches('0'), b.trim_start_matches('0'));
            a.len().cmp(&b.len()).then_with(|| a.cmp(b))
        }
        // A numeric identifier is lower than an alphanumeric one.
        (true, false) => Ordering::Less,
        (false, true) => Ordering::Greater,
        (false, false) => a.cmp(b),
    }
}

impl Ord for Version {
    fn cmp(&self, other: &Self) -> Ordering {
        self.core
            .cmp(&other.core)
            .then_with(|| match (self.pre.is_empty(), other.pre.is_empty()) {
                (true, true) => Ordering::Equal,
                // A prerelease is below its release.
                (true, false) => Ordering::Greater,
                (false, true) => Ordering::Less,
                (false, false) => self
                    .pre
                    .iter()
                    .zip(&other.pre)
                    .map(|(a, b)| compare_identifier(a, b))
                    .find(|order| order.is_ne())
                    .unwrap_or_else(|| self.pre.len().cmp(&other.pre.len())),
            })
    }
}

impl PartialOrd for Version {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl PartialEq for Version {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other).is_eq()
    }
}

impl Eq for Version {}

impl fmt::Display for Version {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let [major, minor, patch] = self.core;
        write!(f, "{major}.{minor}.{patch}")?;
        if !self.pre.is_empty() {
            write!(f, "-{}", self.pre.join("."))?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn v(text: &str) -> Version {
        Version::parse(text).unwrap_or_else(|| panic!("{text} should parse"))
    }

    #[test]
    fn orders_as_compare_versions() {
        let ascending = [
            "1.9.9",
            "2.0.0-alpha",
            "2.0.0-alpha.1",
            "2.0.0-alpha.beta",
            "2.0.0-beta",
            "2.0.0-beta.2",
            "2.0.0-beta.11",
            "2.0.0-rc.1",
            "2.0.0",
            "2.0.1-dev.389",
            "v2.0.1-dev.391",
            "2.0.1",
            "2.0.10",
            "10.0.0",
        ];
        for (i, a) in ascending.iter().enumerate() {
            for b in &ascending[i + 1..] {
                assert!(v(a) < v(b), "{a} < {b}");
                assert!(v(b) > v(a), "{b} > {a}");
            }
        }
    }

    #[test]
    fn ignores_prefix_build_metadata_and_leading_zeros() {
        assert_eq!(v("v2.0.1"), v("2.0.1"));
        assert_eq!(v("2.0.1+build.5"), v("2.0.1"));
        assert_eq!(v("2.0.1-dev.0391"), v("2.0.1-dev.391"));
        assert_eq!(v(" v2.0.1-dev.391\n").to_string(), "2.0.1-dev.391");
    }

    #[test]
    fn rejects_what_is_not_a_version() {
        for text in [
            "",
            "2.0",
            "2.0.1.4",
            "x2.0.1",
            "2.0.1-",
            "2.0.1+",
            "2.0.1-dev_1",
            "toodo 2.0.1",
        ] {
            assert!(Version::parse(text).is_none(), "{text:?}");
        }
    }

    #[test]
    fn published_versions_are_releases_and_dev_builds() {
        assert!(v("2.0.1").is_published());
        assert!(v("v2.0.1-dev.391").is_published());
        assert!(!v("2.0.1-rc.1").is_published());
        assert!(!v("2.0.1-dev").is_published());
        assert!(!v("2.0.1-dev.x").is_published());
    }
}

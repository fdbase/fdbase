//! Pure-Rust zero-dependency SemVer 2.0.0 parser and range evaluator for `engines.fdbase`.

use std::cmp::Ordering;
use std::fmt;

use crate::validate::{SchemaError, is_valid_semver};

fn bad(m: &str) -> SchemaError {
    SchemaError::InvalidManifest(m.into())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SemVer {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    pub prerelease: Vec<String>,
}

impl SemVer {
    pub fn parse(raw: &str) -> Result<Self, SchemaError> {
        let s = raw.trim();
        if !is_valid_semver(s) {
            return Err(bad("invalid SemVer"));
        }
        let nb = s.split_once('+').map_or(s, |(l, _)| l);
        let (core, pre) = nb.split_once('-').map_or((nb, None), |(l, r)| (l, Some(r)));
        let mut p = core
            .split('.')
            .map(|x| x.parse::<u64>().map_err(|_| bad("SemVer overflow")));
        let (Some(a), Some(b), Some(c), None) = (p.next(), p.next(), p.next(), p.next()) else {
            return Err(bad("invalid SemVer"));
        };
        let prerelease = pre.map_or_else(Vec::new, |x| x.split('.').map(String::from).collect());
        Ok(Self {
            major: a?,
            minor: b?,
            patch: c?,
            prerelease,
        })
    }
}

impl Ord for SemVer {
    fn cmp(&self, o: &Self) -> Ordering {
        let base = (self.major, self.minor, self.patch).cmp(&(o.major, o.minor, o.patch));
        if base != Ordering::Equal {
            return base;
        }
        if self.prerelease.is_empty() || o.prerelease.is_empty() {
            return self.prerelease.is_empty().cmp(&o.prerelease.is_empty());
        }
        let cmp_id = |(a, b): (&String, &String)| match (a.parse::<u64>(), b.parse::<u64>()) {
            (Ok(x), Ok(y)) => x.cmp(&y),
            (Ok(_), Err(_)) => Ordering::Less,
            (Err(_), Ok(_)) => Ordering::Greater,
            (Err(_), Err(_)) => a.cmp(b),
        };
        self.prerelease
            .iter()
            .zip(&o.prerelease)
            .map(cmp_id)
            .find(|&ord| ord != Ordering::Equal)
            .unwrap_or_else(|| self.prerelease.len().cmp(&o.prerelease.len()))
    }
}
impl PartialOrd for SemVer {
    fn partial_cmp(&self, o: &Self) -> Option<Ordering> {
        Some(self.cmp(o))
    }
}
impl fmt::Display for SemVer {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}.{}.{}", self.major, self.minor, self.patch)?;
        if !self.prerelease.is_empty() {
            write!(f, "-{}", self.prerelease.join("."))?;
        }
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SemVerRange {
    clauses: Vec<Vec<(&'static str, Option<SemVer>)>>,
}

impl SemVerRange {
    pub fn parse(raw: &str) -> Result<Self, SchemaError> {
        let t = raw.trim();
        if t.is_empty() {
            return Err(bad("empty SemVer range"));
        }
        let ops = [">=", "<=", ">", "<", "^", "~", "="];
        let mut clauses = Vec::new();
        for cl in t.split("||") {
            let mut cmps = Vec::new();
            for tok in cl
                .split(|c: char| c.is_whitespace() || c == ',')
                .filter(|s| !s.is_empty())
            {
                if tok == "*" {
                    cmps.push(("*", None));
                    continue;
                }
                let (op, r) = ops
                    .into_iter()
                    .find_map(|p| tok.strip_prefix(p).map(|x| (p, x)))
                    .unwrap_or(("=", tok));
                cmps.push((op, Some(SemVer::parse(r)?)));
            }
            if cmps.is_empty() {
                return Err(bad("empty SemVer clause"));
            }
            clauses.push(cmps);
        }
        Ok(Self { clauses })
    }

    #[must_use]
    pub fn matches(&self, v: &SemVer) -> bool {
        let b = |ma, mi, pa| SemVer {
            major: ma,
            minor: mi,
            patch: pa,
            prerelease: Vec::new(),
        };
        self.clauses.iter().any(|c| {
            c.iter().all(|(op, rv)| match (*op, rv) {
                (_, None) => true,
                ("=", Some(r)) => v == r,
                (">", Some(r)) => v > r,
                (">=", Some(r)) => v >= r,
                ("<", Some(r)) => v < r,
                ("<=", Some(r)) => v <= r,
                ("^", Some(r)) if r.major > 0 => v >= r && v < &b(r.major + 1, 0, 0),
                ("^", Some(r)) if r.minor > 0 => v >= r && v < &b(0, r.minor + 1, 0),
                ("^", Some(r)) => v >= r && v < &b(0, 0, r.patch + 1),
                ("~", Some(r)) => v >= r && v < &b(r.major, r.minor + 1, 0),
                _ => false,
            })
        })
    }
}

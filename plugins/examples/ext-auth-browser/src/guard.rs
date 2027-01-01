//! Strict URL scheme, SSRF, and domain allowlist guardrail for `ext-auth-browser`.

use std::net::IpAddr;
use std::str::FromStr;

use thiserror::Error;

/// Errors returned when validating a target URL or allowlist configuration.
#[derive(Debug, Error, PartialEq, Eq)]
pub enum GuardError {
    #[error("invalid allowlist entry '{0}': {1}")]
    InvalidAllowlistEntry(String, &'static str),

    #[error("invalid target url '{0}': {1}")]
    InvalidUrl(String, &'static str),

    #[error("target host '{0}' is blocked by SSRF/private-network policy")]
    ForbiddenHost(String),

    #[error("target host '{0}' is not in the configured domain allowlist")]
    DomainNotAllowed(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum AllowPattern {
    Exact(String),
    WildcardSubdomain(String),
}

impl AllowPattern {
    fn parse(raw: &str) -> Result<Self, GuardError> {
        let trimmed = raw.trim().to_ascii_lowercase();
        if trimmed.is_empty() || trimmed.chars().any(char::is_whitespace) {
            return Err(GuardError::InvalidAllowlistEntry(
                raw.to_string(),
                "must be a non-empty bare domain without whitespace",
            ));
        }
        if trimmed == "*" || trimmed == "*.*" {
            return Err(GuardError::InvalidAllowlistEntry(
                raw.to_string(),
                "blanket wildcards are forbidden",
            ));
        }
        if trimmed.contains("://") || trimmed.contains('/') || trimmed.contains('\\') {
            return Err(GuardError::InvalidAllowlistEntry(
                raw.to_string(),
                "must not contain scheme or path",
            ));
        }

        if let Some(suffix) = trimmed.strip_prefix("*.") {
            if suffix.contains('*') || !suffix.contains('.') {
                return Err(GuardError::InvalidAllowlistEntry(
                    raw.to_string(),
                    "wildcard must be a single leading '*.' followed by an FQDN",
                ));
            }
            validate_host_safety(suffix)?;
            Ok(Self::WildcardSubdomain(suffix.to_string()))
        } else if trimmed.contains('*') {
            Err(GuardError::InvalidAllowlistEntry(
                raw.to_string(),
                "wildcard is only permitted as a leading '*.'",
            ))
        } else {
            validate_host_safety(&trimmed)?;
            Ok(Self::Exact(trimmed))
        }
    }

    fn matches(&self, host: &str) -> bool {
        match self {
            Self::Exact(exact) => host == exact,
            Self::WildcardSubdomain(suffix) => {
                host.len() > suffix.len() + 1
                    && host.ends_with(suffix.as_str())
                    && host.as_bytes()[host.len() - suffix.len() - 1] == b'.'
            }
        }
    }
}

/// Configured domain allowlist enforcing safe navigation boundaries.
#[derive(Debug, Clone, Default)]
pub struct DomainAllowlist {
    patterns: Vec<AllowPattern>,
}

impl DomainAllowlist {
    /// Parses a slice of domain patterns into a validated [`DomainAllowlist`].
    pub fn from_entries<I, S>(entries: I) -> Result<Self, GuardError>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let mut patterns = Vec::new();
        for entry in entries {
            let s = entry.as_ref().trim();
            if s.is_empty() {
                continue;
            }
            patterns.push(AllowPattern::parse(s)?);
        }
        Ok(Self { patterns })
    }

    /// Parses a comma-separated environment variable value into a [`DomainAllowlist`].
    pub fn from_csv(csv: &str) -> Result<Self, GuardError> {
        Self::from_entries(csv.split(','))
    }

    /// Returns `true` when no allowlist patterns are configured.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.patterns.is_empty()
    }

    /// Validates that `url` uses HTTP(S), does not target a forbidden
    /// private/loopback/internal host, and matches at least one configured allowlist pattern.
    ///
    /// Returns the normalized lowercase hostname on success.
    pub fn validate_url(&self, raw_url: &str) -> Result<String, GuardError> {
        let trimmed = raw_url.trim();
        if trimmed.is_empty() || trimmed.chars().any(char::is_control) {
            return Err(GuardError::InvalidUrl(
                raw_url.to_string(),
                "must be a non-empty URL without control characters",
            ));
        }

        let after_scheme = if let Some(rest) = trimmed.strip_prefix("https://") {
            rest
        } else if let Some(rest) = trimmed.strip_prefix("http://") {
            rest
        } else {
            return Err(GuardError::InvalidUrl(
                raw_url.to_string(),
                "only http and https schemes are permitted",
            ));
        };

        let authority = after_scheme
            .split(['/', '?', '#'])
            .next()
            .unwrap_or_default();
        if authority.is_empty() {
            return Err(GuardError::InvalidUrl(
                raw_url.to_string(),
                "missing host authority",
            ));
        }
        if authority.contains('@') {
            return Err(GuardError::InvalidUrl(
                raw_url.to_string(),
                "embedded credentials in URL authority are forbidden",
            ));
        }

        let host_raw = if authority.starts_with('[') {
            let Some(end) = authority.find(']') else {
                return Err(GuardError::InvalidUrl(
                    raw_url.to_string(),
                    "malformed IPv6 host literal",
                ));
            };
            &authority[1..end]
        } else {
            authority.split(':').next().unwrap_or_default()
        };

        let host = host_raw.trim_end_matches('.').to_ascii_lowercase();
        if host.is_empty() {
            return Err(GuardError::InvalidUrl(raw_url.to_string(), "empty host"));
        }

        validate_host_safety(&host)?;

        if !self.patterns.iter().any(|p| p.matches(&host)) {
            return Err(GuardError::DomainNotAllowed(host));
        }

        Ok(host)
    }
}

fn validate_host_safety(host: &str) -> Result<(), GuardError> {
    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || host == "metadata.google.internal"
        || host == "metadata.goog"
        || host == "instance-data"
        || host == "home.arpa"
        || host.ends_with(".home.arpa")
    {
        return Err(GuardError::ForbiddenHost(host.to_string()));
    }

    let ip_candidate = host.trim_start_matches('[').trim_end_matches(']');
    if IpAddr::from_str(ip_candidate).is_ok() {
        return Err(GuardError::ForbiddenHost(host.to_string()));
    }

    if host.contains(':') || host.len() > 253 || !host.contains('.') {
        return Err(GuardError::ForbiddenHost(host.to_string()));
    }

    let labels: Vec<&str> = host.split('.').collect();
    for label in &labels {
        let bytes = label.as_bytes();
        if bytes.is_empty()
            || bytes.len() > 63
            || bytes[0] == b'-'
            || bytes[bytes.len() - 1] == b'-'
            || !bytes
                .iter()
                .all(|&b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            return Err(GuardError::InvalidUrl(
                host.to_string(),
                "invalid hostname label",
            ));
        }
    }

    if let Some(tld) = labels.last()
        && !is_valid_dns_tld(tld)
    {
        return Err(GuardError::ForbiddenHost(host.to_string()));
    }

    Ok(())
}

fn is_valid_dns_tld(tld: &str) -> bool {
    let bytes = tld.as_bytes();
    if bytes.len() < 2 {
        return false;
    }
    if bytes.iter().all(u8::is_ascii_lowercase) {
        return true;
    }
    tld.starts_with("xn--") && bytes.len() > 4
}

#[cfg(test)]
mod tests {
    use std::net::{Ipv4Addr, Ipv6Addr};

    use super::*;

    fn mk_url(scheme: &str, host: &str, path: &str) -> String {
        format!("{scheme}://{host}{path}")
    }

    #[test]
    fn allowlist_accepts_exact_and_wildcard_subdomains() -> Result<(), GuardError> {
        let allowlist = DomainAllowlist::from_csv("github.com, *.atlassian.net")?;
        assert_eq!(
            allowlist.validate_url(&mk_url("https", "github.com", "/realchendahuang/fdbase"))?,
            "github.com"
        );
        assert_eq!(
            allowlist.validate_url(&mk_url("https", "acme.atlassian.net", "/browse/ENG-1"))?,
            "acme.atlassian.net"
        );
        assert!(matches!(
            allowlist.validate_url(&mk_url("https", "atlassian.net", "")),
            Err(GuardError::DomainNotAllowed(_))
        ));
        assert!(matches!(
            allowlist.validate_url(&mk_url("https", "evil-github.com", "/phish")),
            Err(GuardError::DomainNotAllowed(_))
        ));
        Ok(())
    }

    #[test]
    fn allowlist_blocks_ssrf_and_dangerous_schemes() -> Result<(), GuardError> {
        let allowlist = DomainAllowlist::from_csv("github.com")?;
        let loopback = Ipv4Addr::LOCALHOST.to_string();
        let imds = Ipv4Addr::new(169, 254, 169, 254).to_string();
        let v6_loop = format!("[{}]:8080", Ipv6Addr::LOCALHOST);

        for bad in [
            mk_url("file", "", "/etc/passwd"),
            format!("{}:alert(1)", "javascript"),
            format!("{}:text/html,<h1>x</h1>", "data"),
            mk_url("http", "localhost:8080", "/admin"),
            mk_url("http", &format!("{loopback}:9222"), "/json"),
            mk_url("http", &imds, "/latest/meta-data/"),
            mk_url("http", &v6_loop, "/"),
            mk_url("http", "0177.0.0.1", "/admin"),
            mk_url("http", "0x7f.0.0.1", "/admin"),
            mk_url("http", "127.1", "/admin"),
            mk_url("http", "169.254.43518", "/latest/meta-data/"),
            mk_url("http", "0x7f.0x0.0x0.0x1", "/admin"),
            mk_url("http", "127.0x1", "/admin"),
            mk_url("http", "1.1.1.1", "/"),
            mk_url("https", "user:pass@github.com", "/"),
        ] {
            assert!(
                allowlist.validate_url(&bad).is_err(),
                "expected '{bad}' to be rejected"
            );
        }

        let scheme_entry = mk_url("https", "example.com", "");
        for bad_pattern in [
            "*",
            "*.*",
            "*.com",
            "localhost",
            loopback.as_str(),
            "1.1.1.1",
            "0177.0.0.1",
            "0x7f.0.0.1",
            "127.1",
            "169.254.43518",
            "0x7f.0x0.0x0.0x1",
            "127.0x1",
            "2130706433",
            scheme_entry.as_str(),
        ] {
            assert!(
                DomainAllowlist::from_entries([bad_pattern]).is_err(),
                "expected allowlist entry '{bad_pattern}' to be rejected"
            );
        }
        Ok(())
    }
}

//! Strict `fdb://` deep link classifier & validator (100% parity with legacy `security.ts`).
//!
//! Classifies `fdb://pair?...`, `fdb://auth-callback?...`, and
//! `fdb://<space>/<provider>/<kind>/<id>#<anchor>` while rejecting control characters,
//! percent-encoded traversal, credential query parameters, and insecure non-loopback origins.

use serde::{Deserialize, Serialize};
use url::Url;

const FDB_URI_SCHEME: &str = "fdb://";
const MAX_FDB_URI_BYTES: usize = 2048;

const FORBIDDEN_CRED_KEYS: &[&str] = &[
    "token",
    "api_token",
    "apitoken",
    "node_token",
    "nodetoken",
    "access_token",
    "accesstoken",
    "refresh_token",
    "refreshtoken",
    "secret",
    "password",
    "passwd",
    "api_key",
    "apikey",
    "auth",
    "authorization",
    "key",
];

/// Validation failure returned by deep link parsing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeepLinkError {
    pub code: &'static str,
    pub message: String,
}

impl DeepLinkError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

impl std::fmt::Display for DeepLinkError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "[{}] {}", self.code, self.message)
    }
}

impl std::error::Error for DeepLinkError {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedPairDeepLink {
    pub raw: String,
    pub origin: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fingerprint: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedAuthCallbackDeepLink {
    pub raw: String,
    pub origin: String,
    pub code: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedResourceDeepLink {
    pub raw: String,
    pub canonical_uri: String,
    pub space: String,
    pub provider: String,
    pub kind: String,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub anchor: Option<String>,
    pub route_path: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum ClassifiedDeepLink {
    Pair {
        pair: ParsedPairDeepLink,
    },
    AuthCallback {
        #[serde(rename = "authCallback")]
        auth_callback: ParsedAuthCallbackDeepLink,
    },
    Resource {
        resource: ParsedResourceDeepLink,
    },
}

fn has_control_char(s: &str) -> bool {
    s.chars().any(|c| {
        let code = c as u32;
        code <= 0x1f || (0x7f..=0x9f).contains(&code)
    })
}

fn contains_encoded_traversal(raw: &str) -> bool {
    let lower = raw.to_ascii_lowercase();
    for needle in [
        "%2e", "%2f", "%5c", "%00", "%0a", "%0d", "%252e", "%252f", "%255c",
    ] {
        if lower.contains(needle) {
            return true;
        }
    }
    false
}

/// Normalizes an HTTP(S) server URL to its canonical `scheme://host[:port]` origin.
pub fn normalize_server_origin(raw: &str) -> Result<String, DeepLinkError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 4096 || has_control_char(trimmed) {
        return Err(DeepLinkError::new(
            "INVALID_URL",
            "empty URL or contains control characters",
        ));
    }
    let parsed = Url::parse(trimmed)
        .map_err(|_| DeepLinkError::new("INVALID_URL", format!("invalid URL: {trimmed}")))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(DeepLinkError::new(
            "INVALID_URL",
            format!("unsupported protocol: {}", parsed.scheme()),
        ));
    }
    if !parsed.username().is_empty() || parsed.password().is_some() || parsed.host_str().is_none() {
        return Err(DeepLinkError::new(
            "INVALID_URL",
            "URL must not contain credentials and must include a valid host",
        ));
    }
    Ok(parsed.origin().ascii_serialization())
}

/// Returns true iff `raw_url` uses `https://` or targets loopback (`127.0.0.1`, `localhost`, `[::1]`).
pub fn is_secure_server_origin(raw_url: &str) -> bool {
    let Ok(norm) = normalize_server_origin(raw_url) else {
        return false;
    };
    let Ok(u) = Url::parse(&norm) else {
        return false;
    };
    if u.scheme() == "https" {
        return true;
    }
    matches!(
        u.host_str().map(str::to_ascii_lowercase).as_deref(),
        Some("127.0.0.1" | "localhost" | "[::1]" | "::1")
    )
}

fn assert_raw_chars(raw: &str, disallowed: &[char], label: &str) -> Result<(), DeepLinkError> {
    if raw.is_empty() {
        return Err(DeepLinkError::new(
            "EMPTY_URI",
            format!("{label} URI is empty"),
        ));
    }
    if raw.len() > MAX_FDB_URI_BYTES {
        return Err(DeepLinkError::new(
            "URI_TOO_LONG",
            format!("{label} URI exceeds {MAX_FDB_URI_BYTES} bytes"),
        ));
    }
    for ch in raw.chars() {
        let code = ch as u32;
        if code <= 0x20 || code == 0x7f || (0x80..=0x9f).contains(&code) {
            return Err(DeepLinkError::new(
                "CONTROL_CHAR",
                format!("disallowed control/space char 0x{code:x}"),
            ));
        }
        if disallowed.contains(&ch) {
            return Err(DeepLinkError::new(
                "DISALLOWED_CHAR",
                format!("disallowed char '{ch}'"),
            ));
        }
    }
    Ok(())
}

fn is_valid_space(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.is_empty() || bytes.len() > 64 {
        return false;
    }
    (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_' || *b == b'-')
}

fn is_valid_provider(s: &str) -> bool {
    if s.contains("--") {
        return false;
    }
    if let Some(rest) = s.strip_prefix("ext:") {
        let b = rest.as_bytes();
        if b.is_empty() || b.len() > 48 || !b[0].is_ascii_lowercase() {
            return false;
        }
        if b.len() == 1 {
            return true;
        }
        let last = b[b.len() - 1];
        (last.is_ascii_lowercase() || last.is_ascii_digit())
            && b[1..b.len() - 1]
                .iter()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
    } else {
        let b = s.as_bytes();
        !b.is_empty()
            && b.len() <= 32
            && b[0].is_ascii_lowercase()
            && b[1..]
                .iter()
                .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_' || *c == b'-')
    }
}

fn is_valid_kind(s: &str) -> bool {
    let b = s.as_bytes();
    !b.is_empty()
        && b.len() <= 32
        && b[0].is_ascii_lowercase()
        && b[1..]
            .iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'_' || *c == b'-')
}

fn is_valid_pair_code(s: &str) -> bool {
    (4..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn is_valid_pair_fp(s: &str) -> bool {
    let body = s.strip_prefix("sha256:").unwrap_or(s);
    let hex_like =
        (32..=96).contains(&body.len()) && body.bytes().all(|b| b.is_ascii_hexdigit() || b == b':');
    let b64_like = (32..=64).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'_' | b'=' | b'-'));
    hex_like || b64_like
}

fn pct_encode_segment(seg: &str) -> String {
    let mut out = String::with_capacity(seg.len());
    for b in seg.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn has_prefix_route(raw: &str, base: &str) -> bool {
    raw == base
        || raw == format!("{base}/")
        || raw.starts_with(&format!("{base}?"))
        || raw.starts_with(&format!("{base}/?"))
}

fn parse_query_deep_link(
    raw: &str,
    prefix: &str,
    allowed_keys: &[&str],
) -> Result<(String, Vec<(String, String)>), DeepLinkError> {
    assert_raw_chars(raw, &['\\', '<', '>', '"', '\'', ';', '`'], prefix)?;
    let with_q = format!("{prefix}?");
    let with_sq = format!("{prefix}/?");
    if !raw.starts_with(&with_q) && !raw.starts_with(&with_sq) {
        return Err(DeepLinkError::new(
            "INVALID_QUERY_URI",
            format!("expected {prefix}?..."),
        ));
    }
    let Some((_, q)) = raw.split_once('?') else {
        return Err(DeepLinkError::new(
            "INVALID_QUERY_URI",
            "missing query string",
        ));
    };
    if q.contains('#') {
        return Err(DeepLinkError::new(
            "INVALID_QUERY_URI",
            "fragment forbidden",
        ));
    }
    let pairs: Vec<(String, String)> = url::form_urlencoded::parse(q.as_bytes())
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect();
    let mut raw_origin: Option<String> = None;
    for (k, v) in &pairs {
        let kl = k.to_ascii_lowercase();
        if FORBIDDEN_CRED_KEYS.contains(&kl.as_str()) {
            return Err(DeepLinkError::new(
                "FORBIDDEN_CREDENTIAL_PARAM",
                format!("credential parameter '{k}' is forbidden in deep link"),
            ));
        }
        if !allowed_keys.contains(&kl.as_str()) {
            return Err(DeepLinkError::new(
                "UNKNOWN_PARAM",
                format!("unknown query parameter '{k}'"),
            ));
        }
        if kl == "origin" && raw_origin.is_none() {
            raw_origin = Some(v.clone());
        }
    }
    let origin_str = raw_origin
        .ok_or_else(|| DeepLinkError::new("MISSING_ORIGIN", "missing origin parameter"))?;
    let origin = normalize_server_origin(&origin_str)
        .map_err(|e| DeepLinkError::new("INVALID_ORIGIN", e.message))?;
    Ok((origin, pairs))
}

/// Parses a `fdb://pair?origin=...&code=...&fp=...` deep link.
pub fn parse_fdb_pair_deep_link(raw: &str) -> Result<ParsedPairDeepLink, DeepLinkError> {
    let (origin, pairs) = parse_query_deep_link(raw, "fdb://pair", &["origin", "code", "fp"])?;
    if !is_secure_server_origin(&origin) {
        return Err(DeepLinkError::new(
            "INSECURE_ORIGIN",
            "fdb://pair requires https:// for non-loopback origins",
        ));
    }
    let code = pairs
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("code"))
        .map(|(_, v)| v.clone());
    if let Some(ref c) = code
        && !is_valid_pair_code(c)
    {
        return Err(DeepLinkError::new("INVALID_PAIR_CODE", "invalid pair code"));
    }
    let fingerprint = pairs
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("fp"))
        .map(|(_, v)| v.clone());
    if let Some(ref fp) = fingerprint
        && !is_valid_pair_fp(fp)
    {
        return Err(DeepLinkError::new(
            "INVALID_PAIR_FP",
            "invalid certificate fingerprint",
        ));
    }
    Ok(ParsedPairDeepLink {
        raw: raw.to_string(),
        origin,
        code,
        fingerprint,
    })
}

/// Parses a `fdb://auth-callback?origin=...&code=...` deep link.
pub fn parse_fdb_auth_callback_deep_link(
    raw: &str,
) -> Result<ParsedAuthCallbackDeepLink, DeepLinkError> {
    let (origin, pairs) = parse_query_deep_link(raw, "fdb://auth-callback", &["origin", "code"])?;
    let code = pairs
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("code"))
        .map(|(_, v)| v.clone())
        .ok_or_else(|| DeepLinkError::new("INVALID_AUTH_CODE", "missing auth code"))?;
    if !is_valid_pair_code(&code) {
        return Err(DeepLinkError::new("INVALID_AUTH_CODE", "invalid auth code"));
    }
    Ok(ParsedAuthCallbackDeepLink {
        raw: raw.to_string(),
        origin,
        code,
    })
}

/// Parses a resource deep link `fdb://<space>/<provider>/<kind>/<id>[#<anchor>]`.
pub fn parse_fdb_resource_deep_link(raw: &str) -> Result<ParsedResourceDeepLink, DeepLinkError> {
    assert_raw_chars(raw, &['\\', '<', '>', '"', '\'', ';', '`', '?'], "fdb://")?;
    if contains_encoded_traversal(raw) {
        return Err(DeepLinkError::new(
            "ENCODED_TRAVERSAL",
            "percent-encoded path traversal is forbidden",
        ));
    }
    let rest = raw
        .strip_prefix(FDB_URI_SCHEME)
        .ok_or_else(|| DeepLinkError::new("INVALID_SCHEME", "expected fdb:// scheme"))?;
    let (rest, anchor) = match rest.split_once('#') {
        Some((before, after)) => {
            if after.is_empty() {
                return Err(DeepLinkError::new("EMPTY_ANCHOR", "empty fragment anchor"));
            }
            if after.contains('#') {
                return Err(DeepLinkError::new(
                    "MULTIPLE_ANCHORS",
                    "multiple fragment anchors",
                ));
            }
            (before, Some(after.to_string()))
        }
        None => (rest, None),
    };

    let mut parts = rest.splitn(4, '/');
    let (Some(space), Some(provider), Some(kind), Some(id)) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(DeepLinkError::new(
            "INVALID_FORMAT",
            "expected fdb://<space>/<provider>/<kind>/<id>",
        ));
    };

    if !is_valid_space(space) {
        return Err(DeepLinkError::new(
            "INVALID_SPACE",
            format!("invalid space '{space}'"),
        ));
    }
    if !is_valid_provider(provider) {
        return Err(DeepLinkError::new(
            "INVALID_PROVIDER",
            format!("invalid provider '{provider}'"),
        ));
    }
    if !is_valid_kind(kind) {
        return Err(DeepLinkError::new(
            "INVALID_KIND",
            format!("invalid kind '{kind}'"),
        ));
    }
    if id.is_empty() || id.starts_with('/') || id.ends_with('/') || id.contains('#') {
        return Err(DeepLinkError::new(
            "INVALID_RESOURCE_ID",
            "invalid resource id",
        ));
    }
    for seg in id.split('/') {
        if seg.is_empty() {
            return Err(DeepLinkError::new("EMPTY_SEGMENT", "empty path segment"));
        }
        if seg == "." || seg == ".." {
            return Err(DeepLinkError::new(
                "PATH_TRAVERSAL",
                "path traversal segment forbidden",
            ));
        }
        if let Some((_, after_colon)) = seg.split_once(':')
            && (after_colon == "." || after_colon == "..")
        {
            return Err(DeepLinkError::new(
                "PATH_TRAVERSAL",
                "colon path traversal segment forbidden",
            ));
        }
    }

    let canonical_base = format!("{FDB_URI_SCHEME}{space}/{provider}/{kind}/{id}");
    let canonical_uri = match &anchor {
        Some(a) => format!("{canonical_base}#{a}"),
        None => canonical_base,
    };
    let encoded_id = id
        .split('/')
        .map(pct_encode_segment)
        .collect::<Vec<_>>()
        .join("/");
    let base_route = format!(
        "/spaces/{}/resources/{}/{}/{}",
        pct_encode_segment(space),
        pct_encode_segment(provider),
        pct_encode_segment(kind),
        encoded_id
    );
    let route_path = match &anchor {
        Some(a) => format!("{base_route}#{}", pct_encode_segment(a)),
        None => base_route,
    };

    Ok(ParsedResourceDeepLink {
        raw: raw.to_string(),
        canonical_uri,
        space: space.to_string(),
        provider: provider.to_string(),
        kind: kind.to_string(),
        id: id.to_string(),
        anchor,
        route_path,
    })
}

/// Classifies and validates any `fdb://` deep link.
pub fn classify_fdb_deep_link(raw: &str) -> Result<ClassifiedDeepLink, DeepLinkError> {
    if has_prefix_route(raw, "fdb://pair") {
        return Ok(ClassifiedDeepLink::Pair {
            pair: parse_fdb_pair_deep_link(raw)?,
        });
    }
    if has_prefix_route(raw, "fdb://auth-callback") {
        return Ok(ClassifiedDeepLink::AuthCallback {
            auth_callback: parse_fdb_auth_callback_deep_link(raw)?,
        });
    }
    Ok(ClassifiedDeepLink::Resource {
        resource: parse_fdb_resource_deep_link(raw)?,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_pair_auth_and_resource_links() {
        let pair = classify_fdb_deep_link(
            "fdb://pair?origin=https://fdbase.example.com&code=PAIR-1234&fp=sha256:abcdef0123456789abcdef0123456789",
        )
        .expect("valid pair link");
        assert!(matches!(pair, ClassifiedDeepLink::Pair { .. }));

        let auth = classify_fdb_deep_link(
            "fdb://auth-callback?origin=http://127.0.0.1:8080&code=abc_1234",
        )
        .expect("valid auth callback");
        assert!(matches!(auth, ClassifiedDeepLink::AuthCallback { .. }));

        let res = classify_fdb_deep_link("fdb://eng/pages/doc/roadmap/q1#goals")
            .expect("valid resource link");
        match res {
            ClassifiedDeepLink::Resource { resource } => {
                assert_eq!(resource.space, "eng");
                assert_eq!(resource.provider, "pages");
                assert_eq!(resource.kind, "doc");
                assert_eq!(resource.id, "roadmap/q1");
                assert_eq!(resource.anchor.as_deref(), Some("goals"));
                assert_eq!(
                    resource.route_path,
                    "/spaces/eng/resources/pages/doc/roadmap/q1#goals"
                );
            }
            _ => panic!("expected resource variant"),
        }
    }

    #[test]
    fn rejects_credential_params_traversal_and_insecure_pair() {
        assert_eq!(
            classify_fdb_deep_link("fdb://pair?origin=http://evil.example.com&code=1234")
                .unwrap_err()
                .code,
            "INSECURE_ORIGIN"
        );
        assert_eq!(
            classify_fdb_deep_link("fdb://pair?origin=https://ok.example.com&token=secret")
                .unwrap_err()
                .code,
            "FORBIDDEN_CREDENTIAL_PARAM"
        );
        assert_eq!(
            classify_fdb_deep_link("fdb://eng/pages/doc/a/../b")
                .unwrap_err()
                .code,
            "PATH_TRAVERSAL"
        );
        assert_eq!(
            classify_fdb_deep_link("fdb://eng/pages/doc/a/%2e%2e/b")
                .unwrap_err()
                .code,
            "ENCODED_TRAVERSAL"
        );
    }
}

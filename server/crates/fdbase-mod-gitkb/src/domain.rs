//! Pure domain validation, SSRF-hardened Git remote URL normalization, path safety,
//! hashing, and credential scrubbing helpers for `fdbase-mod-gitkb`.
//!
//! Zero filesystem or database I/O in this module (DNS resolution for SSRF checks only).

use std::net::{IpAddr, ToSocketAddrs};

use fdbase_platform::netsec::{
    is_blocked_metadata_host, is_imds_or_link_local_ip, is_public_ip,
    validate_outbound_url_with_dns,
};
use fdbase_proto::{AppError, DocumentId};
use sha2::{Digest, Sha256};
use url::{Host, Url};

/// Default maximum files synced per GitKB repository.
pub const DEFAULT_MAX_FILES: usize = 500;
/// Default maximum single Markdown file size in bytes (4 MiB).
pub const DEFAULT_MAX_FILE_BYTES: usize = 4 * 1024 * 1024;
/// Default Git subprocess timeout in seconds.
pub const DEFAULT_GIT_TIMEOUT_SECS: u64 = 60;
/// Maximum allowed remote URL length.
const MAX_REMOTE_URL_LEN: usize = 2048;

/// Runtime safety configuration for [`crate::GitKbService`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GitKbConfig {
    /// Permits local loopback HTTP remotes strictly for loopback testing.
    /// Never permits IMDS, RFC1918, or public HTTP.
    pub allow_loopback_http: bool,
    /// Per-command Git subprocess timeout in seconds.
    pub git_timeout_secs: u64,
    /// Maximum Markdown files allowed in a single sync tree.
    pub max_files: usize,
    /// Maximum size in bytes of a single Markdown file.
    pub max_file_bytes: usize,
}

impl Default for GitKbConfig {
    fn default() -> Self {
        Self {
            allow_loopback_http: false,
            git_timeout_secs: DEFAULT_GIT_TIMEOUT_SECS,
            max_files: DEFAULT_MAX_FILES,
            max_file_bytes: DEFAULT_MAX_FILE_BYTES,
        }
    }
}

/// Validated and normalized Git remote URL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NormalizedRemoteUrl {
    pub url: String,
    pub is_ssh: bool,
    pub is_loopback_http: bool,
}

/// Returns `true` if `ch` is a Unicode bidirectional override/isolate control character.
#[must_use]
const fn is_bidi_control(ch: char) -> bool {
    matches!(
        ch,
        '\u{061C}'
            | '\u{200E}'
            | '\u{200F}'
            | '\u{202A}'..='\u{202E}'
            | '\u{2066}'..='\u{2069}'
    )
}

/// Validates and normalizes a Git remote URL against protocol smuggling, git option injection,
/// credential embedding, and SSRF / IMDS targets.
pub fn validate_git_remote_url(
    raw_url: &str,
    allow_ssh: bool,
    allow_loopback_http: bool,
) -> Result<NormalizedRemoteUrl, AppError> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return Err(AppError::BadRequest(
            "git remote URL must not be empty".into(),
        ));
    }
    if trimmed.len() > MAX_REMOTE_URL_LEN {
        return Err(AppError::BadRequest(format!(
            "git remote URL exceeds maximum length of {MAX_REMOTE_URL_LEN} bytes"
        )));
    }
    if trimmed.starts_with('-') {
        return Err(AppError::BadRequest(
            "git remote URL must not start with '-'".into(),
        ));
    }
    if trimmed
        .chars()
        .any(|c| c.is_whitespace() || c.is_control() || c == '\0' || is_bidi_control(c))
    {
        return Err(AppError::BadRequest(
            "git remote URL contains forbidden whitespace, control, or bidi characters".into(),
        ));
    }

    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("ext::") || lower.starts_with("fd::") {
        return Err(AppError::BadRequest(
            "git remote helper protocols (ext::, fd::) are forbidden".into(),
        ));
    }
    if trimmed.starts_with('/')
        || trimmed.starts_with("./")
        || trimmed.starts_with("../")
        || trimmed.starts_with('~')
        || trimmed.contains('\\')
    {
        return Err(AppError::BadRequest(
            "local filesystem paths are not allowed as git remotes".into(),
        ));
    }

    if trimmed.contains("://") {
        return validate_scheme_remote_url(trimmed, allow_ssh, allow_loopback_http);
    }

    validate_scp_ssh_remote_url(trimmed, allow_ssh)
}

fn validate_scheme_remote_url(
    trimmed: &str,
    allow_ssh: bool,
    allow_loopback_http: bool,
) -> Result<NormalizedRemoteUrl, AppError> {
    let parsed = Url::parse(trimmed)
        .map_err(|err| AppError::BadRequest(format!("invalid git remote URL: {err}")))?;

    match parsed.scheme() {
        "https" => {
            if !parsed.username().is_empty() || parsed.password().is_some() {
                return Err(AppError::BadRequest(
                    "embedded credentials in git remote URL are forbidden; use Vault auth instead"
                        .into(),
                ));
            }
            validate_outbound_url_with_dns(trimmed, false)?;
            Ok(NormalizedRemoteUrl {
                url: trimmed.to_string(),
                is_ssh: false,
                is_loopback_http: false,
            })
        }
        "http" => {
            if !parsed.username().is_empty() || parsed.password().is_some() {
                return Err(AppError::BadRequest(
                    "embedded credentials in git remote URL are forbidden; use Vault auth instead"
                        .into(),
                ));
            }
            if !allow_loopback_http {
                return Err(AppError::Forbidden(
                    "plain http git remotes are forbidden; use https".into(),
                ));
            }
            validate_loopback_only_http(&parsed)?;
            Ok(NormalizedRemoteUrl {
                url: trimmed.to_string(),
                is_ssh: false,
                is_loopback_http: true,
            })
        }
        "ssh" => {
            if !allow_ssh {
                return Err(AppError::Forbidden(
                    "ssh git remotes require allow_ssh=true".into(),
                ));
            }
            if parsed.password().is_some() {
                return Err(AppError::BadRequest(
                    "embedded passwords in ssh git remote URL are forbidden".into(),
                ));
            }
            if parsed.username().starts_with('-') {
                return Err(AppError::BadRequest(
                    "ssh username must not start with '-'".into(),
                ));
            }
            let host_str = parsed
                .host_str()
                .ok_or_else(|| AppError::BadRequest("ssh remote URL must include a host".into()))?;
            if host_str.starts_with('-') {
                return Err(AppError::BadRequest(
                    "ssh host must not start with '-'".into(),
                ));
            }
            let path = parsed.path();
            if path.is_empty() || path == "/" || path.starts_with("/-") {
                return Err(AppError::BadRequest(
                    "ssh remote URL must include a valid repository path".into(),
                ));
            }
            validate_public_ssh_host(host_str, parsed.port().unwrap_or(22))?;
            Ok(NormalizedRemoteUrl {
                url: trimmed.to_string(),
                is_ssh: true,
                is_loopback_http: false,
            })
        }
        scheme => Err(AppError::BadRequest(format!(
            "unsupported git remote scheme '{scheme}' (only https and opt-in ssh are allowed)"
        ))),
    }
}

fn validate_loopback_only_http(parsed: &Url) -> Result<(), AppError> {
    let host = parsed
        .host()
        .ok_or_else(|| AppError::BadRequest("http remote URL must include a host".into()))?;

    match host {
        Host::Ipv4(v4) => {
            if is_imds_or_link_local_ip(IpAddr::V4(v4)) {
                return Err(AppError::Forbidden(format!(
                    "git remote link-local/IMDS IPv4 '{v4}' is unconditionally blocked"
                )));
            }
            if !v4.is_loopback() {
                return Err(AppError::Forbidden(format!(
                    "plain http git remotes are only allowed on loopback, rejected '{v4}'"
                )));
            }
        }
        Host::Ipv6(v6) => {
            if is_imds_or_link_local_ip(IpAddr::V6(v6)) {
                return Err(AppError::Forbidden(format!(
                    "git remote link-local/IMDS IPv6 '{v6}' is unconditionally blocked"
                )));
            }
            if !v6.is_loopback() {
                return Err(AppError::Forbidden(format!(
                    "plain http git remotes are only allowed on loopback, rejected '{v6}'"
                )));
            }
        }
        Host::Domain(domain) => {
            let normalized = domain.trim_end_matches('.').to_ascii_lowercase();
            if is_blocked_metadata_host(&normalized) {
                return Err(AppError::Forbidden(format!(
                    "git remote metadata host '{domain}' is unconditionally blocked"
                )));
            }
            if normalized != "localhost" {
                return Err(AppError::Forbidden(format!(
                    "plain http git remotes are only allowed on loopback, rejected '{domain}'"
                )));
            }
            let port = parsed.port_or_known_default().unwrap_or(80);
            let addrs: Vec<_> = (domain, port)
                .to_socket_addrs()
                .map_err(|err| {
                    AppError::Forbidden(format!(
                        "failed to resolve loopback host '{domain}': {err}"
                    ))
                })?
                .collect();
            if addrs.is_empty() {
                return Err(AppError::Forbidden(format!(
                    "loopback host '{domain}' resolved to no addresses"
                )));
            }
            for addr in addrs {
                if is_imds_or_link_local_ip(addr.ip()) || !addr.ip().is_loopback() {
                    return Err(AppError::Forbidden(format!(
                        "loopback host '{domain}' resolved to non-loopback IP '{}'",
                        addr.ip()
                    )));
                }
            }
        }
    }
    Ok(())
}

fn validate_scp_ssh_remote_url(
    trimmed: &str,
    allow_ssh: bool,
) -> Result<NormalizedRemoteUrl, AppError> {
    let Some((left, repo_path)) = trimmed.split_once(':') else {
        return Err(AppError::BadRequest(
            "invalid git remote URL: expected https or opt-in ssh remote".into(),
        ));
    };
    if left.is_empty() || left.contains('/') || repo_path.is_empty() {
        return Err(AppError::BadRequest(
            "invalid git remote URL: local paths and malformed remotes are forbidden".into(),
        ));
    }
    if !allow_ssh {
        return Err(AppError::Forbidden(
            "SCP-style SSH git remotes require allow_ssh=true".into(),
        ));
    }

    let (user_opt, host) = match left.split_once('@') {
        Some((u, h)) => (Some(u), h),
        None => (None, left),
    };
    if let Some(user) = user_opt {
        if user.is_empty() || user.starts_with('-') || user.contains(':') || user.contains('@') {
            return Err(AppError::BadRequest(
                "invalid SSH username in git remote URL".into(),
            ));
        }
    }
    if host.is_empty() || host.starts_with('-') || host.contains('@') {
        return Err(AppError::BadRequest(
            "invalid SSH host in git remote URL".into(),
        ));
    }
    if repo_path.starts_with('-') || repo_path.contains("..") {
        return Err(AppError::BadRequest(
            "invalid repository path in SSH git remote URL".into(),
        ));
    }

    validate_public_ssh_host(host, 22)?;
    Ok(NormalizedRemoteUrl {
        url: trimmed.to_string(),
        is_ssh: true,
        is_loopback_http: false,
    })
}

fn validate_public_ssh_host(host: &str, port: u16) -> Result<(), AppError> {
    let normalized = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if normalized.is_empty() {
        return Err(AppError::BadRequest("SSH host must not be empty".into()));
    }
    if is_blocked_metadata_host(&normalized) {
        return Err(AppError::Forbidden(format!(
            "SSH git remote to metadata host '{host}' is unconditionally blocked"
        )));
    }
    if normalized == "localhost"
        || normalized.ends_with(".localhost")
        || normalized.ends_with(".local")
        || normalized.ends_with(".internal")
    {
        return Err(AppError::Forbidden(format!(
            "SSH git remote to local or internal host '{host}' is blocked"
        )));
    }
    if let Ok(ip) = normalized.parse::<IpAddr>() {
        if !is_public_ip(ip) {
            return Err(AppError::Forbidden(format!(
                "SSH git remote to non-public IP '{ip}' is blocked"
            )));
        }
        return Ok(());
    }
    if let Ok(addrs) = (normalized.as_str(), port).to_socket_addrs() {
        for addr in addrs {
            if is_imds_or_link_local_ip(addr.ip()) || !is_public_ip(addr.ip()) {
                return Err(AppError::Forbidden(format!(
                    "SSH git remote host '{host}' resolved to non-public IP '{}'",
                    addr.ip()
                )));
            }
        }
    }
    Ok(())
}

/// Validates a Git branch name against option injection and invalid ref syntax.
pub fn validate_branch_name(branch: &str) -> Result<String, AppError> {
    let trimmed = branch.trim();
    if trimmed.is_empty() || trimmed.len() > 255 {
        return Err(AppError::BadRequest(
            "git branch name must be 1..=255 bytes".into(),
        ));
    }
    if trimmed.starts_with('-')
        || trimmed.starts_with('/')
        || trimmed.ends_with('/')
        || trimmed.starts_with('.')
        || trimmed.ends_with('.')
        || trimmed.ends_with(".lock")
        || trimmed.contains("..")
        || trimmed.contains("@{")
        || trimmed.contains("//")
    {
        return Err(AppError::BadRequest(format!(
            "invalid git branch name '{trimmed}'"
        )));
    }
    if trimmed.chars().any(|c| {
        c.is_whitespace()
            || c.is_control()
            || is_bidi_control(c)
            || matches!(c, '\\' | '~' | '^' | ':' | '?' | '*' | '[')
    }) {
        return Err(AppError::BadRequest(format!(
            "git branch name '{trimmed}' contains forbidden characters"
        )));
    }
    Ok(trimmed.to_string())
}

/// Normalizes an optional repository subdirectory prefix (e.g., `"docs/wiki/"` -> `"docs/wiki"`).
pub fn normalize_path_prefix(prefix: &str) -> Result<String, AppError> {
    let trimmed = prefix.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed.contains('\0')
        || trimmed.contains('\\')
        || trimmed.starts_with('/')
        || trimmed
            .chars()
            .any(|c| c.is_control() || is_bidi_control(c))
    {
        return Err(AppError::BadRequest(
            "path_prefix must be a clean relative forward-slash path".into(),
        ));
    }
    let trimmed_end = trimmed.trim_end_matches('/');
    if trimmed_end.is_empty() {
        return Ok(String::new());
    }
    let mut parts = Vec::new();
    for seg in trimmed_end.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." || seg.eq_ignore_ascii_case(".git") {
            return Err(AppError::BadRequest(format!(
                "path_prefix contains forbidden segment '{seg}'"
            )));
        }
        parts.push(seg);
    }
    Ok(parts.join("/"))
}

/// Validates a relative Markdown file path (e.g., `"guides/intro.md"`).
pub fn validate_rel_markdown_path(rel_path: &str) -> Result<String, AppError> {
    let trimmed = rel_path.trim();
    if trimmed.is_empty()
        || trimmed.contains('\0')
        || trimmed.contains('\\')
        || trimmed.starts_with('/')
        || trimmed.ends_with('/')
        || trimmed
            .chars()
            .any(|c| c.is_control() || is_bidi_control(c))
    {
        return Err(AppError::BadRequest(format!(
            "invalid relative Markdown path '{rel_path}'"
        )));
    }
    let mut parts = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." || seg.eq_ignore_ascii_case(".git") {
            return Err(AppError::BadRequest(format!(
                "Markdown path contains forbidden segment '{seg}'"
            )));
        }
        parts.push(seg);
    }
    let normalized = parts.join("/");
    if !normalized.to_ascii_lowercase().ends_with(".md") {
        return Err(AppError::BadRequest(format!(
            "GitKB only syncs .md files, got '{normalized}'"
        )));
    }
    Ok(normalized)
}

/// Maps a KB document title and ID to a deterministic, filesystem-safe `.md` filename.
#[must_use]
pub fn slugify_doc_filename(title: &str, doc_id: DocumentId) -> String {
    let mut slug = String::new();
    let mut prev_dash = false;
    for ch in title.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
            prev_dash = false;
        } else if !prev_dash && !slug.is_empty() {
            slug.push('-');
            prev_dash = true;
        }
        if slug.len() >= 48 {
            break;
        }
    }
    let clean = slug.trim_matches('-');
    let id_hex = doc_id.as_uuid().simple().to_string();
    let short_id = &id_hex[..8];
    if clean.is_empty() {
        format!("doc-{short_id}.md")
    } else {
        format!("{clean}-{short_id}.md")
    }
}

/// Computes the lowercase 64-char SHA-256 hex digest of `content`.
#[must_use]
pub fn compute_sha256_hex(content: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(content.as_bytes());
    hex::encode(hasher.finalize())
}

/// Computes an irreversible `sha256:<12hex>` fingerprint for a credential secret.
/// Plaintext secret material is never returned.
#[must_use]
pub fn compute_credential_fingerprint(secret: &str) -> String {
    let digest = compute_sha256_hex(secret);
    format!("sha256:{}", &digest[..12])
}

/// Replaces any occurrence of `secret` (raw or URL-encoded) in `text` with `[REDACTED]`.
#[must_use]
pub fn scrub_secret(text: &str, secret: Option<&str>) -> String {
    let Some(raw) = secret else {
        return text.to_string();
    };
    if raw.is_empty() {
        return text.to_string();
    }
    let mut scrubbed = text.replace(raw, "[REDACTED]");
    let encoded: String = url::form_urlencoded::byte_serialize(raw.as_bytes()).collect();
    if !encoded.is_empty() && encoded != raw {
        scrubbed = scrubbed.replace(&encoded, "[REDACTED]");
    }
    scrubbed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_url(scheme: &str, authority: &str, path: &str) -> String {
        format!("{scheme}://{authority}{path}")
    }

    #[test]
    fn blocks_all_dangerous_protocols_ssrf_and_option_injection() {
        let always_blocked = vec![
            String::new(),
            "   ".to_string(),
            test_url("file", "", "/etc/passwd"),
            "ext::sh -c id".to_string(),
            "EXT::sh -c id".to_string(),
            "fd::3".to_string(),
            test_url("git", "github.com", "/a/b.git"),
            test_url("ftp", "example.com", "/repo.git"),
            "/etc/passwd".to_string(),
            "./local/repo".to_string(),
            "../escape/repo".to_string(),
            "-oProxyCommand=id".to_string(),
            "--upload-pack=id".to_string(),
            test_url("https", "user:secret@github.com", "/a/b.git"),
            test_url("https", "169.254.169.254", "/repo.git"),
            test_url("https", "10.0.0.1", "/repo.git"),
            test_url("https", "172.16.0.5", "/repo.git"),
            test_url("https", "192.168.1.10", "/repo.git"),
            test_url("https", "metadata.google.internal", "/repo.git"),
            test_url("https", "localhost", "/repo.git"),
            test_url("http", "169.254.169.254", "/repo.git"),
            test_url("http", "10.0.0.1", "/repo.git"),
            test_url("http", "metadata.google.internal", "/repo.git"),
            test_url("ssh", "git@github.com", "/org/repo.git"),
            "git@github.com:org/repo.git".to_string(),
            format!(
                "{}\nmalicious",
                test_url("https", "github.com", "/org/repo.git")
            ),
            test_url("https", "github.com", "/org/\u{202E}repo.git"),
        ];

        for raw in always_blocked {
            assert!(
                validate_git_remote_url(&raw, false, false).is_err(),
                "expected '{raw}' to be rejected with default flags"
            );
        }
    }

    #[test]
    fn loopback_http_flag_allows_only_loopback_and_still_blocks_imds_and_rfc1918()
    -> Result<(), Box<dyn std::error::Error>> {
        let lo_v4 = test_url("http", "127.0.0.1:9999", "/repo.git");
        let lo_v6 = test_url("http", "[::1]:9999", "/repo.git");

        // Blocked by default when allow_loopback_http = false.
        assert!(matches!(
            validate_git_remote_url(&lo_v4, false, false),
            Err(AppError::Forbidden(_))
        ));
        assert!(matches!(
            validate_git_remote_url(&lo_v6, false, false),
            Err(AppError::Forbidden(_))
        ));

        // Permitted strictly for loopback when allow_loopback_http = true.
        let v4 = validate_git_remote_url(&lo_v4, false, true)?;
        assert!(v4.is_loopback_http);
        assert!(!v4.is_ssh);

        let v6 = validate_git_remote_url(&lo_v6, false, true)?;
        assert!(v6.is_loopback_http);

        // IMDS, RFC1918, metadata host, and public http MUST STILL be blocked even when allow_loopback_http = true.
        for still_blocked in [
            test_url("http", "169.254.169.254", "/repo.git"),
            test_url("http", "10.0.0.1", "/repo.git"),
            test_url("http", "172.16.0.1", "/repo.git"),
            test_url("http", "192.168.1.1", "/repo.git"),
            test_url("http", "metadata.google.internal", "/repo.git"),
            test_url("http", "github.com", "/org/repo.git"),
            test_url("http", "[fe80::1]", "/repo.git"),
        ] {
            assert!(
                matches!(
                    validate_git_remote_url(&still_blocked, false, true),
                    Err(AppError::Forbidden(_))
                ),
                "expected '{still_blocked}' to remain blocked when allow_loopback_http=true"
            );
        }
        Ok(())
    }

    #[test]
    fn allows_valid_https_and_opt_in_ssh_while_blocking_private_ssh()
    -> Result<(), Box<dyn std::error::Error>> {
        let https =
            validate_git_remote_url(&test_url("https", "1.1.1.1", "/org/repo.git"), false, false)?;
        assert!(!https.is_ssh);
        assert!(!https.is_loopback_http);

        let ssh_url = validate_git_remote_url(
            &test_url("ssh", "git@1.1.1.1", "/org/repo.git"),
            true,
            false,
        )?;
        assert!(ssh_url.is_ssh);

        let scp = validate_git_remote_url("git@1.1.1.1:org/repo.git", true, false)?;
        assert!(scp.is_ssh);

        for private_ssh in [
            test_url("ssh", "git@127.0.0.1", "/org/repo.git"),
            test_url("ssh", "git@10.0.0.1", "/org/repo.git"),
            test_url("ssh", "git@169.254.169.254", "/org/repo.git"),
            test_url("ssh", "git@metadata.google.internal", "/org/repo.git"),
            "git@169.254.169.254:org/repo.git".to_string(),
            "git@10.0.0.1:org/repo.git".to_string(),
            "git@-oProxyCommand=id:org/repo.git".to_string(),
        ] {
            assert!(
                validate_git_remote_url(&private_ssh, true, false).is_err(),
                "expected private/injected SSH '{private_ssh}' to be rejected"
            );
        }
        Ok(())
    }

    #[test]
    fn validates_branch_prefix_paths_slug_and_scrubs_secrets()
    -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(validate_branch_name("main")?, "main");
        assert_eq!(validate_branch_name("docs/v2")?, "docs/v2");
        for bad in [
            "",
            "-evil",
            "a..b",
            "a@{1}",
            "main.lock",
            "bad branch",
            "/leading",
        ] {
            assert!(validate_branch_name(bad).is_err());
        }

        assert_eq!(normalize_path_prefix("")?, "");
        assert_eq!(normalize_path_prefix("docs/wiki/")?, "docs/wiki");
        for bad in ["/abs", "../up", "a/../b", ".git/hooks", "a\\b"] {
            assert!(normalize_path_prefix(bad).is_err());
        }

        assert_eq!(
            validate_rel_markdown_path("guide/intro.md")?,
            "guide/intro.md"
        );
        for bad in ["notes.txt", "../a.md", "/a.md", ".git/a.md", "a\\b.md"] {
            assert!(validate_rel_markdown_path(bad).is_err());
        }

        let doc_id = DocumentId::new();
        let filename = slugify_doc_filename("Architecture Guide: v2!", doc_id);
        assert!(filename.starts_with("architecture-guide-v2-"));
        assert!(filename.ends_with(".md"));

        let fp = compute_credential_fingerprint("ghp_super_secret_token");
        assert!(fp.starts_with("sha256:"));
        assert_eq!(fp.len(), 7 + 12);
        assert!(!fp.contains("ghp_"));

        let scrubbed = scrub_secret(
            "fatal: auth failed for ghp_super_secret_token/foo",
            Some("ghp_super_secret_token"),
        );
        assert!(!scrubbed.contains("ghp_super_secret_token"));
        assert!(scrubbed.contains("[REDACTED]"));
        Ok(())
    }
}

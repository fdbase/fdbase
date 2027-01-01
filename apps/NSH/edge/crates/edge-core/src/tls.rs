//! TLS configuration using `rustls` with the `ring` crypto provider (zero `aws-lc-rs`),
//! `rustls-platform-verifier` for OS trust stores, and custom `ServerCertVerifier` for
//! leaf X.509 SPKI SHA-256 certificate pinning.

use std::collections::HashMap;
use std::fmt;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Once, OnceLock, RwLock};
use std::time::Duration;

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use chrono::Utc;
use rustls::client::WebPkiServerVerifier;
use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::crypto::{CryptoProvider, verify_tls12_signature, verify_tls13_signature};
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{
    CertificateError, ClientConfig, DigitallySignedStruct, Error as TlsError, OtherError,
    RootCertStore, SignatureScheme,
};
use rustls_platform_verifier::Verifier as PlatformVerifier;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::net::TcpStream;
use tokio_rustls::TlsConnector;
use url::Url;
use x509_parser::prelude::{FromDer, GeneralName, X509Certificate};

use crate::credentials::{atomic_write_private_file, read_regular_file_nofollow};
use crate::error::{EdgeError, EdgeResult};

/// Persisted filename for trusted local proxy & custom CA configuration (`0600`).
pub const NETWORK_PROXY_FILENAME: &str = "network-proxy.json";
const MAX_CUSTOM_CA_FILE_BYTES: u64 = 1024 * 1024;

static RUNTIME_CONFIG_EPOCH: AtomicU64 = AtomicU64::new(1);

/// Returns the monotonic runtime configuration epoch incremented whenever reconnect-required
/// settings (proxy, custom CA, trust boundaries) change (`ZC-32`).
pub fn current_runtime_config_epoch() -> u64 {
    RUNTIME_CONFIG_EPOCH.load(Ordering::SeqCst)
}

/// Increments and returns the runtime configuration epoch (`ZC-32`).
pub fn bump_runtime_config_epoch() -> u64 {
    RUNTIME_CONFIG_EPOCH
        .fetch_add(1, Ordering::SeqCst)
        .saturating_add(1)
}

/// Trusted local HTTP proxy, `NO_PROXY`, and custom CA bundle configuration persisted to
/// `<data_dir>/network-proxy.json` (`0600`) (`ZC-23`).
///
/// Only `edge-core` injects these settings into `reqwest::Client` and spawned harness children;
/// untrusted caller `runStart.env` proxy/CA keys remain blocked by `FORBIDDEN_HARNESS_ENV_KEYS`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustedNetworkProxyConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_proxy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub https_proxy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub no_proxy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_ca_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

static ACTIVE_NETWORK_PROXY_CONFIG: OnceLock<RwLock<TrustedNetworkProxyConfig>> = OnceLock::new();
static NETWORK_PROXY_GEN: AtomicU64 = AtomicU64::new(0);

fn active_network_proxy_cell() -> &'static RwLock<TrustedNetworkProxyConfig> {
    ACTIVE_NETWORK_PROXY_CONFIG.get_or_init(|| RwLock::new(TrustedNetworkProxyConfig::default()))
}

/// Returns a clone of the active in-process trusted network proxy & custom CA configuration.
pub fn get_active_network_proxy_config() -> TrustedNetworkProxyConfig {
    match active_network_proxy_cell().read() {
        Ok(guard) => guard.clone(),
        Err(poisoned) => poisoned.into_inner().clone(),
    }
}

/// Validates, activates, and invalidates cached HTTP clients for a `TrustedNetworkProxyConfig`.
pub fn set_active_network_proxy_config(
    cfg: TrustedNetworkProxyConfig,
) -> EdgeResult<TrustedNetworkProxyConfig> {
    let validated = validate_network_proxy_config(cfg)?;
    if let Ok(mut guard) = active_network_proxy_cell().write() {
        *guard = validated.clone();
    }
    NETWORK_PROXY_GEN.fetch_add(1, Ordering::SeqCst);
    invalidate_http_client_pool();
    Ok(validated)
}

/// Loads `<data_dir>/network-proxy.json` if present (non-fatal fallback to disabled default).
pub fn load_network_proxy_config(data_dir: &Path) -> TrustedNetworkProxyConfig {
    let path = data_dir.join(NETWORK_PROXY_FILENAME);
    let Ok(raw) = read_regular_file_nofollow(&path) else {
        return TrustedNetworkProxyConfig::default();
    };
    let Ok(parsed) = serde_json::from_str::<TrustedNetworkProxyConfig>(&raw) else {
        return TrustedNetworkProxyConfig::default();
    };
    validate_network_proxy_config(parsed).unwrap_or_default()
}

/// Validates, atomically persists (`0600`) `<data_dir>/network-proxy.json`, and activates it.
pub fn save_network_proxy_config(
    data_dir: &Path,
    mut cfg: TrustedNetworkProxyConfig,
) -> EdgeResult<TrustedNetworkProxyConfig> {
    cfg.updated_at = Some(Utc::now().to_rfc3339());
    let validated = validate_network_proxy_config(cfg)?;
    let mut text = serde_json::to_string_pretty(&validated)?;
    text.push('\n');
    atomic_write_private_file(&data_dir.join(NETWORK_PROXY_FILENAME), text.as_bytes())?;
    set_active_network_proxy_config(validated)
}

/// Validates proxy URLs (`http://` or `https://`, no control chars) and optional custom CA PEM file.
pub fn validate_network_proxy_config(
    cfg: TrustedNetworkProxyConfig,
) -> EdgeResult<TrustedNetworkProxyConfig> {
    let normalize_proxy = |label: &str, raw: Option<String>| -> EdgeResult<Option<String>> {
        let Some(val) = raw else {
            return Ok(None);
        };
        let trimmed = val.trim();
        if trimmed.is_empty() {
            return Ok(None);
        }
        if trimmed.len() > 1024 || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
            return Err(EdgeError::InvalidConfig(format!(
                "{label} contains disallowed control characters or exceeds 1024 bytes"
            )));
        }
        let parsed = Url::parse(trimmed)
            .map_err(|e| EdgeError::InvalidConfig(format!("invalid {label} URL: {e}")))?;
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err(EdgeError::InvalidConfig(format!(
                "{label} must use http:// or https:// scheme"
            )));
        }
        if parsed.host_str().is_none() {
            return Err(EdgeError::InvalidConfig(format!(
                "{label} URL is missing a hostname"
            )));
        }
        Ok(Some(trimmed.to_string()))
    };

    let http_proxy = normalize_proxy("httpProxy", cfg.http_proxy)?;
    let https_proxy = normalize_proxy("httpsProxy", cfg.https_proxy)?;
    let no_proxy = cfg
        .no_proxy
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if let Some(ref np) = no_proxy
        && (np.len() > 2048 || np.bytes().any(|b| b < 0x20 || b == 0x7f))
    {
        return Err(EdgeError::InvalidConfig(
            "noProxy contains disallowed control characters or exceeds 2048 bytes".to_string(),
        ));
    }

    let custom_ca_path = cfg
        .custom_ca_path
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    if let Some(ref ca_path) = custom_ca_path {
        if ca_path.bytes().any(|b| b < 0x20 || b == 0x7f) {
            return Err(EdgeError::InvalidConfig(
                "customCaPath contains disallowed control characters".to_string(),
            ));
        }
        let certs = load_pem_certificates_from_file(Path::new(ca_path))?;
        if certs.is_empty() {
            return Err(EdgeError::InvalidConfig(format!(
                "custom CA PEM file '{}' does not contain any valid X.509 certificates",
                ca_path
            )));
        }
    }

    Ok(TrustedNetworkProxyConfig {
        enabled: cfg.enabled,
        http_proxy,
        https_proxy,
        no_proxy,
        custom_ca_path,
        updated_at: cfg.updated_at,
    })
}

/// Builds the trusted proxy/CA environment map to inject internally into spawned local harness
/// child processes when `cfg.enabled == true`.
pub fn build_trusted_proxy_env(cfg: &TrustedNetworkProxyConfig) -> HashMap<String, String> {
    let mut env = HashMap::new();
    if !cfg.enabled {
        return env;
    }
    if let Some(ref http) = cfg.http_proxy {
        env.insert("HTTP_PROXY".to_string(), http.clone());
        env.insert("http_proxy".to_string(), http.clone());
    }
    if let Some(ref https) = cfg.https_proxy {
        env.insert("HTTPS_PROXY".to_string(), https.clone());
        env.insert("https_proxy".to_string(), https.clone());
    } else if let Some(ref http) = cfg.http_proxy {
        env.insert("HTTPS_PROXY".to_string(), http.clone());
        env.insert("https_proxy".to_string(), http.clone());
    }
    if let Some(ref np) = cfg.no_proxy {
        env.insert("NO_PROXY".to_string(), np.clone());
        env.insert("no_proxy".to_string(), np.clone());
    }
    if let Some(ref ca) = cfg.custom_ca_path {
        env.insert("SSL_CERT_FILE".to_string(), ca.clone());
        env.insert("NODE_EXTRA_CA_CERTS".to_string(), ca.clone());
    }
    env
}

/// Reads and parses PEM-encoded X.509 certificates from a regular (`O_NOFOLLOW`) file <= 1 MiB.
pub fn load_pem_certificates_from_file(path: &Path) -> EdgeResult<Vec<CertificateDer<'static>>> {
    let meta = std::fs::symlink_metadata(path).map_err(|e| {
        EdgeError::InvalidConfig(format!(
            "custom CA file '{}' unavailable: {e}",
            path.display()
        ))
    })?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(EdgeError::InvalidConfig(format!(
            "custom CA path '{}' must be a regular non-symlink file",
            path.display()
        )));
    }
    if meta.len() > MAX_CUSTOM_CA_FILE_BYTES {
        return Err(EdgeError::InvalidConfig(format!(
            "custom CA file '{}' exceeds {} byte limit",
            path.display(),
            MAX_CUSTOM_CA_FILE_BYTES
        )));
    }
    let raw = read_regular_file_nofollow(path).map_err(|e| {
        EdgeError::InvalidConfig(format!(
            "failed reading custom CA file '{}': {e}",
            path.display()
        ))
    })?;
    parse_pem_certificates(&raw)
}

/// Parses one or more `-----BEGIN CERTIFICATE-----` PEM blocks into DER certificates and
/// verifies each block parses as a valid X.509 certificate.
pub fn parse_pem_certificates(pem_text: &str) -> EdgeResult<Vec<CertificateDer<'static>>> {
    const BEGIN: &str = "-----BEGIN CERTIFICATE-----";
    const END: &str = "-----END CERTIFICATE-----";
    let mut certs = Vec::new();
    let mut cursor = pem_text;
    while let Some(start) = cursor.find(BEGIN) {
        let after_begin = &cursor[start + BEGIN.len()..];
        let Some(end) = after_begin.find(END) else {
            return Err(EdgeError::Tls(
                "unterminated CERTIFICATE PEM block in custom CA bundle".to_string(),
            ));
        };
        let b64: String = after_begin[..end]
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect();
        let der = BASE64
            .decode(&b64)
            .map_err(|e| EdgeError::Tls(format!("invalid base64 in custom CA PEM: {e}")))?;
        X509Certificate::from_der(&der).map_err(|e| {
            EdgeError::Tls(format!("invalid X.509 certificate in custom CA PEM: {e}"))
        })?;
        certs.push(CertificateDer::from(der));
        cursor = &after_begin[end + END.len()..];
    }
    Ok(certs)
}

/// Clears the process-wide pooled `reqwest::Client` cache (invoked when proxy/CA settings change).
pub fn invalidate_http_client_pool() {
    if let Some(cache) = POOLED_HTTP_CLIENTS.get()
        && let Ok(mut guard) = cache.lock()
    {
        guard.clear();
    }
}

/// Verifier that accepts server certificates trusted by EITHER the OS platform verifier OR
/// a user-configured custom CA root certificate bundle (`ZC-23`).
#[derive(Debug)]
struct CombinedPlatformAndCustomCaVerifier {
    platform: Arc<PlatformVerifier>,
    custom: Arc<WebPkiServerVerifier>,
}

impl ServerCertVerifier for CombinedPlatformAndCustomCaVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, TlsError> {
        if let Ok(ok) = self.custom.verify_server_cert(
            end_entity,
            intermediates,
            server_name,
            ocsp_response,
            now,
        ) {
            return Ok(ok);
        }
        self.platform
            .verify_server_cert(end_entity, intermediates, server_name, ocsp_response, now)
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        self.custom.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        self.custom.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.custom.supported_verify_schemes()
    }
}

static RING_PROVIDER_INIT: Once = Once::new();

/// Ensures the `rustls` process-global default `CryptoProvider` is explicitly `ring`.
/// (`ring` is explicitly required by architecture policy to avoid `aws-lc-rs` C/CMake builds.)
#[allow(deprecated)]
pub fn ensure_ring_crypto_provider() -> Arc<CryptoProvider> {
    RING_PROVIDER_INIT.call_once(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
    Arc::new(rustls::crypto::ring::default_provider())
}

/// Normalizes a human- or server-supplied SPKI SHA-256 fingerprint into 64 lowercase hex chars.
/// Accepts optional `sha256:` prefix, colon-separated hex, raw hex, or 32-byte standard base64.
pub fn normalize_spki_fingerprint(raw: &str) -> EdgeResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(EdgeError::InvalidConfig(
            "SPKI SHA-256 fingerprint must not be empty".to_string(),
        ));
    }
    let stripped = trimmed
        .strip_prefix("sha256:")
        .or_else(|| trimmed.strip_prefix("SHA256:"))
        .unwrap_or(trimmed)
        .trim();

    if stripped.chars().all(|c| c.is_ascii_hexdigit() || c == ':') {
        let hex_only: String = stripped
            .chars()
            .filter(|c| *c != ':')
            .map(|c| c.to_ascii_lowercase())
            .collect();
        if hex_only.len() == 64 {
            return Ok(hex_only);
        }
    }

    if let Ok(decoded) = BASE64.decode(stripped)
        && decoded.len() == 32
    {
        return Ok(hex::encode(decoded));
    }

    Err(EdgeError::InvalidConfig(format!(
        "invalid SPKI SHA-256 fingerprint: '{raw}'"
    )))
}

/// Computes the lowercase hex SHA-256 digest of the DER-encoded SubjectPublicKeyInfo (SPKI)
/// from an X.509 certificate in DER format.
pub fn compute_cert_spki_sha256(cert_der: &[u8]) -> EdgeResult<String> {
    let (_, cert) = X509Certificate::from_der(cert_der)
        .map_err(|e| EdgeError::Tls(format!("failed to parse X.509 certificate: {e}")))?;
    let spki_der = cert.public_key().raw;
    let digest = Sha256::digest(spki_der);
    Ok(hex::encode(digest))
}

/// Computes the lowercase hex SHA-256 digest of the entire DER-encoded X.509 certificate.
pub fn compute_cert_sha256(cert_der: &[u8]) -> String {
    hex::encode(Sha256::digest(cert_der))
}

/// Read-only inspection result for a remote HTTPS server's leaf certificate.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerCertInspectionResult {
    pub origin: String,
    pub hostname: String,
    pub port: u16,
    pub subject: String,
    pub issuer: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subject_alt_name: Option<String>,
    pub valid_from: String,
    pub valid_to: String,
    pub fingerprint256: String,
    pub spki_sha256: String,
    pub self_signed: bool,
    pub hostname_match: bool,
}

#[derive(Debug)]
struct SpkiPinMismatchMarker {
    expected: String,
    actual: String,
}

impl fmt::Display for SpkiPinMismatchMarker {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "TLS SPKI fingerprint mismatch (expected {}, got {})",
            self.expected, self.actual
        )
    }
}

impl std::error::Error for SpkiPinMismatchMarker {}

/// Custom `rustls` `ServerCertVerifier` that strictly pins the leaf certificate's SPKI SHA-256
/// inside the TLS handshake BEFORE any HTTP request bytes or Bearer tokens are transmitted.
#[derive(Debug)]
pub struct SpkiPinningVerifier {
    expected_spki_bytes: [u8; 32],
    expected_spki_hex: String,
    provider: Arc<CryptoProvider>,
}

impl SpkiPinningVerifier {
    pub fn new(expected_spki: &str) -> EdgeResult<Self> {
        let normalized = normalize_spki_fingerprint(expected_spki)?;
        let decoded = hex::decode(&normalized)
            .map_err(|e| EdgeError::InvalidConfig(format!("invalid SPKI hex: {e}")))?;
        let mut expected_spki_bytes = [0u8; 32];
        expected_spki_bytes.copy_from_slice(&decoded);
        Ok(Self {
            expected_spki_bytes,
            expected_spki_hex: normalized,
            provider: ensure_ring_crypto_provider(),
        })
    }

    pub fn expected_spki_hex(&self) -> &str {
        &self.expected_spki_hex
    }
}

impl ServerCertVerifier for SpkiPinningVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, TlsError> {
        let (_, cert) = X509Certificate::from_der(end_entity.as_ref())
            .map_err(|_| TlsError::InvalidCertificate(CertificateError::BadEncoding))?;
        let actual_digest = Sha256::digest(cert.public_key().raw);
        let matches: bool = actual_digest
            .as_slice()
            .ct_eq(&self.expected_spki_bytes)
            .into();
        if !matches {
            return Err(TlsError::InvalidCertificate(CertificateError::Other(
                OtherError(Arc::new(SpkiPinMismatchMarker {
                    expected: self.expected_spki_hex.clone(),
                    actual: hex::encode(actual_digest),
                })),
            )));
        }
        let now_secs = i64::try_from(now.as_secs())
            .map_err(|_| TlsError::InvalidCertificate(CertificateError::Expired))?;
        let validity = cert.validity();
        if now_secs < validity.not_before.timestamp() {
            return Err(TlsError::InvalidCertificate(CertificateError::NotValidYet));
        }
        if now_secs > validity.not_after.timestamp() {
            return Err(TlsError::InvalidCertificate(CertificateError::Expired));
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

const MAX_CACHED_HTTP_CLIENTS: usize = 32;

static SHARED_PLATFORM_VERIFIER: OnceLock<Mutex<Option<Arc<PlatformVerifier>>>> = OnceLock::new();

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct HttpClientCacheKey {
    pinned_spki: Option<String>,
    disable_redirects: bool,
    timeout_bucket_ms: u64,
    proxy_gen: u64,
}

static POOLED_HTTP_CLIENTS: OnceLock<Mutex<HashMap<HttpClientCacheKey, reqwest::Client>>> =
    OnceLock::new();

fn shared_platform_verifier(provider: Arc<CryptoProvider>) -> EdgeResult<Arc<PlatformVerifier>> {
    let cell = SHARED_PLATFORM_VERIFIER.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = cell.lock()
        && let Some(ref existing) = *guard
    {
        return Ok(existing.clone());
    }
    let created =
        Arc::new(PlatformVerifier::new(provider).map_err(|e| {
            EdgeError::Tls(format!("failed to initialize platform TLS verifier: {e}"))
        })?);
    if let Ok(mut guard) = cell.lock() {
        if let Some(ref existing) = *guard {
            return Ok(existing.clone());
        }
        *guard = Some(created.clone());
    }
    Ok(created)
}

fn build_rustls_client_config_with_alpn(
    pinned_spki_sha256: Option<&str>,
    alpn_protocols: Vec<Vec<u8>>,
) -> EdgeResult<Arc<ClientConfig>> {
    let provider = ensure_ring_crypto_provider();
    let builder = ClientConfig::builder_with_provider(provider.clone())
        .with_safe_default_protocol_versions()
        .map_err(|e| EdgeError::Tls(format!("failed to initialize rustls protocols: {e}")))?;

    let mut config = match pinned_spki_sha256.map(str::trim).filter(|s| !s.is_empty()) {
        Some(pin) => {
            let verifier = Arc::new(SpkiPinningVerifier::new(pin)?);
            builder
                .dangerous()
                .with_custom_certificate_verifier(verifier)
                .with_no_client_auth()
        }
        None => {
            let platform_verifier = shared_platform_verifier(provider.clone())?;
            let proxy_cfg = get_active_network_proxy_config();
            if proxy_cfg.enabled
                && let Some(ref ca_path) = proxy_cfg.custom_ca_path
            {
                let certs = load_pem_certificates_from_file(Path::new(ca_path))?;
                let mut root_store = RootCertStore::empty();
                let (added, _) = root_store.add_parsable_certificates(certs);
                if added == 0 {
                    return Err(EdgeError::Tls(format!(
                        "custom CA file '{}' yielded zero valid root certificates",
                        ca_path
                    )));
                }
                let custom_verifier =
                    WebPkiServerVerifier::builder_with_provider(Arc::new(root_store), provider)
                        .build()
                        .map_err(|e| {
                            EdgeError::Tls(format!("failed to build custom CA verifier: {e}"))
                        })?;
                let combined = Arc::new(CombinedPlatformAndCustomCaVerifier {
                    platform: platform_verifier,
                    custom: custom_verifier,
                });
                builder
                    .dangerous()
                    .with_custom_certificate_verifier(combined)
                    .with_no_client_auth()
            } else {
                builder
                    .dangerous()
                    .with_custom_certificate_verifier(platform_verifier)
                    .with_no_client_auth()
            }
        }
    };
    config.alpn_protocols = alpn_protocols;
    Ok(Arc::new(config))
}

/// Builds a `rustls::ClientConfig` backed by the `ring` crypto provider for HTTPS (`h2` + `http/1.1`).
///
/// - When `pinned_spki_sha256` is `Some`, uses `SpkiPinningVerifier` so self-signed or
///   private-CA deployments are verified purely by their pinned leaf SPKI SHA-256.
/// - When `None`, uses a process-shared `rustls-platform-verifier` (OS native trust store).
pub fn build_rustls_client_config(
    pinned_spki_sha256: Option<&str>,
) -> EdgeResult<Arc<ClientConfig>> {
    build_rustls_client_config_with_alpn(
        pinned_spki_sha256,
        vec![b"h2".to_vec(), b"http/1.1".to_vec()],
    )
}

/// Builds a `rustls::ClientConfig` restricted to `http/1.1` ALPN for WebSocket upgrades.
pub fn build_rustls_ws_client_config(
    pinned_spki_sha256: Option<&str>,
) -> EdgeResult<Arc<ClientConfig>> {
    build_rustls_client_config_with_alpn(pinned_spki_sha256, vec![b"http/1.1".to_vec()])
}

/// Builds (or returns a cached) pooled `reqwest::Client` configured with `rustls` (`ring`),
/// HTTP/2 + HTTP/1.1 ALPN, and optional SPKI pinning.
/// Disables automatic HTTP redirects when `disable_redirects` is true (important for SSRF guards).
pub fn build_http_client(
    pinned_spki_sha256: Option<&str>,
    timeout: Duration,
    disable_redirects: bool,
) -> EdgeResult<reqwest::Client> {
    let norm_pin = pinned_spki_sha256
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_ascii_lowercase());
    let raw_ms = timeout.as_millis().min(u64::MAX as u128) as u64;
    let timeout_bucket_ms = ((raw_ms / 100) * 100).max(100);
    let proxy_gen = NETWORK_PROXY_GEN.load(Ordering::SeqCst);
    let cache_key = HttpClientCacheKey {
        pinned_spki: norm_pin.clone(),
        disable_redirects,
        timeout_bucket_ms,
        proxy_gen,
    };
    let cache = POOLED_HTTP_CLIENTS.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock()
        && let Some(existing) = guard.get(&cache_key)
    {
        return Ok(existing.clone());
    }

    let tls_config = build_rustls_client_config(norm_pin.as_deref())?;
    let mut builder = reqwest::Client::builder()
        .tls_backend_preconfigured((*tls_config).clone())
        .timeout(Duration::from_millis(timeout_bucket_ms))
        .pool_max_idle_per_host(8)
        .user_agent(concat!("FDBase-Edge/", env!("CARGO_PKG_VERSION")));

    let proxy_cfg = get_active_network_proxy_config();
    if proxy_cfg.enabled {
        let no_proxy = proxy_cfg
            .no_proxy
            .as_deref()
            .and_then(reqwest::NoProxy::from_string);
        if let Some(ref http_url) = proxy_cfg.http_proxy {
            let mut proxy = reqwest::Proxy::http(http_url).map_err(|e| {
                EdgeError::InvalidConfig(format!("invalid trusted httpProxy '{http_url}': {e}"))
            })?;
            if let Some(ref np) = no_proxy {
                proxy = proxy.no_proxy(Some(np.clone()));
            }
            builder = builder.proxy(proxy);
        }
        if let Some(ref https_url) = proxy_cfg
            .https_proxy
            .as_ref()
            .or(proxy_cfg.http_proxy.as_ref())
        {
            let mut proxy = reqwest::Proxy::https(*https_url).map_err(|e| {
                EdgeError::InvalidConfig(format!("invalid trusted httpsProxy '{https_url}': {e}"))
            })?;
            if let Some(ref np) = no_proxy {
                proxy = proxy.no_proxy(Some(np.clone()));
            }
            builder = builder.proxy(proxy);
        }
    }

    if disable_redirects {
        builder = builder.redirect(reqwest::redirect::Policy::none());
    }

    let client = builder
        .build()
        .map_err(|e| EdgeError::Tls(format!("failed to build reqwest client: {e}")))?;

    if let Ok(mut guard) = cache.lock() {
        if guard.len() >= MAX_CACHED_HTTP_CLIENTS && !guard.contains_key(&cache_key) {
            guard.clear();
        }
        guard.insert(cache_key, client.clone());
    }
    Ok(client)
}

/// Builds a `tokio_tungstenite::Connector` backed by `rustls` (`ring`) and optional SPKI pinning.
/// Keeps ALPN at `http/1.1` so WebSocket upgrade handshakes always negotiate HTTP/1.1.
pub fn build_ws_connector(
    pinned_spki_sha256: Option<&str>,
) -> EdgeResult<tokio_tungstenite::Connector> {
    let tls_config = build_rustls_ws_client_config(pinned_spki_sha256)?;
    Ok(tokio_tungstenite::Connector::Rustls(tls_config))
}

#[derive(Debug)]
struct InspectionCaptureVerifier {
    captured_leaf: Arc<Mutex<Option<Vec<u8>>>>,
    provider: Arc<CryptoProvider>,
}

impl ServerCertVerifier for InspectionCaptureVerifier {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, TlsError> {
        if let Ok(mut guard) = self.captured_leaf.lock() {
            *guard = Some(end_entity.as_ref().to_vec());
        }
        Ok(ServerCertVerified::assertion())
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, TlsError> {
        verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

/// Pure read-only TLS certificate inspector for HTTPS servers.
/// Sends ZERO HTTP bytes and ZERO credentials; disconnects immediately after TLS handshake.
pub async fn inspect_server_tls_certificate(
    origin_or_url: &str,
    timeout: Duration,
) -> EdgeResult<ServerCertInspectionResult> {
    let parsed = Url::parse(origin_or_url.trim())
        .map_err(|e| EdgeError::InvalidConfig(format!("invalid server URL: {e}")))?;
    if parsed.scheme() != "https" {
        return Err(EdgeError::InvalidConfig(format!(
            "TLS certificate inspection requires https://, got '{}'",
            parsed.scheme()
        )));
    }
    let hostname = parsed
        .host_str()
        .ok_or_else(|| EdgeError::InvalidConfig("server URL missing hostname".to_string()))?
        .to_string();
    let port = parsed.port_or_known_default().unwrap_or(443);
    let origin = parsed.origin().ascii_serialization();

    let captured = Arc::new(Mutex::new(None::<Vec<u8>>));
    let provider = ensure_ring_crypto_provider();
    let verifier = Arc::new(InspectionCaptureVerifier {
        captured_leaf: captured.clone(),
        provider: provider.clone(),
    });
    let tls_config = ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| EdgeError::Tls(format!("rustls builder failed: {e}")))?
        .dangerous()
        .with_custom_certificate_verifier(verifier)
        .with_no_client_auth();

    let sni_host = hostname
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(&hostname);
    let server_name = ServerName::try_from(sni_host.to_string())
        .map_err(|e| EdgeError::Tls(format!("invalid TLS server name '{sni_host}': {e}")))?;

    let addr = format!("{hostname}:{port}");
    let connector = TlsConnector::from(Arc::new(tls_config));
    let tls_stream = tokio::time::timeout(timeout, async {
        let tcp = TcpStream::connect(&addr).await.map_err(EdgeError::Io)?;
        connector
            .connect(server_name, tcp)
            .await
            .map_err(|e| EdgeError::Tls(format!("TLS handshake failed: {e}")))
    })
    .await
    .map_err(|_| EdgeError::Timeout("TLS certificate inspection timed out".to_string()))??;

    // Immediately drop TLS stream without sending a single HTTP byte.
    drop(tls_stream);

    let cert_der = captured
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .ok_or_else(|| EdgeError::Tls("remote server did not present a TLS certificate".into()))?;

    parse_cert_inspection_result(&origin, sni_host, port, &cert_der)
}

/// Parses raw leaf DER certificate bytes into a `ServerCertInspectionResult`.
pub fn parse_cert_inspection_result(
    origin: &str,
    hostname: &str,
    port: u16,
    cert_der: &[u8],
) -> EdgeResult<ServerCertInspectionResult> {
    let (_, cert) = X509Certificate::from_der(cert_der)
        .map_err(|e| EdgeError::Tls(format!("failed to parse X.509 certificate: {e}")))?;
    let spki_sha256 = compute_cert_spki_sha256(cert_der)?;
    let fingerprint256 = compute_cert_sha256(cert_der);
    let subject = cert.subject().to_string();
    let issuer = cert.issuer().to_string();
    let self_signed = subject == issuer;
    let valid_from = cert.validity().not_before.to_rfc2822().unwrap_or_default();
    let valid_to = cert.validity().not_after.to_rfc2822().unwrap_or_default();

    let mut san_entries = Vec::new();
    let mut hostname_match = false;
    let host_lower = hostname.to_ascii_lowercase();

    if let Ok(Some(san_ext)) = cert.subject_alternative_name() {
        for name in &san_ext.value.general_names {
            match name {
                GeneralName::DNSName(dns) => {
                    san_entries.push(format!("DNS:{dns}"));
                    if dns_matches(&host_lower, &dns.to_ascii_lowercase()) {
                        hostname_match = true;
                    }
                }
                GeneralName::IPAddress(ip_bytes) => {
                    let ip_str = format_ip_bytes(ip_bytes);
                    san_entries.push(format!("IP:{ip_str}"));
                    if ip_str.eq_ignore_ascii_case(&host_lower)
                        || format!("[{ip_str}]").eq_ignore_ascii_case(&host_lower)
                    {
                        hostname_match = true;
                    }
                }
                _ => {}
            }
        }
    }

    if !hostname_match {
        for cn in cert.subject().iter_common_name() {
            if let Ok(cn_str) = cn.as_str()
                && dns_matches(&host_lower, &cn_str.to_ascii_lowercase())
            {
                hostname_match = true;
            }
        }
    }

    let subject_alt_name = if san_entries.is_empty() {
        None
    } else {
        Some(san_entries.join(", "))
    };

    Ok(ServerCertInspectionResult {
        origin: origin.to_string(),
        hostname: hostname.to_string(),
        port,
        subject,
        issuer,
        subject_alt_name,
        valid_from,
        valid_to,
        fingerprint256,
        spki_sha256,
        self_signed,
        hostname_match,
    })
}

fn dns_matches(hostname: &str, pattern: &str) -> bool {
    if hostname == pattern {
        return true;
    }
    if let Some(rest) = pattern.strip_prefix("*.")
        && let Some(idx) = hostname.find('.')
    {
        return &hostname[idx + 1..] == rest;
    }
    false
}

fn format_ip_bytes(bytes: &[u8]) -> String {
    match bytes.len() {
        4 => std::net::Ipv4Addr::new(bytes[0], bytes[1], bytes[2], bytes[3]).to_string(),
        16 => {
            let mut arr = [0u8; 16];
            arr.copy_from_slice(bytes);
            std::net::Ipv6Addr::from(arr).to_string()
        }
        _ => hex::encode(bytes),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;
    use tokio::net::TcpListener;
    use tokio_rustls::TlsAcceptor;

    #[test]
    fn normalize_spki_accepts_hex_colon_prefix_and_base64() {
        let raw_bytes = [0xab_u8; 32];
        let expected = hex::encode(raw_bytes);
        assert_eq!(normalize_spki_fingerprint(&expected).unwrap(), expected);
        assert_eq!(
            normalize_spki_fingerprint(&format!("sha256:{expected}")).unwrap(),
            expected
        );
        let b64 = BASE64.encode(raw_bytes);
        assert_eq!(normalize_spki_fingerprint(&b64).unwrap(), expected);
        assert!(normalize_spki_fingerprint("not-valid-pin").is_err());
    }

    #[tokio::test]
    async fn spki_pinning_accepts_matching_cert_and_rejects_mismatch() {
        let provider = ensure_ring_crypto_provider();
        let certified = rcgen::generate_simple_self_signed(vec!["localhost".to_string()]).unwrap();
        let cert_der = certified.cert.der().to_vec();
        let key_der = certified.signing_key.serialize_der();
        let expected_spki = compute_cert_spki_sha256(&cert_der).unwrap();

        let server_cfg = rustls::ServerConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(
                vec![CertificateDer::from(cert_der.clone())],
                rustls::pki_types::PrivateKeyDer::try_from(key_der).unwrap(),
            )
            .unwrap();

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let acceptor = TlsAcceptor::from(Arc::new(server_cfg));

        let server_task = tokio::spawn(async move {
            for _ in 0..3 {
                if let Ok((stream, _)) = listener.accept().await {
                    let acc = acceptor.clone();
                    tokio::spawn(async move {
                        if let Ok(mut tls) = acc.accept(stream).await {
                            let _ = tls.shutdown().await;
                        }
                    });
                }
            }
        });

        // 1. Inspect cert read-only
        let inspected = inspect_server_tls_certificate(
            &format!("https://127.0.0.1:{}", addr.port()),
            Duration::from_secs(3),
        )
        .await
        .unwrap();
        assert_eq!(inspected.spki_sha256, expected_spki);
        assert!(inspected.self_signed);

        // 2. Connect with matching pin succeeds
        let matching_cfg = build_rustls_client_config(Some(&expected_spki)).unwrap();
        let connector = TlsConnector::from(matching_cfg);
        let tcp = TcpStream::connect(addr).await.unwrap();
        let sni = ServerName::try_from("localhost").unwrap();
        assert!(connector.connect(sni.clone(), tcp).await.is_ok());

        // 3. Connect with wrong pin fails during TLS handshake BEFORE any HTTP bytes
        let wrong_pin = "00".repeat(32);
        let mismatch_cfg = build_rustls_client_config(Some(&wrong_pin)).unwrap();
        let bad_connector = TlsConnector::from(mismatch_cfg);
        let tcp2 = TcpStream::connect(addr).await.unwrap();
        assert!(bad_connector.connect(sni, tcp2).await.is_err());

        server_task.abort();
    }

    #[test]
    fn spki_pinning_verifies_leaf_validity_period() {
        let make_cert = |start_year: i32, end_year: i32| -> (CertificateDer<'static>, String) {
            let mut params = rcgen::CertificateParams::new(vec!["localhost".to_string()]).unwrap();
            params.not_before = rcgen::date_time_ymd(start_year, 1, 1);
            params.not_after = rcgen::date_time_ymd(end_year, 1, 1);
            let key = rcgen::KeyPair::generate().unwrap();
            let cert = params.self_signed(&key).unwrap();
            let der = cert.der().to_vec();
            let spki = compute_cert_spki_sha256(&der).unwrap();
            (CertificateDer::from(der), spki)
        };

        let sni = ServerName::try_from("localhost").unwrap();
        let now = UnixTime::now();

        // 1. Expired cert MUST be rejected even when SPKI matches
        let (expired_der, expired_spki) = make_cert(2020, 2021);
        let expired_verifier = SpkiPinningVerifier::new(&expired_spki).unwrap();
        let expired_res = expired_verifier.verify_server_cert(&expired_der, &[], &sni, &[], now);
        assert!(
            matches!(
                expired_res,
                Err(TlsError::InvalidCertificate(CertificateError::Expired))
            ),
            "expected Expired error, got {expired_res:?}"
        );

        // 2. Not-yet-valid cert MUST be rejected even when SPKI matches
        let (future_der, future_spki) = make_cert(2090, 2095);
        let future_verifier = SpkiPinningVerifier::new(&future_spki).unwrap();
        let future_res = future_verifier.verify_server_cert(&future_der, &[], &sni, &[], now);
        assert!(
            matches!(
                future_res,
                Err(TlsError::InvalidCertificate(CertificateError::NotValidYet))
            ),
            "expected NotValidYet error, got {future_res:?}"
        );

        // 3. Currently valid cert with matching SPKI MUST succeed
        let (valid_der, valid_spki) = make_cert(2020, 2095);
        let valid_verifier = SpkiPinningVerifier::new(&valid_spki).unwrap();
        assert!(
            valid_verifier
                .verify_server_cert(&valid_der, &[], &sni, &[], now)
                .is_ok()
        );
    }

    #[test]
    fn trusted_network_proxy_config_validates_persists_0600_and_builds_env() {
        let dir = tempfile::tempdir().unwrap();
        let certified = rcgen::generate_simple_self_signed(vec!["localhost".to_string()]).unwrap();
        let pem = certified.cert.pem();
        let ca_path = dir.path().join("corp-ca.pem");
        std::fs::write(&ca_path, &pem).unwrap();

        let certs = load_pem_certificates_from_file(&ca_path).unwrap();
        assert_eq!(certs.len(), 1);

        // Reject invalid proxy scheme & control chars
        assert!(
            validate_network_proxy_config(TrustedNetworkProxyConfig {
                enabled: true,
                http_proxy: Some("ftp://proxy.local:8080".into()),
                ..Default::default()
            })
            .is_err()
        );
        assert!(
            validate_network_proxy_config(TrustedNetworkProxyConfig {
                enabled: true,
                custom_ca_path: Some(dir.path().join("missing.pem").to_string_lossy().into()),
                ..Default::default()
            })
            .is_err()
        );

        let saved = save_network_proxy_config(
            dir.path(),
            TrustedNetworkProxyConfig {
                enabled: true,
                http_proxy: Some("http://127.0.0.1:7890".into()),
                https_proxy: None,
                no_proxy: Some("localhost,127.0.0.1,.corp.internal".into()),
                custom_ca_path: Some(ca_path.to_string_lossy().into()),
                updated_at: None,
            },
        )
        .unwrap();
        assert!(saved.enabled);
        assert!(saved.updated_at.is_some());

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.path().join(NETWORK_PROXY_FILENAME))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }

        let env = build_trusted_proxy_env(&saved);
        assert_eq!(
            env.get("HTTP_PROXY").map(String::as_str),
            Some("http://127.0.0.1:7890")
        );
        assert_eq!(
            env.get("HTTPS_PROXY").map(String::as_str),
            Some("http://127.0.0.1:7890")
        );
        assert_eq!(
            env.get("NO_PROXY").map(String::as_str),
            Some("localhost,127.0.0.1,.corp.internal")
        );
        assert_eq!(
            env.get("SSL_CERT_FILE").map(String::as_str),
            Some(ca_path.to_string_lossy().as_ref())
        );

        // Reset global active proxy state so other tests are unaffected
        let _ = set_active_network_proxy_config(TrustedNetworkProxyConfig::default());
    }
}

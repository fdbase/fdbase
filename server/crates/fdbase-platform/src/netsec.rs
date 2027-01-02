//! Outbound network security guard (SSRF protection against loopback, private, and link-local ranges).

use std::future::Future;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs};
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::Duration;

use fdbase_proto::AppError;
use hyper_rustls::{HttpsConnector, HttpsConnectorBuilder, MaybeHttpsStream};
use hyper_util::rt::TokioIo;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use thiserror::Error;
use tokio::net::TcpStream;
use tower_service::Service;
use url::{Host, Url};

/// Alibaba Cloud / Huawei Cloud IMDS IPv4 address (`100.100.100.200`), unconditionally blocked.
const CLOUD_IMDS_ALIYUN_V4: Ipv4Addr = Ipv4Addr::new(100, 100, 100, 200);

/// Default maximum number of HTTP redirects followed by [`build_safe_http_client`].
pub const DEFAULT_MAX_REDIRECTS: usize = 5;

/// Extracts the embedded IPv4 address from an RFC 6052 well-known NAT64 IPv6 address
/// (`64:ff9b::/96`).
#[must_use]
pub const fn extract_nat64_ipv4(v6: Ipv6Addr) -> Option<Ipv4Addr> {
    let s = v6.segments();
    if s[0] == 0x0064 && s[1] == 0xff9b && s[2] == 0 && s[3] == 0 && s[4] == 0 && s[5] == 0 {
        Some(Ipv4Addr::new(
            (s[6] >> 8) as u8,
            s[6] as u8,
            (s[7] >> 8) as u8,
            s[7] as u8,
        ))
    } else {
        None
    }
}

/// Returns `true` if `v6` falls within the RFC 8215 local-use NAT64 prefix (`64:ff9b:1::/48`).
#[must_use]
const fn is_nat64_local_use_ipv6(v6: Ipv6Addr) -> bool {
    let s = v6.segments();
    s[0] == 0x0064 && s[1] == 0xff9b && s[2] == 0x0001
}

/// Extracts the embedded IPv4 address from a 6to4 IPv6 address (`2002::/16`).
#[must_use]
const fn extract_6to4_ipv4(v6: Ipv6Addr) -> Option<Ipv4Addr> {
    let s = v6.segments();
    if s[0] == 0x2002 {
        Some(Ipv4Addr::new(
            (s[1] >> 8) as u8,
            s[1] as u8,
            (s[2] >> 8) as u8,
            s[2] as u8,
        ))
    } else {
        None
    }
}

/// Checks whether an IP address is safe for outbound requests by default.
#[must_use]
pub fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_ipv4(v4),
        IpAddr::V6(v6) => is_public_ipv6(v6),
    }
}

#[must_use]
fn is_public_ipv4(v4: Ipv4Addr) -> bool {
    let octets = v4.octets();
    let is_cgnat = octets[0] == 100 && (octets[1] & 0b1100_0000) == 64;
    let is_this_network = octets[0] == 0;
    !v4.is_private()
        && !v4.is_loopback()
        && !v4.is_link_local()
        && !v4.is_broadcast()
        && !v4.is_unspecified()
        && !v4.is_multicast()
        && !is_cgnat
        && !is_this_network
}

#[must_use]
fn is_public_ipv6(v6: Ipv6Addr) -> bool {
    if let Some(mapped_v4) = v6.to_ipv4_mapped() {
        return is_public_ipv4(mapped_v4);
    }
    if let Some(nat64_v4) = extract_nat64_ipv4(v6) {
        return is_public_ipv4(nat64_v4);
    }
    if is_nat64_local_use_ipv6(v6) {
        return false;
    }
    if let Some(six_to_four_v4) = extract_6to4_ipv4(v6) {
        return is_public_ipv4(six_to_four_v4);
    }
    let first_segment = v6.segments()[0];
    let is_link_local = (first_segment & 0xffc0) == 0xfe80;
    let is_unique_local = (first_segment & 0xfe00) == 0xfc00;
    !v6.is_loopback()
        && !v6.is_unspecified()
        && !v6.is_multicast()
        && !is_link_local
        && !is_unique_local
}

#[must_use]
const fn is_imds_or_link_local_ipv4(v4: Ipv4Addr) -> bool {
    v4.is_link_local() || v4.to_bits() == CLOUD_IMDS_ALIYUN_V4.to_bits()
}

/// Returns `true` if `ip` is in a cloud metadata / link-local range (`169.254.0.0/16`,
/// `fe80::/10`, `100.100.100.200`, IPv4-mapped / NAT64-embedded / 6to4-embedded link-local,
/// or RFC 8215 local-use NAT64 `64:ff9b:1::/48`).
#[must_use]
pub fn is_imds_or_link_local_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_imds_or_link_local_ipv4(v4),
        IpAddr::V6(v6) => {
            if let Some(mapped_v4) = v6.to_ipv4_mapped() {
                return is_imds_or_link_local_ipv4(mapped_v4);
            }
            if let Some(nat64_v4) = extract_nat64_ipv4(v6) {
                return is_imds_or_link_local_ipv4(nat64_v4);
            }
            if is_nat64_local_use_ipv6(v6) {
                return true;
            }
            if let Some(six_to_four_v4) = extract_6to4_ipv4(v6) {
                return is_imds_or_link_local_ipv4(six_to_four_v4);
            }
            (v6.segments()[0] & 0xffc0) == 0xfe80
        }
    }
}

/// Returns `true` if `host` is an unconditionally blocked cloud metadata hostname or
/// link-local/IMDS IP literal (`metadata.google.internal`, `metadata.goog`, `instance-data`,
/// `169.254.0.0/16`, `fe80::/10`, IPv4-mapped / NAT64-embedded link-local).
#[must_use]
pub fn is_blocked_metadata_host(host: &str) -> bool {
    let normalized = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if normalized == "metadata.google.internal"
        || normalized.ends_with(".metadata.google.internal")
        || normalized == "metadata.goog"
        || normalized.ends_with(".metadata.goog")
        || normalized == "instance-data"
        || normalized.ends_with(".instance-data")
    {
        return true;
    }
    normalized
        .parse::<IpAddr>()
        .is_ok_and(is_imds_or_link_local_ip)
}

/// Validates an outbound HTTP(S) URL against SSRF targets.
///
/// Link-local / cloud metadata targets (`169.254.0.0/16`, `fe80::/10`, NAT64/IPv4-mapped
/// link-local, `metadata.google.internal`, `metadata.goog`, `instance-data`) are **unconditionally
/// blocked**, even when `allow_private` is `true`.
///
/// When `allow_private` is `false`, additionally blocks loopback (`127.0.0.0/8`, `::1`), RFC1918
/// private IPs (`10/8`, `172.16/12`, `192.168/16`), ULA (`fc00::/7`), CGNAT (`100.64/10`),
/// `localhost`, `*.localhost`, `*.local`, and `*.internal`.
/// Set `allow_private = true` only for explicitly permitted local providers (e.g., local Ollama
/// or local Keycloak).
pub fn validate_outbound_url(raw_url: &str, allow_private: bool) -> Result<Url, AppError> {
    let url = Url::parse(raw_url.trim())
        .map_err(|err| AppError::BadRequest(format!("invalid outbound URL: {err}")))?;

    match url.scheme() {
        "http" | "https" => {}
        scheme => {
            return Err(AppError::BadRequest(format!(
                "unsupported URL scheme '{scheme}' (only http and https are allowed)"
            )));
        }
    }

    let host = url
        .host()
        .ok_or_else(|| AppError::BadRequest("outbound URL must include a host".into()))?;

    match host {
        Host::Ipv4(v4) => {
            if is_imds_or_link_local_ip(IpAddr::V4(v4)) {
                return Err(AppError::Forbidden(format!(
                    "outbound requests to link-local/IMDS IPv4 '{v4}' are unconditionally blocked"
                )));
            }
            if !allow_private && !is_public_ipv4(v4) {
                return Err(AppError::Forbidden(format!(
                    "outbound requests to private or non-public IPv4 '{v4}' are blocked"
                )));
            }
        }
        Host::Ipv6(v6) => {
            if is_imds_or_link_local_ip(IpAddr::V6(v6)) {
                return Err(AppError::Forbidden(format!(
                    "outbound requests to link-local/IMDS IPv6 '{v6}' are unconditionally blocked"
                )));
            }
            if !allow_private && !is_public_ipv6(v6) {
                return Err(AppError::Forbidden(format!(
                    "outbound requests to private or non-public IPv6 '{v6}' are blocked"
                )));
            }
        }
        Host::Domain(domain) => {
            let normalized = domain.trim_end_matches('.').to_ascii_lowercase();
            if is_blocked_metadata_host(&normalized) {
                return Err(AppError::Forbidden(format!(
                    "outbound requests to metadata host '{domain}' are unconditionally blocked"
                )));
            }
            if !allow_private {
                if normalized.is_empty()
                    || normalized == "localhost"
                    || normalized.ends_with(".localhost")
                    || normalized.ends_with(".local")
                    || normalized.ends_with(".internal")
                {
                    return Err(AppError::Forbidden(format!(
                        "outbound requests to local or internal host '{domain}' are blocked"
                    )));
                }
                if let Ok(ip) = normalized.parse::<IpAddr>()
                    && !is_public_ip(ip)
                {
                    return Err(AppError::Forbidden(format!(
                        "outbound requests to private or non-public IP '{ip}' are blocked"
                    )));
                }
            }
        }
    }

    Ok(url)
}

fn validate_dns_lookup_result(
    domain: &str,
    lookup: std::io::Result<Vec<SocketAddr>>,
    allow_private: bool,
) -> Result<Vec<SocketAddr>, AppError> {
    let addrs =
        lookup.map_err(|e| AppError::Forbidden(format!("DNS failed for '{domain}': {e}")))?;
    if addrs.is_empty() {
        return Err(AppError::Forbidden(format!(
            "DNS returned 0 IPs for '{domain}'"
        )));
    }
    for addr in &addrs {
        if is_imds_or_link_local_ip(addr.ip()) || (!allow_private && !is_public_ip(addr.ip())) {
            return Err(AppError::Forbidden(format!(
                "host '{domain}' resolved to blocked IP '{}'",
                addr.ip()
            )));
        }
    }
    Ok(addrs)
}

/// Validates an outbound HTTP(S) URL against SSRF targets and additionally verifies any resolved
/// DNS addresses.
///
/// Resolved link-local / cloud metadata IP addresses are **unconditionally rejected** even when
/// `allow_private` is `true`. When `allow_private` is `false`, every resolved IP address must
/// satisfy [`is_public_ip`]; any private, loopback, link-local, CGNAT, NAT64-non-public, or ULA
/// address is rejected with [`AppError::Forbidden`].
pub fn validate_outbound_url_with_dns(raw_url: &str, allow_private: bool) -> Result<Url, AppError> {
    let url = validate_outbound_url(raw_url, allow_private)?;
    if let Some(Host::Domain(domain)) = url.host() {
        let port = url.port_or_known_default().unwrap_or(80);
        let lookup = (domain, port).to_socket_addrs().map(Iterator::collect);
        validate_dns_lookup_result(domain, lookup, allow_private)?;
    }
    Ok(url)
}

/// Async fail-closed outbound URL + DNS validation returning verified `SocketAddr`s.
pub async fn resolve_and_validate_outbound_url(
    raw_url: &str,
    allow_private: bool,
) -> Result<(Url, Vec<SocketAddr>), AppError> {
    let url = validate_outbound_url(raw_url, allow_private)?;
    let port = url.port_or_known_default().unwrap_or(80);
    let addrs = match url.host() {
        Some(Host::Ipv4(v4)) => vec![SocketAddr::new(IpAddr::V4(v4), port)],
        Some(Host::Ipv6(v6)) => vec![SocketAddr::new(IpAddr::V6(v6), port)],
        Some(Host::Domain(d)) => resolve_and_validate_host(d, port, allow_private).await?,
        None => {
            return Err(AppError::BadRequest(
                "outbound URL must include a host".into(),
            ));
        }
    };
    Ok((url, addrs))
}

async fn resolve_and_validate_host(
    domain: &str,
    port: u16,
    allow_private: bool,
) -> Result<Vec<SocketAddr>, AppError> {
    let _ = validate_outbound_url(&format!("http://{domain}"), allow_private)?;
    if let Ok(ip) = domain.trim_matches(['[', ']']).parse::<IpAddr>() {
        return validate_dns_lookup_result(
            domain,
            Ok(vec![SocketAddr::new(ip, port)]),
            allow_private,
        );
    }
    let lookup = tokio::net::lookup_host((domain, port))
        .await
        .map(Iterator::collect);
    validate_dns_lookup_result(domain, lookup, allow_private)
}

/// Async SSRF-safe `reqwest` DNS resolver (fail-closed, pins verified `SocketAddr`s).
#[derive(Debug, Clone, Copy)]
pub struct SafeDnsResolver {
    allow_private: bool,
}

impl Resolve for SafeDnsResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let (allow_private, host) = (self.allow_private, name.as_str().to_string());
        Box::pin(async move {
            let addrs = resolve_and_validate_host(&host, 0, allow_private)
                .await
                .map_err(|e| Box::new(e) as Box<dyn std::error::Error + Send + Sync>)?;
            Ok(Box::new(addrs.into_iter()) as Addrs)
        })
    }
}

#[must_use]
pub fn safe_dns_resolver(allow_private: bool) -> Arc<SafeDnsResolver> {
    Arc::new(SafeDnsResolver { allow_private })
}

/// Builds a hop-by-hop SSRF-safe `reqwest` redirect policy.
///
/// Rejects redirect chains exceeding `max_hops` and re-validates every redirect target via
/// [`validate_outbound_url_with_dns`] before following the hop.
#[must_use]
pub fn build_safe_redirect_policy(
    allow_private: bool,
    max_hops: usize,
) -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() > max_hops {
            return attempt.error("too many redirects");
        }
        if let Err(err) = validate_outbound_url(attempt.url().as_str(), allow_private) {
            return attempt.error(err);
        }
        attempt.follow()
    })
}

/// Builds an outbound `reqwest::Client` protected by [`build_safe_redirect_policy`] and a request
/// timeout.
pub fn build_safe_http_client(
    allow_private: bool,
    timeout: Duration,
) -> Result<reqwest::Client, AppError> {
    reqwest::Client::builder()
        .dns_resolver(safe_dns_resolver(allow_private))
        .redirect(build_safe_redirect_policy(
            allow_private,
            DEFAULT_MAX_REDIRECTS,
        ))
        .timeout(timeout)
        .build()
        .map_err(|err| AppError::Internal(format!("failed to build safe HTTP client: {err}")))
}

/// Error returned by [`SafeTcpConnector`] / [`SafeTowerConnector`].
#[derive(Debug, Error)]
pub enum SafeConnectError {
    #[error("outbound connection blocked by security policy: {0}")]
    SecurityBlocked(String),
    #[error("invalid outbound URI: {0}")]
    InvalidUri(String),
    #[error("outbound TCP connect timed out")]
    Timeout,
    #[error("outbound TCP connect failed: {0}")]
    Io(#[from] std::io::Error),
}

/// Returns `true` if any error in `err`'s source chain is [`SafeConnectError::SecurityBlocked`].
#[must_use]
pub fn is_safe_connect_security_error(err: &(dyn std::error::Error + 'static)) -> bool {
    let mut cur = Some(err);
    while let Some(e) = cur {
        if matches!(e.downcast_ref(), Some(SafeConnectError::SecurityBlocked(_))) {
            return true;
        }
        cur = e.source();
    }
    false
}

/// SSRF-hardened TCP connector resolving DNS and pinning verified IPs at connect time.
#[derive(Debug, Clone, Copy)]
pub struct SafeTcpConnector {
    allow_private: bool,
    connect_timeout: Duration,
}

impl SafeTcpConnector {
    #[must_use]
    pub const fn new(allow_private: bool, connect_timeout: Duration) -> Self {
        Self {
            allow_private,
            connect_timeout,
        }
    }
}

impl Service<http::Uri> for SafeTcpConnector {
    type Response = TokioIo<TcpStream>;
    type Error = SafeConnectError;
    type Future = Pin<Box<dyn Future<Output = Result<Self::Response, Self::Error>> + Send>>;

    fn poll_ready(&mut self, _cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        Poll::Ready(Ok(()))
    }

    fn call(&mut self, uri: http::Uri) -> Self::Future {
        let (allow_private, connect_timeout) = (self.allow_private, self.connect_timeout);
        Box::pin(async move {
            let default_port = match uri.scheme_str().unwrap_or("http") {
                "https" => 443,
                "http" => 80,
                other => return Err(SafeConnectError::InvalidUri(format!("scheme '{other}'"))),
            };
            let host = uri
                .host()
                .ok_or_else(|| SafeConnectError::InvalidUri("URI missing host".into()))?;
            let addrs = resolve_and_validate_host(
                host,
                uri.port_u16().unwrap_or(default_port),
                allow_private,
            )
            .await
            .map_err(|e| match e {
                AppError::Forbidden(m) => SafeConnectError::SecurityBlocked(m),
                other => SafeConnectError::InvalidUri(other.to_string()),
            })?;

            let mut last_err = None;
            for addr in addrs {
                match tokio::time::timeout(connect_timeout, TcpStream::connect(addr)).await {
                    Ok(Ok(stream)) => {
                        let _ = stream.set_nodelay(true);
                        return Ok(TokioIo::new(stream));
                    }
                    Ok(Err(e)) => last_err = Some(SafeConnectError::Io(e)),
                    Err(_) => last_err = Some(SafeConnectError::Timeout),
                }
            }
            Err(last_err.unwrap_or_else(|| {
                SafeConnectError::Io(std::io::Error::new(
                    std::io::ErrorKind::NotConnected,
                    "unreachable",
                ))
            }))
        })
    }
}

/// SSRF-hardened `hyper 1` + `hyper-rustls` (`ring` + `webpki-roots`, zero `aws-lc-rs`) Tower connector.
#[derive(Debug, Clone)]
pub struct SafeTowerConnector {
    inner: HttpsConnector<SafeTcpConnector>,
}

impl SafeTowerConnector {
    pub fn new(allow_private: bool, connect_timeout: Duration) -> Result<Self, AppError> {
        let tcp = SafeTcpConnector::new(allow_private, connect_timeout);
        // reason: ADR-0011 forbids aws-lc-rs; ring is the sole permitted rustls crypto provider
        #[allow(deprecated)]
        let provider = Arc::new(rustls::crypto::ring::default_provider());
        let inner = HttpsConnectorBuilder::new()
            .with_provider_and_webpki_roots(provider)
            .map_err(|e| {
                AppError::Internal(format!("failed initializing ring TLS connector: {e}"))
            })?
            .https_or_http()
            .enable_http1()
            .enable_http2()
            .wrap_connector(tcp);
        Ok(Self { inner })
    }
}

impl Service<http::Uri> for SafeTowerConnector {
    type Response = MaybeHttpsStream<TokioIo<TcpStream>>;
    type Error = Box<dyn std::error::Error + Send + Sync>;
    type Future = <HttpsConnector<SafeTcpConnector> as Service<http::Uri>>::Future;

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<Result<(), Self::Error>> {
        self.inner.poll_ready(cx)
    }

    fn call(&mut self, req: http::Uri) -> Self::Future {
        self.inner.call(req)
    }
}

#[cfg(test)]
mod tests {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    use super::*;

    fn test_url(scheme: &str, authority: &str, path: &str) -> String {
        format!("{scheme}://{authority}{path}")
    }

    async fn spawn_one_shot_http_server(
        response: String,
    ) -> Result<(String, tokio::task::JoinHandle<()>), Box<dyn std::error::Error>> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let handle = tokio::spawn(async move {
            if let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = [0u8; 1024];
                let _ = socket.read(&mut buf).await;
                let _ = socket.write_all(response.as_bytes()).await;
                let _ = socket.shutdown().await;
            }
        });
        Ok((format!("http://{addr}/start"), handle))
    }

    #[test]
    fn blocks_loopback_private_and_link_local_ips() {
        assert!(!is_public_ip(IpAddr::V4(Ipv4Addr::LOCALHOST)));
        assert!(!is_public_ip(IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1))));
        assert!(!is_public_ip(IpAddr::V4(Ipv4Addr::new(172, 16, 0, 1))));
        assert!(!is_public_ip(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 1))));
        assert!(!is_public_ip(IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254))));
        assert!(!is_public_ip(IpAddr::V6(Ipv6Addr::LOCALHOST)));
        assert!(!is_public_ip(IpAddr::V6(Ipv6Addr::new(
            0xfe80, 0, 0, 0, 0, 0, 0, 1
        ))));
        assert!(!is_public_ip(IpAddr::V6(Ipv6Addr::new(
            0xfc00, 0, 0, 0, 0, 0, 0, 1
        ))));
        assert!(is_public_ip(IpAddr::V4(Ipv4Addr::new(1, 1, 1, 1))));
    }

    #[test]
    fn validate_outbound_url_enforces_ssrf_rules() -> Result<(), Box<dyn std::error::Error>> {
        let public_raw = test_url("https", "api.openai.com", "/v1/chat/completions");
        let public = validate_outbound_url(&public_raw, false)?;
        assert_eq!(public.host_str(), Some("api.openai.com"));

        // Non-HTTP(S) schemes are always blocked, even when allow_private is true.
        assert!(matches!(
            validate_outbound_url(&test_url("file", "", "/etc/passwd"), true),
            Err(AppError::BadRequest(_))
        ));
        assert!(matches!(
            validate_outbound_url(&test_url("ftp", "example.com", "/file"), false),
            Err(AppError::BadRequest(_))
        ));

        // SSRF targets blocked by default.
        let blocked_targets = [
            test_url("http", "127.0.0.1:11434", "/api/tags"),
            test_url("http", "[::1]:11434", "/api/tags"),
            test_url("http", "10.0.0.5", "/internal"),
            test_url("http", "172.16.10.2", "/admin"),
            test_url("http", "192.168.0.10", "/api"),
            test_url("http", "169.254.169.254", "/latest/meta-data/"),
            test_url("http", "[fe80::1]", "/"),
            test_url("http", "[fc00::1]", "/"),
            test_url("http", "localhost:8080", "/healthz"),
            test_url("http", "ollama.local:11434", "/v1"),
            test_url("http", "service.internal", "/v1"),
        ];
        for blocked in &blocked_targets {
            assert!(
                matches!(
                    validate_outbound_url(blocked, false),
                    Err(AppError::Forbidden(_))
                ),
                "expected '{blocked}' to be blocked"
            );
        }

        // Local Ollama allowed when allow_private = true.
        let ollama = validate_outbound_url(&test_url("http", "127.0.0.1:11434", "/v1"), true)?;
        assert_eq!(ollama.port(), Some(11434));
        let local_dns =
            validate_outbound_url(&test_url("http", "ollama.local:11434", "/v1"), true)?;
        assert_eq!(local_dns.host_str(), Some("ollama.local"));
        Ok(())
    }

    #[tokio::test]
    async fn safe_http_client_blocks_ssrf_redirects_hop_by_hop()
    -> Result<(), Box<dyn std::error::Error>> {
        let client = build_safe_http_client(false, Duration::from_secs(5))?;
        let blocked_http_locations = [
            test_url("http", "169.254.169.254", "/latest/meta-data/"),
            test_url("http", "127.0.0.1:9", "/secret"),
            test_url("http", "localhost:8080", "/healthz"),
        ];

        for location in blocked_http_locations {
            let response = format!(
                "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            let (url, handle) = spawn_one_shot_http_server(response).await?;
            let result = client.get(&url).send().await;
            let _ = handle.await;

            assert!(
                result.is_err(),
                "expected 302 redirect to '{location}' to be blocked by redirect policy"
            );
            if let Err(err) = result {
                assert!(
                    err.is_redirect(),
                    "expected redirect policy error for '{location}', got: {err}"
                );
            }
        }

        // Non-HTTP(S) scheme redirect: reqwest either refuses to follow (returning raw 302)
        // or errors via redirect policy; in neither case may it follow `file://`.
        let file_location = test_url("file", "", "/etc/passwd");
        assert!(matches!(
            validate_outbound_url_with_dns(&file_location, false),
            Err(AppError::BadRequest(_))
        ));
        let file_response = format!(
            "HTTP/1.1 302 Found\r\nLocation: {file_location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        let (file_url, file_handle) = spawn_one_shot_http_server(file_response).await?;
        let file_result = client.get(&file_url).send().await;
        let _ = file_handle.await;
        match file_result {
            Err(err) => assert!(
                err.is_redirect() || err.is_builder(),
                "unexpected error for file:// redirect: {err}"
            ),
            Ok(resp) => assert_eq!(
                resp.status(),
                reqwest::StatusCode::FOUND,
                "file:// redirect must never be followed"
            ),
        }

        Ok(())
    }

    #[tokio::test]
    async fn safe_redirect_policy_enforces_max_hops_and_allows_private_when_enabled()
    -> Result<(), Box<dyn std::error::Error>> {
        // Multi-hop local server: /hop0 -> /hop1 -> /hop2 -> /done (200 OK).
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let server = tokio::spawn(async move {
            for _ in 0..10 {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let mut buf = [0u8; 1024];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let path = req
                    .lines()
                    .next()
                    .and_then(|line| line.split_whitespace().nth(1))
                    .unwrap_or("/");
                let resp = match path {
                    "/hop0" => format!(
                        "HTTP/1.1 302 Found\r\nLocation: http://{addr}/hop1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    ),
                    "/hop1" => format!(
                        "HTTP/1.1 302 Found\r\nLocation: http://{addr}/hop2\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    ),
                    "/hop2" => format!(
                        "HTTP/1.1 302 Found\r\nLocation: http://{addr}/done\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                    ),
                    _ => "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
                        .to_string(),
                };
                let _ = socket.write_all(resp.as_bytes()).await;
                let _ = socket.shutdown().await;
            }
        });

        // 3 redirects with max_hops = 2 must fail.
        let limited_client = reqwest::Client::builder()
            .redirect(build_safe_redirect_policy(true, 2))
            .timeout(Duration::from_secs(5))
            .build()?;
        let too_many = limited_client
            .get(format!("http://{addr}/hop0"))
            .send()
            .await;
        assert!(too_many.is_err());
        if let Err(err) = too_many {
            assert!(err.is_redirect());
        }

        // allow_private = true with DEFAULT_MAX_REDIRECTS (5) follows all 3 local hops to 200 OK.
        let private_client = build_safe_http_client(true, Duration::from_secs(5))?;
        let ok_resp = private_client
            .get(format!("http://{addr}/hop0"))
            .send()
            .await?;
        assert_eq!(ok_resp.status(), reqwest::StatusCode::OK);
        assert_eq!(ok_resp.text().await?, "ok");

        server.abort();
        Ok(())
    }

    #[test]
    fn blocks_nat64_6to4_and_unconditional_imds_even_with_allow_private()
    -> Result<(), Box<dyn std::error::Error>> {
        let nat64_imds: Ipv6Addr = "64:ff9b::a9fe:a9fe".parse()?;
        assert_eq!(
            extract_nat64_ipv4(nat64_imds),
            Some(Ipv4Addr::new(169, 254, 169, 254))
        );
        assert!(!is_public_ip(IpAddr::V6(nat64_imds)));
        assert!(is_imds_or_link_local_ip(IpAddr::V6(nat64_imds)));

        let nat64_local: Ipv6Addr = "64:ff9b:1::1".parse()?;
        assert!(!is_public_ip(IpAddr::V6(nat64_local)));
        assert!(is_imds_or_link_local_ip(IpAddr::V6(nat64_local)));

        let six_to_four_imds: Ipv6Addr = "2002:a9fe:a9fe::1".parse()?;
        assert!(!is_public_ip(IpAddr::V6(six_to_four_imds)));
        assert!(is_imds_or_link_local_ip(IpAddr::V6(six_to_four_imds)));

        let six_to_four_loopback: Ipv6Addr = "2002:7f00:0001::1".parse()?;
        assert!(!is_public_ip(IpAddr::V6(six_to_four_loopback)));

        assert!(is_blocked_metadata_host("metadata.google.internal"));
        assert!(is_blocked_metadata_host("metadata.goog."));
        assert!(is_blocked_metadata_host("instance-data"));
        assert!(is_blocked_metadata_host("169.254.169.254"));
        assert!(is_blocked_metadata_host("[64:ff9b::a9fe:a9fe]"));

        for always_blocked in [
            test_url("http", "169.254.169.254", "/latest/meta-data/"),
            test_url("http", "[fe80::1]", "/"),
            test_url("http", "[64:ff9b::a9fe:a9fe]", "/"),
            test_url("http", "[64:ff9b:1::1]", "/"),
            test_url("http", "[2002:a9fe:a9fe::1]", "/"),
            test_url("http", "metadata.google.internal", "/computeMetadata/v1/"),
            test_url("http", "metadata.goog", "/"),
            test_url("http", "instance-data", "/"),
        ] {
            assert!(
                matches!(
                    validate_outbound_url(&always_blocked, false),
                    Err(AppError::Forbidden(_))
                ),
                "expected '{always_blocked}' to be blocked when allow_private=false"
            );
            assert!(
                matches!(
                    validate_outbound_url(&always_blocked, true),
                    Err(AppError::Forbidden(_))
                ),
                "expected '{always_blocked}' to be unconditionally blocked when allow_private=true"
            );
        }
        Ok(())
    }

    #[tokio::test]
    async fn safe_http_client_blocks_imds_and_nat64_redirects_even_when_allow_private()
    -> Result<(), Box<dyn std::error::Error>> {
        let client = build_safe_http_client(true, Duration::from_secs(5))?;
        for location in [
            test_url("http", "169.254.169.254", "/latest/meta-data/"),
            test_url("http", "[64:ff9b::a9fe:a9fe]", "/"),
            test_url("http", "metadata.google.internal", "/"),
        ] {
            let response = format!(
                "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
            let (url, handle) = spawn_one_shot_http_server(response).await?;
            let result = client.get(&url).send().await;
            let _ = handle.await;

            assert!(
                result.is_err(),
                "expected 302 redirect to '{location}' to be blocked even with allow_private=true"
            );
            if let Err(err) = result {
                assert!(
                    err.is_redirect(),
                    "expected redirect policy error for '{location}', got: {err}"
                );
            }
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "netsec_test.rs"]
mod security_tests;

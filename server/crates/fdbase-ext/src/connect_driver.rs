//! ADR-0009 §4 zero-trust `ConnectDriver` trait & L1 `advertise_routes` anti-SSRF validator.

use std::net::IpAddr;
use std::path::PathBuf;
use std::str::FromStr;

use fdbase_platform::netsec::{is_imds_or_link_local_ip, is_public_ip};
use fdbase_proto::{AppError, dto::connect::*};
use tokio::sync::broadcast;
use tokio_util::sync::CancellationToken;
use url::Url;

use crate::tools::BoxFuture;

pub type RouteChangeStream = broadcast::Receiver<Vec<AdvertisedRouteView>>;

#[derive(Debug, Clone)]
pub struct ConnectDriverContext {
    pub host_id: String,
    pub e2ee_socket_path: Option<PathBuf>,
    pub offline_only: bool,
    pub allowed_egress_domains: Vec<String>,
    pub cancel: CancellationToken,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConnectDriverStatus {
    pub driver_id: String,
    pub state: ConnectDriverRuntimeState,
    pub detail: Option<String>,
}

pub trait ConnectDriver: Send + Sync {
    fn driver_id(&self) -> &str;
    fn is_builtin(&self) -> bool {
        false
    }
    fn start<'a>(&'a self, ctx: ConnectDriverContext) -> BoxFuture<'a, Result<(), AppError>>;
    fn stop<'a>(&'a self) -> BoxFuture<'a, Result<(), AppError>>;
    fn advertise_routes<'a>(&'a self) -> BoxFuture<'a, Result<Vec<AdvertisedRouteView>, AppError>>;
    fn watch_routes<'a>(&'a self) -> BoxFuture<'a, Result<RouteChangeStream, AppError>>;
    fn status(&self) -> ConnectDriverStatus;
}

/// L1 anti-SSRF validator: third-party `ext.connect.*` routes must be allowlisted public `wss://`.
pub fn validate_advertised_routes(
    drv: &str,
    builtin: bool,
    allow: &[String],
    routes: &[AdvertisedRouteView],
) -> Result<Vec<AdvertisedRouteView>, AppError> {
    for r in routes {
        let u = Url::parse(r.url.trim()).map_err(|e| AppError::BadRequest(e.to_string()))?;
        let raw = u
            .host_str()
            .ok_or_else(|| AppError::BadRequest("missing host".into()))?;
        let h = raw.trim_matches(['[', ']']).to_ascii_lowercase();
        let ip = IpAddr::from_str(&h).ok();
        if h == "metadata.google.internal" || ip.is_some_and(is_imds_or_link_local_ip) {
            return Err(AppError::Forbidden(format!("{drv}: IMDS blocked")));
        }
        if builtin {
            if !matches!(u.scheme(), "ws" | "wss") {
                return Err(AppError::BadRequest("ws/wss required".into()));
            }
            continue;
        }
        let int = h == "localhost"
            || [".localhost", ".local", ".internal", ".ts.net"]
                .iter()
                .any(|s| h.ends_with(s))
            || ip.is_some_and(|a| !is_public_ip(a));
        let ok = allow.iter().any(|p| {
            let p = p.trim().to_ascii_lowercase();
            p.strip_prefix("*.").map_or(!p.is_empty() && h == p, |s| {
                h.len() > s.len() && h.ends_with(s) && h.as_bytes()[h.len() - s.len() - 1] == b'.'
            })
        });
        let local_k = matches!(r.kind, ConnectRouteKind::Lan | ConnectRouteKind::Tailscale);
        if u.scheme() != "wss" || local_k || int || !ok {
            return Err(AppError::Forbidden(format!("{drv}: route rejected")));
        }
    }
    Ok(routes.to_vec())
}

#[cfg(test)]
#[path = "connect_driver_test.rs"]
mod tests;

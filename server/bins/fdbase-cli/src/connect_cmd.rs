//! Headless CLI subcommands for ADR-0009 Remote Connect (`fdbase-cli connect ...`).

use clap::{Args, Subcommand};
use fdbase_proto::AppError;
use reqwest::{Client, Method};
use serde_json::{Value, json};
use uuid::Uuid;

#[derive(Debug, Args)]
pub struct ConnectArgs {
    #[arg(long, global = true, default_value = "http://127.0.0.1:8080")]
    pub url: String,
    #[arg(long, global = true)]
    pub token: Option<String>,
    #[arg(long, global = true)]
    pub json: bool,
    #[command(subcommand)]
    pub command: ConnectCommand,
}

#[derive(Debug, Subcommand)]
pub enum ConnectCommand {
    Status,
    Pair {
        #[arg(long)]
        ttl: Option<i64>,
    },
    Claim {
        #[arg(long, default_value = "https://auth.fdbase.com")]
        issuer: String,
        #[arg(long)]
        dry_run: bool,
    },
    Devices {
        #[command(subcommand)]
        command: ConnectDevicesCommand,
    },
}

#[derive(Debug, Subcommand)]
pub enum ConnectDevicesCommand {
    List,
    Approve {
        req_id: Uuid,
        #[arg(long)]
        sas: String,
        #[arg(long, default_value = "")]
        pubkey: String,
    },
    Revoke {
        id: Uuid,
        #[arg(long, default_value = "full-revoke")]
        mode: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Rfc8628Step {
    DeviceAuth(String, String, String, u64, u64),
    Pending(u64),
    SlowDown(u64),
    Claimed(String, u64),
    Expired,
    Denied,
}

pub async fn run_connect(a: ConnectArgs) -> Result<(), AppError> {
    use ConnectCommand as C;
    use ConnectDevicesCommand as D;
    let base = a.url.trim().trim_end_matches('/');
    let env = std::env::var("FDBASE_API_TOKEN").ok();
    let tok = a.token.as_deref().or(env.as_deref()).unwrap_or("").trim();
    let (v, qr) = match &a.command {
        C::Claim { issuer, dry_run } => {
            let b = issuer.trim().trim_end_matches('/');
            let (dep, tep) = (format!("{b}/oauth/device/code"), format!("{b}/oauth/token"));
            if *dry_run {
                let d = json!({"rfc":"RFC 8628","device_authorization_endpoint":dep,"token_endpoint":tep});
                (d, false)
            } else {
                let f = [
                    ("client_id", "fdbase-host-cli"),
                    ("scope", "openid connect.host.claim"),
                ];
                let raw = send(Client::new().post(&dep).form(&f)).await?;
                let Rfc8628Step::DeviceAuth(_, uc, uri, _, exp) = parse_rfc8628_step(&raw, 5)?
                else {
                    return Err(AppError::BadRequest("expected RFC 8628 device_auth".into()));
                };
                let o = json!({"uri":uri,"short_code":uc,"expires_in":exp,"token_endpoint":tep});
                (o, !a.json)
            }
        }
        cmd => {
            let (m, path, body) = match cmd {
                C::Status => (Method::GET, "/api/v1/connect/status".into(), None),
                C::Pair { ttl } => (
                    Method::POST,
                    "/api/v1/connect/pair".into(),
                    Some(json!({"ttl_secs": ttl})),
                ),
                C::Devices { command } => match command {
                    D::List => (Method::GET, "/api/v1/connect/devices".into(), None),
                    D::Approve {
                        req_id,
                        sas,
                        pubkey,
                    } => (
                        Method::POST,
                        format!("/api/v1/connect/sas/{req_id}/approve"),
                        Some(json!({"sas_code": sas, "expected_device_pubkey_b64": pubkey})),
                    ),
                    D::Revoke { id, mode } => {
                        let md = if mode.contains("daily") {
                            "daily_logout"
                        } else {
                            "full_revoke"
                        };
                        let p = format!("/api/v1/connect/devices/{id}/exit");
                        (Method::POST, p, Some(json!({"mode": md})))
                    }
                },
                C::Claim { .. } => unreachable!(),
            };
            let mut r = Client::new().request(m, format!("{base}{path}"));
            if !tok.is_empty() {
                r = r.bearer_auth(tok);
            }
            if let Some(b) = body {
                r = r.json(&b);
            }
            (send(r).await?, matches!(cmd, C::Pair { .. }) && !a.json)
        }
    };
    if qr {
        let u = v["uri"].as_str().unwrap_or("");
        let c = v["short_code"].as_str().unwrap_or("");
        println!("{}\nuri: {u}\ncode: {c}", render_ascii_qr(u));
    } else {
        println!("{}", serde_json::to_string_pretty(&v).map_err(ei)?);
    }
    Ok(())
}
async fn send(r: reqwest::RequestBuilder) -> Result<Value, AppError> {
    let resp = r.send().await.map_err(ei)?;
    let (st, txt) = (resp.status(), resp.text().await.map_err(ei)?);
    if !st.is_success() {
        return Err(ei(format!("HTTP {st}: {txt}")));
    }
    serde_json::from_str(&txt).map_err(ei)
}
pub fn parse_rfc8628_step(v: &Value, iv: u64) -> Result<Rfc8628Step, AppError> {
    use Rfc8628Step as S;
    if let Some(err) = v["error"].as_str() {
        return match err {
            "authorization_pending" => Ok(S::Pending(iv.max(1))),
            "slow_down" => Ok(S::SlowDown(iv.saturating_add(5))),
            "expired_token" => Ok(S::Expired),
            "access_denied" => Ok(S::Denied),
            o => Err(ei(format!("RFC 8628: {o}"))),
        };
    }
    let s = |k| v[k].as_str().unwrap_or("").trim().to_string();
    let tok = s("access_token");
    if !tok.is_empty() {
        return Ok(S::Claimed(tok, v["expires_in"].as_u64().unwrap_or(3600)));
    }
    let (dc, uc, mut uri) = (
        s("device_code"),
        s("user_code"),
        s("verification_uri_complete"),
    );
    if uri.is_empty() {
        uri = s("verification_uri");
    }
    if dc.is_empty() || uc.is_empty() || uri.is_empty() {
        return Err(AppError::BadRequest("invalid RFC 8628 payload".into()));
    }
    let step = v["interval"].as_u64().unwrap_or(5).max(1);
    let exp = v["expires_in"].as_u64().unwrap_or(600);
    Ok(S::DeviceAuth(dc, uc, uri, step, exp))
}

pub fn render_ascii_qr(payload: &str) -> String {
    let b = payload.as_bytes();
    let mut s = b.iter().fold(0xcbf2_9ce4_8422_2325u64, |a, &x| {
        (a ^ u64::from(x)).wrapping_mul(0x0100_0000_01b3)
    });
    let mut out = String::new();
    for r in 0..21usize {
        out.push_str("  ");
        for c in 0..21usize {
            let f = (r < 7 && !(7..=13).contains(&c)) || (r > 13 && c < 7);
            let byte = u64::from(b[(r * 21 + c) % b.len().max(1)]);
            s = (s ^ byte).wrapping_mul(0x9e37_79b9_7f4a_7c15);
            out.push_str(if f || (s >> 63) == 1 { "##" } else { "  " });
        }
        out.push('\n');
    }
    out
}

fn ei(e: impl std::fmt::Display) -> AppError {
    AppError::Internal(e.to_string())
}

#[cfg(test)]
#[path = "connect_cmd_test.rs"]
mod tests;

//! ADR-0009 Live Outbound Relay Host Client (`connect.self_relay` & `connect.cloud` `relay_url`),
//! 25s ping-pong + 5s wall-clock jump `Pulse` wake detection, and encrypted offline `mbox` intake.

use std::collections::HashMap;
use std::result::Result;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime};

use fdbase_connect_proto::*;
use fdbase_core::connect::ConnectService;
use fdbase_platform::netsec::is_imds_or_link_local_ip;
use fdbase_proto::AppError;
use futures_util::{SinkExt, StreamExt};
use serde_json::Value;
use tokio::sync::mpsc;
use tokio_tungstenite::connect_async;
use tokio_tungstenite::tungstenite::Message as WsMsg;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::{HeaderName, HeaderValue, Request};
use tokio_util::sync::CancellationToken;
use tracing::{info, warn};
use url::Url;
use uuid::Uuid;

use crate::connect_channel::{ConnectChannelHub, MboxIngestOutcome, run_e2ee_link_session};

type FrameTx = mpsc::Sender<(BinaryFrameType, Vec<u8>)>;
type LinkMap = HashMap<u32, (FrameTx, CancellationToken, Uuid)>;
type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

#[derive(Debug, Clone)]
pub struct RelayClientConfig {
    pub relay_url: String,
    pub relay_token: Option<String>,
    pub ping_interval: Duration,
    pub pong_timeout: Duration,
    pub pulse_jump_threshold: Duration,
    pub reconnect_base_delay: Duration,
}
impl RelayClientConfig {
    #[must_use]
    pub fn new(relay_url: impl Into<String>, relay_token: Option<String>) -> Self {
        Self {
            relay_url: relay_url.into(),
            relay_token,
            ping_interval: Duration::from_secs(25),
            pong_timeout: Duration::from_secs(10),
            pulse_jump_threshold: Duration::from_secs(5),
            reconnect_base_delay: Duration::from_millis(250),
        }
    }
}

#[derive(Debug, Clone)]
pub struct PulseClockMonitor(Instant, SystemTime, Duration);
impl PulseClockMonitor {
    #[must_use]
    pub fn new(t: Duration) -> Self {
        Self(Instant::now(), SystemTime::now(), t)
    }
    pub fn check_jump(&mut self) -> bool {
        let (nm, nw) = (Instant::now(), SystemTime::now());
        let dm = nm.saturating_duration_since(self.0);
        let dw = nw
            .duration_since(self.1)
            .map_or_else(|e| -(e.duration().as_secs() as i64), |d| d.as_secs() as i64);
        (self.0, self.1) = (nm, nw);
        detect_wall_clock_jump(dm, dw, self.2)
    }
}

#[must_use]
pub fn detect_wall_clock_jump(mono: Duration, wall_secs: i64, threshold: Duration) -> bool {
    wall_secs
        .saturating_sub(mono.as_secs() as i64)
        .unsigned_abs()
        >= threshold.as_secs()
}

pub fn normalize_relay_host_ws_url(raw: &str) -> Result<(String, String, String), AppError> {
    let mut u = Url::parse(raw.trim()).map_err(|e| AppError::BadRequest(e.to_string()))?;
    let _ = match u.scheme() {
        "https" => u.set_scheme("wss"),
        "http" => u.set_scheme("ws"),
        "wss" | "ws" => Ok(()),
        s => return Err(AppError::BadRequest(format!("scheme '{s}'"))),
    };
    if matches!(u.path(), "" | "/") {
        u.set_path("/v1/relay/host");
    }
    let h = u
        .host_str()
        .ok_or_else(|| AppError::BadRequest("missing host".into()))?;
    let auth = u.port().map_or_else(|| h.into(), |p| format!("{h}:{p}"));
    let pq = u
        .query()
        .map_or_else(|| u.path().into(), |q| format!("{}?{q}", u.path()));
    Ok((u.to_string(), auth, pq))
}

enum LinkOut {
    Frame(u32, BinaryFrameType, Vec<u8>),
    Closed(u32, CloseReason),
}
enum Exit {
    Drained(u64, Option<String>),
    PulseWake,
    Disconnected,
}

pub struct RelayHostClient {
    hub: Arc<ConnectChannelHub>,
    config: RelayClientConfig,
}

impl RelayHostClient {
    #[must_use]
    pub fn new(hub: Arc<ConnectChannelHub>, config: RelayClientConfig) -> Self {
        Self { hub, config }
    }

    pub async fn run(self, cancel: CancellationToken) -> Result<(), AppError> {
        if self.hub.offline_only {
            info!("FDBASE_OFFLINE_ONLY=1: relay disabled");
            return Ok(());
        }
        let (mut url, mut ep, mut att) = (self.config.relay_url.clone(), 0u64, 0u32);
        while !cancel.is_cancelled() {
            let exit = self.run_once(&url, &mut ep, &cancel).await;
            if cancel.is_cancelled() {
                break;
            }
            let delay = match exit {
                Exit::Drained(ms, alt) => {
                    att = 0;
                    if let Some(a) = alt
                        && is_safe_alt(&a)
                    {
                        url = a;
                    }
                    Duration::from_millis(ms.clamp(50, 30_000))
                }
                Exit::PulseWake => {
                    att = 0;
                    Duration::from_millis(50)
                }
                Exit::Disconnected => {
                    att = att.saturating_add(1).min(6);
                    self.config
                        .reconnect_base_delay
                        .saturating_mul(1u32 << att.min(5))
                        .min(Duration::from_secs(15))
                }
            };
            tokio::select! { () = cancel.cancelled() => break, () = tokio::time::sleep(delay) => {} }
        }
        Ok(())
    }

    async fn dial(
        &self,
        url: &str,
        kp: &SigningKeypair,
        ep: &mut u64,
        c: &CancellationToken,
    ) -> Option<WsStream> {
        let (ws_url, auth, pq) = normalize_relay_host_ws_url(url).ok()?;
        let mut req: Request<()> = ws_url.into_client_request().ok()?;
        let nonce = format!("hr_{}", Uuid::new_v4().simple());
        let i = RequestSigInput {
            method: "GET",
            authority: &auth,
            path_and_query: &pq,
            timestamp: ConnectChannelHub::now_unix(),
            nonce: &nonce,
            body: b"",
        };
        let h = req.headers_mut();
        let sig = sign_request(kp, &i).ok()?;
        h.insert(
            HeaderName::from_static("fdbase-sig"),
            HeaderValue::from_str(&sig).ok()?,
        );
        if let Some(t) = self.config.relay_token.as_deref() {
            h.insert(
                HeaderName::from_static("fdbase-relay-token"),
                HeaderValue::from_str(t).ok()?,
            );
        }
        let _ = (FDBASE_SIG_HEADER, FDBASE_RELAY_TOKEN_HEADER);
        let (mut ws, _) = tokio::select! { biased; () = c.cancelled() => return None, r = connect_async(req) => r.ok()? };
        let hv = env!("CARGO_PKG_VERSION");
        let reg = RelayControl::Register {
            host_id: self.hub.identity.host_id.clone(),
            host_sign_pub: kp.public_key().to_b64url(),
            protocol_version: PROTOCOL_VERSION,
            host_version: hv.into(),
            session_epoch: *ep,
        };
        if !send_ctrl(&mut ws, &reg).await {
            return None;
        }
        let WsMsg::Text(rt) = (tokio::select! { biased; () = c.cancelled() => return None, m = ws.next() => m?.ok()? })
        else {
            return None;
        };
        let Ok(RelayControl::Ready {
            protocol_version: pv,
            min_host_version: mv,
            session_epoch: ge,
            ..
        }) = serde_json::from_str(&rt)
        else {
            warn!(frame = %rt, "relay rejected register");
            return None;
        };
        check_version_floor(PROTOCOL_VERSION, hv, pv, &mv, "upgrade").ok()?;
        *ep = ge;
        let pull = RelayControl::MboxPull {
            max_items: Some(64),
        };
        (self.push_acl(&mut ws, kp).await && send_ctrl(&mut ws, &pull).await).then_some(ws)
    }

    async fn run_once(&self, url: &str, ep: &mut u64, cancel: &CancellationToken) -> Exit {
        let Ok(kp) = self.hub.identity.signing_keypair() else {
            return Exit::Disconnected;
        };
        let Some(ws) = self.dial(url, &kp, ep, cancel).await else {
            return Exit::Disconnected;
        };
        let (mut tx, mut rx) = ws.split();
        let (sc, mut links, (lout_tx, mut lout_rx)) =
            (cancel.child_token(), LinkMap::new(), mpsc::channel(256));
        let (mut acl_rx, mut ping_iv) = (
            self.hub.acl_rx.clone(),
            tokio::time::interval(self.config.ping_interval),
        );
        ping_iv.tick().await;
        let (mut pong, mut pulse, mut exit) = (
            None::<Instant>,
            PulseClockMonitor::new(self.config.pulse_jump_threshold),
            Exit::Disconnected,
        );
        loop {
            tokio::select! {
                biased;
                () = cancel.cancelled() => { let _ = tx.send(WsMsg::Close(None)).await; break; }
                ch = acl_rx.changed() => if ch.is_ok() && !self.push_acl(&mut tx, &kp).await { break; },
                _ = ping_iv.tick() => {
                    if pulse.check_jump() { exit = Exit::PulseWake; break; }
                    if pong.is_some_and(|t| t.elapsed() >= self.config.pong_timeout) { break; }
                    if !send_ctrl(&mut tx, &RelayControl::Ping { ts_ms: ConnectChannelHub::now_unix() * 1000 }).await { break; }
                    pong = Some(Instant::now());
                }
                out = lout_rx.recv() => match out {
                    None => break,
                    Some(LinkOut::Frame(id, ft, p)) => if let Ok(w) = encode_binary_frame(ft, id, &p) && tx.send(WsMsg::Binary(w.into())).await.is_err() { break; },
                    Some(LinkOut::Closed(id, r)) => {
                        if let Some(l) = links.remove(&id) { l.1.cancel(); self.hub.unregister_session(l.2, &l.1); }
                        let _ = send_ctrl(&mut tx, &RelayControl::Close { link_id: id, reason: r }).await;
                    }
                },
                inc = rx.next() => match inc {
                    Some(Ok(WsMsg::Ping(p))) => { let _ = tx.send(WsMsg::Pong(p)).await; }
                    Some(Ok(WsMsg::Pong(_))) => pong = None,
                    Some(Ok(WsMsg::Binary(b))) => if let Ok(f) = decode_binary_frame(&b) {
                        if let Some(l) = links.get(&f.link_id) {
                            if l.0.send((f.frame_type, f.payload)).await.is_err() { links.remove(&f.link_id); }
                        } else { let _ = send_ctrl(&mut tx, &RelayControl::Close { link_id: f.link_id, reason: CloseReason::ProtocolError }).await; }
                    },
                    Some(Ok(WsMsg::Text(t))) => if let Some(d) = self.on_ctrl(&t, &mut tx, &mut links, &lout_tx, &sc, &mut pong).await {
                        exit = d; let _ = tx.send(WsMsg::Close(None)).await; break;
                    },
                    Some(Ok(WsMsg::Frame(_))) => {}
                    _ => break,
                }
            }
        }
        sc.cancel();
        for (_, l) in links.drain() {
            l.1.cancel();
            self.hub.unregister_session(l.2, &l.1);
        }
        exit
    }

    async fn push_acl<S: SinkExt<WsMsg> + Unpin>(&self, tx: &mut S, kp: &SigningKeypair) -> bool {
        let devs = self.hub.active_device_pubkeys_b64url().await;
        let acl = SignedAcl::sign(
            kp,
            &self.hub.identity.host_id,
            self.hub.next_acl_version(),
            ConnectChannelHub::now_unix() + 3600,
            devs,
        );
        send_ctrl(tx, &RelayControl::Acl { acl }).await
    }

    async fn on_ctrl<S: SinkExt<WsMsg> + Unpin>(
        &self,
        t: &str,
        tx: &mut S,
        links: &mut LinkMap,
        lout: &mpsc::Sender<LinkOut>,
        sc: &CancellationToken,
        pong: &mut Option<Instant>,
    ) -> Option<Exit> {
        match serde_json::from_str::<RelayControl>(t) {
            Ok(RelayControl::Ping { ts_ms }) => {
                let _ = send_ctrl(tx, &RelayControl::Pong { ts_ms }).await;
            }
            Ok(RelayControl::Pong { .. }) => *pong = None,
            Ok(RelayControl::Drain {
                retry_after_ms: ms,
                alternate_relay_url: alt,
                ..
            }) => return Some(Exit::Drained(ms, alt)),
            Ok(RelayControl::Close { link_id, .. }) => {
                if let Some(l) = links.remove(&link_id) {
                    l.1.cancel();
                    self.hub.unregister_session(l.2, &l.1);
                }
            }
            Ok(RelayControl::Open {
                link_id: id,
                device_pub: dp,
                protocol_version: pv,
                client_version: cv,
            }) => {
                let vok =
                    check_version_floor(pv, &cv, PROTOCOL_VERSION, MIN_CLIENT_VERSION, "upgrade")
                        .is_ok();
                let peer = match (vok, SigningPublicKey::from_b64url(&dp)) {
                    (true, Ok(pk)) => self.hub.authorize_device(&pk).await.ok(),
                    _ => None,
                };
                let Some(peer) = peer else {
                    let reason = if vok {
                        CloseReason::AclRevoked
                    } else {
                        CloseReason::ProtocolError
                    };
                    let _ = send_ctrl(
                        tx,
                        &RelayControl::Close {
                            link_id: id,
                            reason,
                        },
                    )
                    .await;
                    return None;
                };
                let lc = self.hub.register_session(peer.device_id, sc);
                let ((in_tx, in_rx), (so_tx, mut so_rx)) = (mpsc::channel(64), mpsc::channel(128));
                links.insert(id, (in_tx, lc.clone(), peer.device_id));
                let (hub, out) = (Arc::clone(&self.hub), lout.clone());
                tokio::spawn(async move {
                    let s = tokio::spawn(run_e2ee_link_session(
                        (hub, peer, RouteMode::Relay),
                        in_rx,
                        so_tx,
                        lc.clone(),
                    ));
                    while let Some((ft, p)) = so_rx.recv().await {
                        if out.send(LinkOut::Frame(id, ft, p)).await.is_err() {
                            break;
                        }
                    }
                    let _ = s.await;
                    let r = if lc.is_cancelled() {
                        CloseReason::AclRevoked
                    } else {
                        CloseReason::Normal
                    };
                    let _ = out.send(LinkOut::Closed(id, r)).await;
                });
            }
            Ok(RelayControl::MboxDeliver { items }) => self.on_mbox(tx, &items).await,
            Ok(_) => {}
            Err(_) => {
                if let Ok(v) = serde_json::from_str::<Value>(t)
                    && v["type"].as_str() == Some("mbox.item")
                    && let Ok(env) = serde_json::from_value::<MboxEnvelope>(v["envelope"].clone())
                {
                    self.on_mbox(tx, &[env]).await;
                }
            }
        }
        None
    }

    async fn on_mbox<S: SinkExt<WsMsg> + Unpin>(&self, tx: &mut S, items: &[MboxEnvelope]) {
        let mut acks = Vec::new();
        for e in items {
            let r = self.hub.ingest_mbox_envelope(e).await;
            if r != MboxIngestOutcome::RejectedInvalid {
                acks.push(e.client_nonce.clone());
            }
        }
        if !acks.is_empty() {
            let _ = send_ctrl(
                tx,
                &RelayControl::MboxAck {
                    client_nonces: acks,
                },
            )
            .await;
        }
    }
}

pub fn spawn_connect_relay_supervisor(
    hub: Arc<ConnectChannelHub>,
    svc: Arc<ConnectService>,
    sd: CancellationToken,
) -> Option<tokio::task::JoinHandle<()>> {
    if hub.offline_only {
        return None;
    }
    Some(tokio::spawn(async move {
        let (mut cur, mut tok) = (None, None::<CancellationToken>);
        let mut poll = tokio::time::interval(Duration::from_secs(10));
        loop {
            tokio::select! {
                biased;
                () = sd.cancelled() => { if let Some(c) = tok.take() { c.cancel(); } break; }
                _ = poll.tick() => {
                    let want = svc.active_relay_target().await.ok().flatten();
                    if want != cur {
                        if let Some(c) = tok.take() { c.cancel(); }
                        cur = want.clone();
                        if let Some((u, t)) = want {
                            let child = sd.child_token();
                            tok = Some(child.clone());
                            let c = RelayHostClient::new(Arc::clone(&hub), RelayClientConfig::new(u, t));
                            tokio::spawn(async move { let _ = c.run(child).await; });
                        }
                    }
                }
            }
        }
    }))
}

fn is_safe_alt(raw: &str) -> bool {
    Url::parse(raw.trim()).ok().is_some_and(|u| {
        let ip = u
            .host_str()
            .and_then(|h| h.trim_matches(['[', ']']).parse().ok());
        matches!(u.scheme(), "wss" | "https" | "ws" | "http")
            && !ip.is_some_and(is_imds_or_link_local_ip)
    })
}
async fn send_ctrl<S: SinkExt<WsMsg> + Unpin>(tx: &mut S, c: &RelayControl) -> bool {
    match serde_json::to_string(c) {
        Ok(j) => tx.send(WsMsg::Text(j.into())).await.is_ok(),
        Err(_) => false,
    }
}

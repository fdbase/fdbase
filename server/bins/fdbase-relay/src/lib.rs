//! Standalone Apache-2.0 blind WebSocket relay (`fdbase-relay`, zero PG17 / zero wasmtime).
use std::collections::{HashMap, HashSet};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::result::Result;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode, Uri, header::HOST};
use axum::{Json, Router, response::IntoResponse, routing::get};
use fdbase_connect_proto::*;
use futures_util::stream::{SplitSink, SplitStream};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use subtle::ConstantTimeEq;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use tracing::{debug, warn};

const SHARDS: usize = 16;
type St = State<Arc<RelayState>>;
type WsTx = SplitSink<WebSocket, Message>;
type WsPair = (WsTx, SplitStream<WebSocket>);
type HttpErr = (StatusCode, &'static str);
type LinkTx = mpsc::Sender<(Message, usize)>;
type LinkRx = (mpsc::Receiver<(Message, usize)>, Arc<AtomicUsize>);
type DevOpen = Result<(Option<u32>, u64, Option<LinkQ>), &'static str>;
pub fn build_router(state: Arc<RelayState>) -> Router {
    Router::new()
        .route("/v1/health", get(health))
        .route("/v1/relay/host", get(host_ws))
        .route("/v1/relay/device/{host_id}", get(device_ws))
        .with_state(state)
}

#[derive(Debug, Clone)]
pub struct RelayConfig {
    pub relay_id: String,
    pub relay_token: Option<String>,
    pub ping_interval: Duration,
    pub pong_timeout: Duration,
    pub max_links_per_host: usize,
    pub link_queue_max_frames: usize,
    pub link_queue_max_bytes: usize,
    pub mbox_max_bytes_per_device: usize,
    pub mbox_max_bytes_per_host: usize,
}
impl Default for RelayConfig {
    fn default() -> Self {
        let m = 1024 * 1024;
        Self {
            relay_id: "fdbase-relay-local".into(),
            relay_token: None,
            ping_interval: Duration::from_secs(25),
            pong_timeout: Duration::from_secs(10),
            max_links_per_host: 16,
            link_queue_max_frames: 64,
            link_queue_max_bytes: m,
            mbox_max_bytes_per_device: m,
            mbox_max_bytes_per_host: 8 * m,
        }
    }
}

#[derive(Clone)]
struct LinkQ(LinkTx, Arc<AtomicUsize>, usize, CancellationToken);
impl LinkQ {
    fn enqueue(&self, msg: Message, n: usize) -> bool {
        let ok = self.1.fetch_add(n, Ordering::AcqRel).saturating_add(n) <= self.2
            && self.0.try_send((msg, n)).is_ok();
        if !ok {
            self.1.fetch_sub(n, Ordering::AcqRel);
            self.3.cancel();
        }
        ok
    }
    fn send_json(&self, v: Value) {
        let s = v.to_string();
        let _ = self.enqueue(Message::Text(s.clone().into()), s.len());
    }
    fn drop_with(&self, id: u32, r: &str) {
        self.send_json(json!({"type":"close","link_id":id,"reason":r}));
        self.3.cancel();
    }
}

#[derive(Default)]
struct HostSlot {
    pub_key: Option<SigningPublicKey>,
    acl_ver: u64,
    acl_exp: i64,
    allowed: HashSet<String>,
    epoch: u64,
    online_tx: Option<LinkQ>,
    links: HashMap<u32, (String, LinkQ)>,
    next_lid: u32,
    mbox: Vec<(MboxEnvelope, i64, usize)>,
    seen: HashMap<String, i64>,
}
impl HostSlot {
    fn allowed(&self, dev: &str, now: i64) -> bool {
        self.acl_ver > 0 && self.acl_exp > now && self.allowed.contains(dev)
    }
    fn prune(&mut self, now: i64) {
        self.mbox.retain(|(_, e, _)| *e > now);
        self.seen.retain(|_, e| *e > now);
    }
    fn reg_host(&mut self, pk: SigningPublicKey, se: u64, q: LinkQ) -> Option<(u64, bool)> {
        if self.pub_key.is_some_and(|k| k != pk) {
            return None;
        }
        self.pub_key = Some(pk);
        let rep = self
            .online_tx
            .take()
            .inspect(|p| p.drop_with(0, "host_replaced"))
            .is_some();
        (self.epoch, self.online_tx) = (self.epoch.max(se).saturating_add(1), Some(q));
        Some((self.epoch, rep))
    }
    fn open_dev(&mut self, dev: &str, max: usize, q: LinkQ) -> DevOpen {
        if !self.allowed(dev, RelayState::now_unix()) {
            return Err("unauthorized");
        }
        let Some(htx) = self.online_tx.clone() else {
            return Ok((None, self.epoch, None));
        };
        if self.links.len() >= max {
            return Err("max links");
        }
        let lid = (self.next_lid.max(1)..)
            .find(|k| !self.links.contains_key(k))
            .unwrap_or(1);
        self.next_lid = lid.wrapping_add(1).max(1);
        self.links.insert(lid, (dev.into(), q));
        Ok((Some(lid), self.epoch, Some(htx)))
    }
}

#[derive(Default)]
pub struct RelayState {
    pub config: RelayConfig,
    nonces: [RwLock<HashMap<String, i64>>; SHARDS],
    hosts: RwLock<HashMap<String, HostSlot>>,
    draining: AtomicBool,
    pub shutdown: CancellationToken,
}
impl RelayState {
    pub fn new(config: RelayConfig) -> Self {
        Self {
            config,
            ..Default::default()
        }
    }
    pub fn now_unix() -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| d.as_secs() as i64)
    }
    pub fn is_draining(&self) -> bool {
        self.draining.load(Ordering::Acquire)
    }
    fn hr(&self) -> RwLockReadGuard<'_, HashMap<String, HostSlot>> {
        self.hosts.read().unwrap_or_else(|e| e.into_inner())
    }
    fn hw(&self) -> RwLockWriteGuard<'_, HashMap<String, HostSlot>> {
        self.hosts.write().unwrap_or_else(|e| e.into_inner())
    }
    fn make_q(&self, mul: usize) -> (CancellationToken, LinkQ, LinkRx) {
        let c = self.shutdown.child_token();
        let (tx, rx) = mpsc::channel((self.config.link_queue_max_frames * mul).max(1));
        let b = Arc::new(AtomicUsize::new(0));
        let max = self.config.link_queue_max_bytes * mul;
        (c.clone(), LinkQ(tx, Arc::clone(&b), max, c), (rx, b))
    }
    pub fn trigger_drain(&self, r: &str, ms: u64, alt: Option<String>) {
        self.draining.store(true, Ordering::Release);
        let d = json!({"type":"drain","reason":r,"retry_after_ms":ms,"alternate_relay_url":alt});
        self.hr()
            .values()
            .filter_map(|s| s.online_tx.as_ref())
            .for_each(|q| q.send_json(d.clone()));
    }
    fn close_link(&self, hid: &str, id: u32, r: CloseReason) {
        if let Some(s) = self.hw().get_mut(hid)
            && let Some((_, q)) = s.links.remove(&id)
        {
            q.3.cancel();
            if let Some(h) = &s.online_tx {
                h.send_json(json!({"type":"close","link_id":id,"reason":r}));
            }
        }
    }
}

fn hdr<'a>(h: &'a HeaderMap, k: &str) -> Option<&'a str> {
    h.get(k).and_then(|v| v.to_str().ok())
}
fn err_j(c: &str, m: &str) -> Value {
    json!({"type":"error","code":c,"message":m,"min_version":null})
}
async fn send_j(tx: &mut WsTx, v: Value) -> bool {
    tx.send(Message::Text(v.to_string().into())).await.is_ok()
}
async fn fail(tx: &mut WsTx, c: &str, m: &str) {
    let _ = send_j(tx, err_j(c, m)).await;
}
fn auth_sig(st: &RelayState, h: &HeaderMap, u: &Uri) -> Result<SigningPublicKey, HttpErr> {
    let ua = |m| (StatusCode::UNAUTHORIZED, m);
    let sig = hdr(h, FDBASE_SIG_HEADER).ok_or(ua("missing sig"))?;
    let auth = hdr(h, HOST.as_str()).ok_or((StatusCode::BAD_REQUEST, "missing Host"))?;
    let pq = u.path_and_query().map_or(u.path(), |x| x.as_str());
    let now = RelayState::now_unix();
    let v = verify_request(sig, "GET", auth, pq, b"", now).map_err(|_| ua("bad sig"))?;
    let key = format!("{}:{}", v.public_key.to_b64url(), v.nonce);
    let mut hasher = DefaultHasher::new();
    key.hash(&mut hasher);
    let mut s = st.nonces[(hasher.finish() as usize) % SHARDS]
        .write()
        .unwrap_or_else(|e| e.into_inner());
    s.retain(|_, exp| *exp > now);
    if s.insert(key, now + 120).is_some() {
        return Err(ua("replay"));
    }
    Ok(v.public_key)
}

fn apply_acl(st: &RelayState, hid: &str, acl: SignedAcl) -> Result<(), String> {
    if acl.host_id != hid {
        return Err("host_id mismatch".into());
    }
    let mut hosts = st.hw();
    let s = hosts.get_mut(hid).ok_or("unknown host")?;
    acl.verify(
        &s.pub_key.ok_or("no key")?,
        RelayState::now_unix(),
        s.acl_ver,
    )
    .map_err(|e| e.to_string())?;
    s.acl_ver = acl.ver;
    s.acl_exp = acl.expires_at;
    s.allowed = acl.allowed_devices.into_iter().collect();
    s.links.retain(|&id, (d, q)| {
        let keep = s.allowed.contains(d);
        if !keep {
            q.drop_with(id, "acl_revoked");
        }
        keep
    });
    Ok(())
}

fn put_mbox(st: &RelayState, hid: &str, dev: &str, e: MboxEnvelope) -> Result<bool, &'static str> {
    let sz = e.ciphertext.len() + e.ephemeral_x25519_pub.len();
    let exp = e.created_at.saturating_add(i64::from(e.ttl_sec));
    let now = RelayState::now_unix();
    let ok_ttl = (1..=MBOX_MAX_TTL_SECS).contains(&e.ttl_sec);
    if e.host_id != hid || e.client_nonce.is_empty() || !ok_ttl || sz > MAX_FRAME_PAYLOAD_BYTES * 2
    {
        return Err("invalid envelope");
    }
    let mut hosts = st.hw();
    let s = hosts.get_mut(hid).ok_or("unknown host")?;
    if !s.allowed(dev, now) {
        return Err("unauthorized");
    }
    s.prune(now);
    let dedup = format!("{}:{}", e.device_id, e.client_nonce);
    if s.seen.contains_key(&dedup) {
        return Ok(true);
    }
    let (hb, db) = s.mbox.iter().fold((0, 0), |(h, d), (m, _, b)| {
        (h + b, d + usize::from(m.device_id == e.device_id) * b)
    });
    let c = &st.config;
    if db + sz > c.mbox_max_bytes_per_device || hb + sz > c.mbox_max_bytes_per_host {
        return Err("quota");
    }
    if exp <= now {
        return Err("expired");
    }
    s.seen.insert(dedup, now + 48 * 3600);
    s.mbox.push((e, exp, sz));
    Ok(false)
}

enum Role {
    Host(String),
    Dev(String, String, Option<u32>),
}

fn on_ctrl(
    st: &RelayState,
    r: &Role,
    t: &str,
    p: &mut Option<Instant>,
) -> Result<Option<Value>, ()> {
    let Ok(ctrl) = serde_json::from_str::<RelayControl>(t) else {
        return Ok(None);
    };
    match (ctrl, r) {
        (RelayControl::Ping { ts_ms }, _) => Ok(Some(json!({"type":"pong","ts_ms":ts_ms}))),
        (RelayControl::Pong { .. }, _) => {
            *p = None;
            Ok(None)
        }
        (RelayControl::Acl { acl }, Role::Host(hid)) => Ok(apply_acl(st, hid, acl)
            .err()
            .map(|e| err_j("acl_rejected", &e))),
        (RelayControl::Close { link_id, reason }, Role::Host(hid)) => {
            st.close_link(hid, link_id, reason);
            Ok(None)
        }
        (RelayControl::MboxPull { max_items }, Role::Host(hid)) => {
            let (now, lim) = (
                RelayState::now_unix(),
                max_items.unwrap_or(64).min(256) as usize,
            );
            let mut hosts = st.hw();
            let items: Vec<_> = hosts.get_mut(hid).map_or_else(Vec::new, |s| {
                s.prune(now);
                s.mbox.iter().take(lim).map(|(e, _, _)| e.clone()).collect()
            });
            Ok(Some(json!({"type":"mbox.deliver","items":items})))
        }
        (RelayControl::MboxAck { client_nonces }, Role::Host(hid)) => {
            if let Some(s) = st.hw().get_mut(hid) {
                let set: HashSet<&str> = client_nonces.iter().map(String::as_str).collect();
                s.mbox
                    .retain(|(e, _, _)| !set.contains(e.client_nonce.as_str()));
            }
            Ok(None)
        }
        (RelayControl::MboxPut { envelope }, Role::Dev(hid, dev, _)) => {
            let cn = envelope.client_nonce.clone();
            let v = match put_mbox(st, hid, dev, envelope) {
                Ok(d) => {
                    json!({"type":"mbox.put_ack","client_nonce":cn,"accepted":true,"duplicate":d})
                }
                Err(e) => err_j("mbox_rejected", e),
            };
            Ok(Some(v))
        }
        (RelayControl::Close { .. }, Role::Dev(..)) => Err(()),
        _ => Ok(None),
    }
}

fn route_bin(st: &RelayState, role: &Role, b: axum::body::Bytes) -> Result<(), &'static str> {
    match (role, decode_binary_frame(&b)) {
        (Role::Host(hid), Ok(f)) => {
            if let Some(s) = st.hw().get_mut(hid)
                && s.links
                    .get(&f.link_id)
                    .is_some_and(|(_, q)| !q.enqueue(Message::Binary(b.clone()), b.len()))
            {
                s.links.remove(&f.link_id);
                let cl = json!({"type":"close","link_id":f.link_id,"reason":"slow_consumer"});
                if let Some(h) = &s.online_tx {
                    h.send_json(cl);
                }
            }
            Ok(())
        }
        (Role::Host(_), Err(e)) => {
            debug!(error = %e, "bad host binary");
            Ok(())
        }
        (Role::Dev(hid, _, Some(exp)), Ok(f)) if f.link_id == *exp => {
            let h = st.hr().get(hid).and_then(|s| s.online_tx.clone());
            h.is_some_and(|q| q.enqueue(Message::Binary(b.clone()), b.len()))
                .then_some(())
                .ok_or("")
        }
        (Role::Dev(_, _, Some(_)), r) => Err(if r.is_ok() { "link_id_mismatch" } else { "" }),
        (Role::Dev(_, _, None), _) => Ok(()),
    }
}

async fn health(State(st): St) -> Json<Value> {
    let (h, d) = (st.hr(), st.is_draining());
    Json(json!({
        "status": if d { "draining" } else { "ok" }, "relay_id": st.config.relay_id,
        "protocol_version": PROTOCOL_VERSION, "min_client_version": MIN_CLIENT_VERSION, "min_host_version": MIN_HOST_VERSION,
        "draining": d, "active_hosts": h.values().filter(|x| x.online_tx.is_some()).count(),
        "active_links": h.values().map(|x| x.links.len()).sum::<usize>(),
    }))
}

async fn host_ws(
    ws: WebSocketUpgrade,
    st: St,
    h: HeaderMap,
    u: Uri,
) -> Result<impl IntoResponse, HttpErr> {
    if let Some(exp) = st.config.relay_token.as_deref() {
        let got = hdr(&h, FDBASE_RELAY_TOKEN_HEADER).unwrap_or("");
        if !bool::from(got.as_bytes().ct_eq(exp.as_bytes())) {
            return Err((StatusCode::UNAUTHORIZED, "bad token"));
        }
    }
    let pk = auth_sig(&st, &h, &u)?;
    Ok(ws.on_upgrade(move |sock| host_session(sock, st.0, pk)))
}

async fn device_ws(
    ws: WebSocketUpgrade,
    p: Path<String>,
    st: St,
    h: HeaderMap,
    u: Uri,
) -> Result<impl IntoResponse, HttpErr> {
    let dev = auth_sig(&st, &h, &u)?.to_b64url();
    let ok = st
        .hr()
        .get(&p.0)
        .is_some_and(|s| s.allowed(&dev, RelayState::now_unix()));
    if !ok {
        return Err((StatusCode::FORBIDDEN, "unauthorized"));
    }
    let cv = hdr(&h, "X-FDBase-Client-Version")
        .unwrap_or(MIN_CLIENT_VERSION)
        .to_owned();
    Ok(ws.on_upgrade(move |sock| device_session(sock, st.0, (p.0, dev, cv))))
}

async fn ws_loop(
    (mut tx, mut rx): WsPair,
    mut out_rx: LinkRx,
    cancel: CancellationToken,
    st: &RelayState,
    role: Role,
) {
    let mut ping = tokio::time::interval(st.config.ping_interval);
    let mut pong = None::<Instant>;
    ping.tick().await;
    loop {
        tokio::select! {
            () = cancel.cancelled() => {
                if matches!(role, Role::Dev(..)) {
                    while let Ok((Message::Text(s), sz)) = out_rx.0.try_recv() {
                        out_rx.1.fetch_sub(sz, Ordering::AcqRel);
                        let _ = tx.send(Message::Text(s)).await;
                    }
                    let _ = tx.send(Message::Close(None)).await;
                }
                break;
            }
            _ = ping.tick() => {
                if pong.is_some_and(|i| i.elapsed() >= st.config.pong_timeout) { warn!("pong timeout"); break; }
                if !send_j(&mut tx, json!({"type":"ping","ts_ms":RelayState::now_unix() * 1000})).await { break; }
                pong = Some(Instant::now());
            }
            m = out_rx.0.recv() => {
                let Some((m, sz)) = m else { break };
                out_rx.1.fetch_sub(sz, Ordering::AcqRel);
                if tx.send(m).await.is_err() { break; }
            }
            inc = rx.next() => {
                let Some(Ok(msg)) = inc else { break };
                match msg {
                    Message::Pong(_) => pong = None,
                    Message::Ping(p) => { let _ = tx.send(Message::Pong(p)).await; }
                    Message::Close(_) => break,
                    Message::Text(t) => {
                        let Ok(rep) = on_ctrl(st, &role, &t, &mut pong) else { break };
                        if let Some(v) = rep && !send_j(&mut tx, v).await { break; }
                    }
                    Message::Binary(b) => if let Err(c) = route_bin(st, &role, b) {
                        if !c.is_empty() { fail(&mut tx, c, c).await; }
                        break;
                    },
                }
            }
        }
    }
}

async fn host_session(sock: WebSocket, st: Arc<RelayState>, pk: SigningPublicKey) {
    let (mut tx, mut rx) = sock.split();
    let Some(Ok(Message::Text(t))) =
        (tokio::select! { m = rx.next() => m, () = st.shutdown.cancelled() => return })
    else {
        return;
    };
    let Ok(RelayControl::Register {
        host_id: hid,
        host_sign_pub: spk,
        protocol_version: pv,
        host_version: hv,
        session_epoch: se,
    }) = serde_json::from_str(&t)
    else {
        return fail(&mut tx, "expected_register", "first frame must be register").await;
    };
    if spk != pk.to_b64url() {
        return fail(&mut tx, "pubkey_mismatch", "mismatch").await;
    }
    if let Err(e) = check_version_floor(pv, &hv, PROTOCOL_VERSION, MIN_HOST_VERSION, "upgrade") {
        return fail(&mut tx, "register_rejected", &e.to_string()).await;
    }
    let (cancel, q, out_rx) = st.make_q(4);
    let Some((ep, rep)) = st.hw().entry(hid.clone()).or_default().reg_host(pk, se, q) else {
        return fail(&mut tx, "register_rejected", "key mismatch").await;
    };
    let ready = json!({"type":"ready","relay_id":st.config.relay_id,"protocol_version":PROTOCOL_VERSION,"min_client_version":MIN_CLIENT_VERSION,"min_host_version":MIN_HOST_VERSION,"session_epoch":ep,"replaced_previous":rep});
    if send_j(&mut tx, ready).await {
        ws_loop((tx, rx), out_rx, cancel, &st, Role::Host(hid.clone())).await;
    }
    if let Some(s) = st.hw().get_mut(&hid)
        && s.epoch == ep
    {
        s.online_tx = None;
        s.links
            .drain()
            .for_each(|(_, (_, q))| q.drop_with(0, "host_offline"));
    }
}

async fn device_session(
    sock: WebSocket,
    st: Arc<RelayState>,
    (hid, dev, cv): (String, String, String),
) {
    let (mut tx, rx) = sock.split();
    let pv = PROTOCOL_VERSION;
    if let Err(e) = check_version_floor(pv, &cv, pv, MIN_CLIENT_VERSION, "upgrade") {
        return fail(&mut tx, "device_rejected", &e.to_string()).await;
    }
    let (cancel, q, out_rx) = st.make_q(1);
    let max = st.config.max_links_per_host;
    let res = st
        .hw()
        .get_mut(&hid)
        .ok_or("unknown host")
        .and_then(|s| s.open_dev(&dev, max, q.clone()));
    let (lid, ep, htx) = match res {
        Ok(v) => v,
        Err(e) => return fail(&mut tx, "device_rejected", e).await,
    };
    let (_keep, online) = (q, lid.is_some());
    let mut ok = send_j(&mut tx, json!({"type":"presence","host_id":hid,"online":online,"session_epoch":ep,"active_links":u32::from(online)})).await;
    if let (Some(link_id), Some(htx)) = (lid, htx) {
        let open = json!({"type":"open","link_id":link_id,"device_pub":dev,"protocol_version":pv,"client_version":cv});
        htx.send_json(open.clone());
        ok = ok && send_j(&mut tx, open).await;
    }
    if ok {
        ws_loop(
            (tx, rx),
            out_rx,
            cancel,
            &st,
            Role::Dev(hid.clone(), dev, lid),
        )
        .await;
    }
    if let Some(id) = lid {
        st.close_link(&hid, id, CloseReason::Normal);
    }
}

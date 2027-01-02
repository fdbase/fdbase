//! ADR-0009 Live E2EE Channel Server (`Noise_IK_25519_AESGCM_SHA256`), active session registry,
//! `PrioritySendScheduler` inner RPC/event multiplexer, `FullRevoke` cut-off & local socket helper.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::result::Result;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use axum::extract::ws::{Message, WebSocket};
use chrono::{DateTime, Utc};
use fdbase_connect_proto::*;
use fdbase_core::connect::{ConnectService, HostIdentity, parse_device_signing_pubkey};
use fdbase_core::events::{EventBus, ReplayDecision};
use fdbase_proto::dto::connect::DeviceScope;
use fdbase_proto::dto::events::SequencedEvent;
use fdbase_proto::sync::LockExt;
use fdbase_proto::{AppError, ApprovalId};
use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::net::TcpListener;
use tokio::sync::{broadcast, mpsc, watch};
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::remote_approval::RemoteApprovalGuard;

type EvSub = Option<(u64, String, broadcast::Receiver<SequencedEvent>)>;
type FrameMsg = (BinaryFrameType, Vec<u8>);

#[derive(Debug, Clone)]
pub struct DeviceAuthRecord {
    pub device_id: Uuid,
    pub device_sign_pub: SigningPublicKey,
    pub scopes: Vec<DeviceScope>,
    pub lease_until: Option<DateTime<Utc>>,
    pub revoked_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MboxDeliveredItem {
    pub device_id: String,
    pub client_nonce: String,
    pub payload: Vec<u8>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MboxIngestOutcome {
    Accepted,
    Duplicate,
    RejectedRevoked,
    RejectedInvalid,
}

pub async fn bind_local_e2ee_loopback() -> Result<(SocketAddr, TcpListener), AppError> {
    let l = TcpListener::bind("127.0.0.1:0").await.map_err(ie)?;
    Ok((l.local_addr().map_err(ie)?, l))
}

#[derive(Debug, Default)]
struct HubMaps {
    devices: HashMap<SigningPublicKey, DeviceAuthRecord>,
    sig_nonces: HashMap<String, i64>,
    sessions: HashMap<Uuid, Vec<CancellationToken>>,
    mbox_seen: HashMap<String, i64>,
    mbox_inbox: Vec<MboxDeliveredItem>,
}

#[derive(Debug)]
pub struct ConnectChannelHub {
    pub identity: HostIdentity,
    pub events: EventBus,
    pub approvals: Arc<RemoteApprovalGuard>,
    pub offline_only: bool,
    svc: Option<Arc<ConnectService>>,
    maps: Mutex<HubMaps>,
    acl_ver: AtomicU64,
    acl_tx: watch::Sender<u64>,
    pub acl_rx: watch::Receiver<u64>,
}

impl ConnectChannelHub {
    #[must_use]
    pub fn new(
        id: HostIdentity,
        ev: EventBus,
        off: bool,
        svc: Option<Arc<ConnectService>>,
    ) -> Self {
        let (acl_tx, acl_rx) = watch::channel(1u64);
        Self {
            identity: id,
            approvals: Arc::new(RemoteApprovalGuard::new(ev.clone())),
            events: ev,
            offline_only: off,
            svc,
            maps: Mutex::default(),
            acl_ver: AtomicU64::new(0),
            acl_tx,
            acl_rx,
        }
    }
    pub fn now_unix() -> i64 {
        let d = SystemTime::now().duration_since(UNIX_EPOCH);
        d.map_or(0, |x| x.as_secs() as i64)
    }
    pub fn next_acl_version(&self) -> u64 {
        let d = SystemTime::now().duration_since(UNIX_EPOCH);
        self.acl_ver
            .fetch_max(d.map_or(1, |x| x.as_millis() as u64), Ordering::AcqRel);
        self.acl_ver.fetch_add(1, Ordering::AcqRel) + 1
    }
    pub fn register_device(&self, rec: DeviceAuthRecord) {
        self.maps.locked().devices.insert(rec.device_sign_pub, rec);
        self.acl_tx.send_modify(|v| *v = v.saturating_add(1));
    }

    /// Immediate local `FullRevoke` termination (`<= 3s` independent of relay cooperation).
    pub fn revoke_device(&self, device_id: Uuid) -> usize {
        let toks = {
            let mut m = self.maps.locked();
            for r in m.devices.values_mut().filter(|r| r.device_id == device_id) {
                r.revoked_at = Some(Utc::now());
            }
            m.sessions.remove(&device_id).unwrap_or_default()
        };
        let n = toks.len();
        toks.into_iter().for_each(|t| t.cancel());
        self.acl_tx.send_modify(|v| *v = v.saturating_add(1));
        n
    }

    pub async fn active_device_pubkeys_b64url(&self) -> Vec<String> {
        let mut out = match &self.svc {
            Some(s) => s
                .list_active_device_pubkeys_b64url()
                .await
                .unwrap_or_default(),
            None => Vec::new(),
        };
        let now = Utc::now();
        for r in self.maps.locked().devices.values() {
            let k = r.device_sign_pub.to_b64url();
            if r.revoked_at.is_none() && r.lease_until.is_none_or(|t| t > now) && !out.contains(&k)
            {
                out.push(k);
            }
        }
        out
    }

    pub async fn verify_and_authorize_sig(
        &self,
        sig: &str,
        m: &str,
        a: &str,
        pq: &str,
    ) -> Result<DeviceAuthRecord, AppError> {
        let now = Self::now_unix();
        let v = verify_request(sig, m, a, pq, b"", now)
            .map_err(|e| AppError::Unauthorized(e.to_string()))?;
        let key = format!("{}:{}", v.public_key.to_b64url(), v.nonce);
        let replay = {
            let mut mp = self.maps.locked();
            mp.sig_nonces.retain(|_, exp| *exp > now);
            mp.sig_nonces.insert(key, now + 120).is_some()
        };
        if replay {
            return Err(AppError::Unauthorized("replay".into()));
        }
        self.authorize_device(&v.public_key).await
    }

    pub async fn authorize_device(
        &self,
        pk: &SigningPublicKey,
    ) -> Result<DeviceAuthRecord, AppError> {
        if let Some(r) = self.maps.locked().devices.get(pk).cloned() {
            if r.revoked_at.is_some() {
                return Err(fb("revoked"));
            }
            if r.lease_until.is_some_and(|e| e <= Utc::now()) {
                return Err(fb("lease expired"));
            }
            return Ok(r);
        }
        let d = self
            .svc
            .as_ref()
            .ok_or_else(|| fb("unauthorized"))?
            .verify_device_authorized(pk)
            .await?;
        let (device_id, scopes, lease_until, revoked_at) =
            (d.device_id, d.scopes, d.lease_until, d.revoked_at);
        Ok(DeviceAuthRecord {
            device_id,
            device_sign_pub: *pk,
            scopes,
            lease_until,
            revoked_at,
        })
    }

    pub fn register_session(&self, dev_id: Uuid, parent: &CancellationToken) -> CancellationToken {
        let tok = parent.child_token();
        if let Some(s) = &self.svc {
            let (st, lk) = (s.subscribe_device_session(dev_id), tok.clone());
            tokio::spawn(async move {
                tokio::select! { () = st.cancelled() => lk.cancel(), () = lk.cancelled() => {} }
            });
        }
        self.maps
            .locked()
            .sessions
            .entry(dev_id)
            .or_default()
            .push(tok.clone());
        tok
    }

    pub fn unregister_session(&self, dev_id: Uuid, tok: &CancellationToken) {
        if let Some(v) = self.maps.locked().sessions.get_mut(&dev_id) {
            v.retain(|t| !t.is_cancelled() && !std::ptr::eq(t, tok));
        }
    }

    pub async fn ingest_mbox_envelope(&self, env: &MboxEnvelope) -> MboxIngestOutcome {
        use MboxIngestOutcome as O;
        if env.host_id != self.identity.host_id || env.client_nonce.is_empty() {
            return O::RejectedInvalid;
        }
        let pk = parse_device_signing_pubkey(&env.device_id)
            .ok()
            .or_else(|| {
                let id = Uuid::parse_str(env.device_id.trim()).ok()?;
                self.maps
                    .locked()
                    .devices
                    .values()
                    .find(|x| x.device_id == id)
                    .map(|x| x.device_sign_pub)
            });
        let Some(k) = pk else {
            return O::RejectedRevoked;
        };
        let Ok(peer) = self.authorize_device(&k).await else {
            return O::RejectedRevoked;
        };
        let Ok(dh) = self.identity.dh_keypair() else {
            return O::RejectedInvalid;
        };
        let now = Self::now_unix();
        let Ok(payload) = open_mbox(env, &dh, &peer.device_sign_pub, now) else {
            return O::RejectedInvalid;
        };
        let key = format!("{}:{}", peer.device_id, env.client_nonce);
        let mut m = self.maps.locked();
        m.mbox_seen.retain(|_, exp| *exp > now);
        if m.mbox_seen.insert(key, now + 48 * 3600).is_some() {
            return O::Duplicate;
        }
        let (device_id, client_nonce) = (peer.device_id.to_string(), env.client_nonce.clone());
        m.mbox_inbox.push(MboxDeliveredItem {
            device_id,
            client_nonce,
            payload,
        });
        O::Accepted
    }

    #[must_use]
    pub fn mbox_items(&self) -> Vec<MboxDeliveredItem> {
        self.maps.locked().mbox_inbox.clone()
    }
}

#[must_use]
pub fn required_scope_for_method(method: &str) -> DeviceScope {
    let m = method.trim().to_ascii_lowercase();
    if ["connect.pair", "connect.sas", "connect.devices.revoke"]
        .iter()
        .any(|p| m.starts_with(p))
    {
        return DeviceScope::AdminPairing;
    }
    if m.starts_with("approval.") || m.contains("/api/v1/approvals") {
        return DeviceScope::Approve;
    }
    let rd = matches!(
        m.as_str(),
        "ping" | "health" | "system.version" | "connect.status" | "rpc.echo"
    );
    if rd || m.starts_with("events.") || m.starts_with("get ") {
        DeviceScope::Read
    } else {
        DeviceScope::Chat
    }
}

pub async fn run_direct_channel_ws(
    sock: WebSocket,
    hub: Arc<ConnectChannelHub>,
    peer: DeviceAuthRecord,
    rm: RouteMode,
    sd: CancellationToken,
) {
    let ((mut tx, mut rx), (in_tx, in_rx), (out_tx, mut out_rx)) =
        (sock.split(), mpsc::channel(64), mpsc::channel(128));
    let (cancel, dev_id) = (hub.register_session(peer.device_id, &sd), peer.device_id);
    let sess = tokio::spawn(run_e2ee_link_session(
        (Arc::clone(&hub), peer, rm),
        in_rx,
        out_tx,
        cancel.clone(),
    ));
    loop {
        tokio::select! {
            biased;
            () = cancel.cancelled() => { let _ = tx.send(Message::Close(None)).await; break; }
            out = out_rx.recv() => {
                let Some(w) = out.and_then(|(ft, p)| encode_binary_frame(ft, 0, &p).ok()) else { break };
                if tx.send(Message::Binary(w.into())).await.is_err() { break; }
            }
            inc = rx.next() => match inc {
                Some(Ok(Message::Binary(b))) => {
                    let Ok(f) = decode_binary_frame(&b) else { break };
                    if in_tx.send((f.frame_type, f.payload)).await.is_err() { break; }
                }
                Some(Ok(Message::Ping(p))) => { let _ = tx.send(Message::Pong(p)).await; }
                Some(Ok(Message::Text(_) | Message::Pong(_))) => {}
                _ => break,
            }
        }
    }
    cancel.cancel();
    drop(in_tx);
    let _ = sess.await;
    hub.unregister_session(dev_id, &cancel);
}

pub async fn run_e2ee_link_session(
    (hub, peer, rm): (Arc<ConnectChannelHub>, DeviceAuthRecord, RouteMode),
    mut in_rx: mpsc::Receiver<FrameMsg>,
    out_tx: mpsc::Sender<FrameMsg>,
    cancel: CancellationToken,
) {
    let Some(mut tr) = complete_ik(&hub, &peer, rm, &mut in_rx, &out_tx, &cancel).await else {
        return;
    };
    let mut sched = PrioritySendScheduler::<Vec<u8>>::new(128, 4 * 1024 * 1024);
    let mut ev_sub: EvSub = None;
    loop {
        while let Some((_, pt)) = sched.dequeue() {
            let Ok(ct) = tr.encrypt(b"", &pt) else { return };
            if out_tx.send((BinaryFrameType::Data, ct)).await.is_err() {
                return;
            }
        }
        tokio::select! {
            biased;
            () = cancel.cancelled() => return,
            ev = recv_ev(&mut ev_sub) => if let Some((id, sub, s)) = ev {
                let f = json!({"id":id,"sub":sub,"boot_id":hub.events.boot_id(),"rev":s.rev,"ev":s.event});
                enq(&mut sched, SendPriority::High, &f);
            },
            inc = in_rx.recv() => {
                let Some(first) = inc else { return };
                let mut batch = vec![first];
                while let Ok(m) = in_rx.try_recv() { batch.push(m); }
                for (ft, ct) in batch {
                    if ft != BinaryFrameType::Data { continue; }
                    let Ok(pt) = tr.decrypt(b"", &ct) else { return };
                    if hub.authorize_device(&peer.device_sign_pub).await.is_err() { return; }
                    handle_rpc(&hub, &peer, &pt, &mut sched, &mut ev_sub);
                }
            }
        }
    }
}

async fn complete_ik(
    hub: &ConnectChannelHub,
    peer: &DeviceAuthRecord,
    rm: RouteMode,
    in_rx: &mut mpsc::Receiver<FrameMsg>,
    out_tx: &mpsc::Sender<FrameMsg>,
    cancel: &CancellationToken,
) -> Option<TransportState> {
    let dh = hub.identity.dh_keypair().ok()?;
    let mut hs = HandshakeState::new(NoisePattern::Ik, false, rm, dh, None).ok()?;
    let (BinaryFrameType::Handshake, msg1) =
        (tokio::select! { biased; () = cancel.cancelled() => return None, m = in_rx.recv() => m? })
    else {
        return None;
    };
    let pt = hs.read_message(&msg1).ok()?;
    if !pt.is_empty()
        && let Ok(v) = serde_json::from_slice::<Value>(&pt)
    {
        let pv = v["protocol_version"]
            .as_u64()
            .map_or(PROTOCOL_VERSION, |n| n as u16);
        let cv = v["client_version"].as_str().unwrap_or(MIN_CLIENT_VERSION);
        if let Err(err) =
            check_version_floor(pv, cv, PROTOCOL_VERSION, MIN_CLIENT_VERSION, "upgrade")
        {
            let e = json!({"type":"error","code":"upgrade_required","message":err.to_string(),"min_client_version":MIN_CLIENT_VERSION,"min_host_version":MIN_HOST_VERSION});
            let _ = out_tx
                .send((BinaryFrameType::Control, e.to_string().into_bytes()))
                .await;
            return None;
        }
    }
    let hello = json!({"host_id":hub.identity.host_id,"protocol_version":PROTOCOL_VERSION,"min_client_version":MIN_CLIENT_VERSION,"min_host_version":MIN_HOST_VERSION,"boot_id":hub.events.boot_id(),"rev":hub.events.current_rev(),"scopes":peer.scopes});
    let m2 = hs.write_message(hello.to_string().as_bytes()).ok()?;
    out_tx.send((BinaryFrameType::Handshake, m2)).await.ok()?;
    hs.into_transport().ok()
}

async fn recv_ev(sub: &mut EvSub) -> Option<(u64, String, SequencedEvent)> {
    let Some((id, sid, rx)) = sub.as_mut() else {
        return std::future::pending().await;
    };
    match rx.recv().await {
        Ok(ev) => Some((*id, sid.clone(), ev)),
        Err(broadcast::error::RecvError::Lagged(_)) => None,
        Err(broadcast::error::RecvError::Closed) => {
            *sub = None;
            None
        }
    }
}

fn handle_rpc(
    hub: &ConnectChannelHub,
    peer: &DeviceAuthRecord,
    pt: &[u8],
    sched: &mut PrioritySendScheduler<Vec<u8>>,
    ev_sub: &mut EvSub,
) {
    let hi = SendPriority::High;
    let Ok(v) = serde_json::from_slice::<Value>(pt) else {
        return enq(sched, hi, &err_j(0, "bad_request", "bad json"));
    };
    let (id, m, b) = (
        v["id"].as_u64().unwrap_or(0),
        v["m"].as_str().unwrap_or(""),
        &v["b"],
    );
    let need = required_scope_for_method(m);
    if !peer.scopes.contains(&need) {
        return enq(
            sched,
            hi,
            &err_j(id, "forbidden_scope", &format!("missing {need:?}")),
        );
    }
    if m == "events.subscribe" {
        let cb = b["boot_id"].as_str().and_then(|s| Uuid::parse_str(s).ok());
        let sid = format!("sub_{id}");
        let (bid, rev, rs, missed, rx) = match hub
            .events
            .subscribe_since_with_boot(b["since"].as_u64(), cb)
        {
            ReplayDecision::Replay {
                boot_id,
                missed,
                rx,
                current_rev,
                ..
            } => (boot_id, current_rev, false, missed, rx),
            ReplayDecision::ResyncRequired {
                boot_id,
                current_rev,
                rx,
                ..
            } => (boot_id, current_rev, true, vec![], rx),
        };
        let ack =
            json!({"id":id,"ok":true,"sub":sid,"b":{"boot_id":bid,"rev":rev,"resync_required":rs}});
        enq(sched, hi, &ack);
        for e in missed {
            let f = json!({"id":id,"sub":sid,"boot_id":bid,"rev":e.rev,"ev":e.event});
            enq(sched, hi, &f);
        }
        *ev_sub = Some((id, sid, rx));
        return;
    }
    let hid = &hub.identity.host_id;
    let low = v["p"]
        .as_str()
        .is_some_and(|x| x.eq_ignore_ascii_case("low"));
    let (prio, val) = match m {
        "ping" => (
            hi,
            ok_j(
                id,
                json!({"pong":true,"host_id":hid,"boot_id":hub.events.boot_id(),"rev":hub.events.current_rev()}),
            ),
        ),
        "health" | "GET /healthz" => (hi, ok_j(id, json!({"status":"ok","host_id":hid}))),
        "system.version" | "GET /api/v1/system/version" => (
            hi,
            ok_j(
                id,
                json!({"version":env!("CARGO_PKG_VERSION"),"protocol_version":PROTOCOL_VERSION,"host_id":hid}),
            ),
        ),
        "rpc.echo" => (
            if low { SendPriority::Low } else { hi },
            ok_j(id, b.clone()),
        ),
        "attachment.chunk" => match b["data"].as_str().map_or(0, str::len) {
            n if n > MAX_FRAME_PAYLOAD_BYTES => (hi, err_j(id, "payload_too_large", ">256KiB")),
            n => (SendPriority::Low, ok_j(id, json!({"received_bytes":n}))),
        },
        "events.unsubscribe" => {
            *ev_sub = None;
            (hi, ok_j(id, json!({"unsubscribed":true})))
        }
        "approval.decide" => {
            let aid = b["approval_id"]
                .as_str()
                .and_then(|s| s.parse::<ApprovalId>().ok());
            let ok = b["decision"]
                .as_str()
                .is_some_and(|d| d.eq_ignore_ascii_case("approve"));
            let (n, d) = (
                b["note"].as_str().map(str::to_string),
                b["state_digest"].as_str().map(str::to_string),
            );
            let res = aid
                .ok_or_else(|| AppError::BadRequest("bad approval_id".into()))
                .and_then(|a| {
                    hub.approvals
                        .submit_decision(a, &peer.device_id.to_string(), ok, n, d)
                });
            let v = res.map_or_else(
                |e| err_j(id, "approval_error", &e.to_string()),
                |()| ok_j(id, json!({"submitted":true})),
            );
            (hi, v)
        }
        other => (hi, err_j(id, "method_not_found", other)),
    };
    enq(sched, prio, &val);
}

fn fb(m: &str) -> AppError {
    AppError::Forbidden(m.into())
}
fn ie(e: impl std::fmt::Display) -> AppError {
    AppError::Internal(e.to_string())
}
fn ok_j(id: u64, b: Value) -> Value {
    json!({"id": id, "ok": true, "b": b})
}
fn err_j(id: u64, c: &str, m: &str) -> Value {
    json!({"id": id, "ok": false, "err": {"code": c, "message": m}})
}
fn enq(s: &mut PrioritySendScheduler<Vec<u8>>, p: SendPriority, v: &Value) {
    let b = v.to_string().into_bytes();
    let n = b.len();
    let _ = s.enqueue(p, b, n);
}

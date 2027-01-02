//! Instance-scoped `core.connect` service: `identity.json`, PG17 persistence, LAN/Tailscale
//! discovery, parent-child cascade, `FDBASE_OFFLINE_ONLY`, Dormant `connect.cloud`, & pairing.

use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::{io::Write, net::Ipv4Addr, path::Path, process::Command, sync::Arc, sync::Mutex};

use base64::{Engine, engine::general_purpose::STANDARD as B64};
use chrono::{Duration, Utc};
use curve25519_dalek::montgomery::MontgomeryPoint;
use ed25519_dalek::SigningKey;
use fdbase_connect_proto::{DhKeypair, SigningKeypair, SigningPublicKey};
use fdbase_platform::{IDENTITY_FILENAME, db::DbPool, netsec::is_imds_or_link_local_ip};
use fdbase_proto::{AppError, Principal, Role, dto::connect::*, sync::LockExt};
use rand::{RngCore, rngs::OsRng};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio_util::sync::CancellationToken;
use url::{Url, form_urlencoded};
use uuid::Uuid;

use crate::auth::AuthService;

pub(crate) type DriverStateMap = HashMap<String, (bool, bool, Value)>;

const BRIDGES: &str = "lo docker br- veth podman cni flannel kube calico weave cilium \
    virbr vmnet vmenet vboxnet bridge utun tailscale ts tun tap wg awdl llw anpi ap gif stf";
const SPECS: &[(&str, Option<&str>, bool, bool)] = &[
    ("core.connect", None, true, false),
    ("connect.lan", Some("core.connect"), true, false),
    ("connect.tailscale", Some("core.connect"), true, false),
    ("connect.cloud", Some("core.connect"), true, true),
    ("connect.self_relay", Some("core.connect"), false, false),
];

#[derive(Clone, Serialize, Deserialize)]
pub struct HostIdentity {
    pub host_id: String,
    pub sign_public_b64: String,
    sign_private_b64: String,
    pub kx_public_b64: String,
    kx_private_b64: String,
    #[serde(skip)]
    pub host_pub_sha256: String,
}

impl std::fmt::Debug for HostIdentity {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "HostIdentity({})", self.host_id)
    }
}

pub fn x25519_public_from_secret(secret: &[u8; 32]) -> [u8; 32] {
    MontgomeryPoint::mul_base_clamped(*secret).to_bytes()
}

impl HostIdentity {
    pub fn generate_ephemeral() -> Self {
        let (mut s, mut k) = ([0u8; 32], [0u8; 32]);
        OsRng.fill_bytes(&mut s);
        OsRng.fill_bytes(&mut k);
        let sp = B64.encode(SigningKey::from_bytes(&s).verifying_key().to_bytes());
        let kp = B64.encode(x25519_public_from_secret(&k));
        let sha = host_sha(&sp, &kp);
        Self {
            host_id: format!("fdb_host_{}", &sha[..16]),
            sign_public_b64: sp,
            sign_private_b64: B64.encode(s),
            kx_public_b64: kp,
            kx_private_b64: B64.encode(k),
            host_pub_sha256: sha,
        }
    }

    pub fn load_or_create(data_dir: &Path) -> Result<Self, AppError> {
        let path = data_dir.join(IDENTITY_FILENAME);
        fs::create_dir_all(data_dir).map_err(ce)?;
        if !path.exists() {
            let id = Self::generate_ephemeral();
            let data = serde_json::to_vec_pretty(&id).map_err(ei)?;
            let tmp = path.with_file_name(format!(".id.tmp.{}", Uuid::new_v4().simple()));
            let mut o = OpenOptions::new();
            o.write(true).create_new(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
            o.open(&tmp)
                .and_then(|mut f| f.write_all(&data).and_then(|()| f.sync_all()))
                .and_then(|()| fs::rename(&tmp, &path))
                .map_err(|e| {
                    let _ = fs::remove_file(&tmp);
                    ce(e)
                })?;
            return Ok(id);
        }
        let mut id: Self = serde_json::from_slice(&fs::read(&path).map_err(ce)?).map_err(ce)?;
        let (sp, sv) = (dec32(&id.sign_private_b64)?, dec32(&id.sign_public_b64)?);
        let (kp, kv) = (dec32(&id.kx_private_b64)?, dec32(&id.kx_public_b64)?);
        let ok = sp != kp
            && SigningKey::from_bytes(&sp).verifying_key().to_bytes() == sv
            && x25519_public_from_secret(&kp) == kv;
        if !ok {
            return Err(ce("identity.json invalid"));
        }
        id.host_pub_sha256 = host_sha(&id.sign_public_b64, &id.kx_public_b64);
        Ok(id)
    }

    pub fn signing_keypair(&self) -> Result<SigningKeypair, AppError> {
        Ok(SigningKeypair::from_seed(dec32(&self.sign_private_b64)?))
    }
    pub fn dh_keypair(&self) -> Result<DhKeypair, AppError> {
        Ok(DhKeypair::from_secret_bytes(dec32(&self.kx_private_b64)?))
    }
}

pub fn parse_device_signing_pubkey(raw: &str) -> Result<SigningPublicKey, AppError> {
    let b = raw.trim().strip_prefix("ed25519:").unwrap_or(raw.trim());
    SigningPublicKey::from_b64url(b).or_else(|_| {
        let k = fdbase_connect_proto::encode_b64url(&dec32(b)?);
        SigningPublicKey::from_b64url(&k).map_err(|e| AppError::BadRequest(e.to_string()))
    })
}

pub async fn reconcile_identity_binding(
    db: &DbPool,
    id: &HostIdentity,
) -> Result<Option<String>, AppError> {
    let q = sqlx::query_as::<_, (String, String)>(
        "SELECT host_id,host_pub_sha256 FROM host_identity_binding ORDER BY created_at ASC LIMIT 1",
    );
    if let Some((did, sha)) = q.fetch_optional(db.pool()).await.map_err(ei)? {
        return Ok((did != id.host_id || sha != id.host_pub_sha256).then_some(did));
    }
    let ins = "INSERT INTO host_identity_binding (host_id,host_pub_sha256,epoch) VALUES ($1,$2,1) ON CONFLICT (host_id) DO NOTHING";
    let q = sqlx::query(ins).bind(&id.host_id).bind(&id.host_pub_sha256);
    q.execute(db.pool()).await.map_err(ei)?;
    Ok(None)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalInterface {
    pub name: String,
    pub ipv4: Vec<Ipv4Addr>,
    pub is_up: bool,
}

fn is_ts(a: Ipv4Addr) -> bool {
    a.octets()[0] == 100 && (a.octets()[1] & 0xc0) == 64
}

pub fn is_container_or_vm_bridge(name: &str) -> bool {
    let n = name.trim().to_ascii_lowercase();
    n.is_empty() || BRIDGES.split_whitespace().any(|p| n.starts_with(p))
}

pub fn discover_lan_addresses(ifaces: &[LocalInterface]) -> Vec<Ipv4Addr> {
    let mut out: Vec<Ipv4Addr> = ifaces
        .iter()
        .filter(|i| i.is_up && !is_container_or_vm_bridge(&i.name))
        .flat_map(|i| i.ipv4.iter().copied())
        .filter(|a| a.is_private() && !is_ts(*a))
        .collect();
    out.sort();
    out.dedup();
    out
}

pub fn detect_tailscale(
    ifs: &[LocalInterface],
    dns: Option<&str>,
) -> (Option<Ipv4Addr>, Option<String>) {
    let ip = ifs
        .iter()
        .filter(|i| i.is_up)
        .flat_map(|i| i.ipv4.iter().copied())
        .find(|&a| is_ts(a));
    let h = dns.and_then(|d| {
        let s = d.trim().trim_end_matches('.').to_ascii_lowercase();
        (s.ends_with(".ts.net") && !s.contains(' ')).then_some(s)
    });
    (ip, h)
}

pub fn parse_interfaces(raw: &str) -> Vec<LocalInterface> {
    let mut out: Vec<LocalInterface> = Vec::new();
    for l in raw.lines() {
        let p: Vec<&str> = l.split_whitespace().collect();
        if let [a, b, "inet", c, ..] = p.as_slice()
            && a.ends_with(':')
            && let Ok(ip) = c.split('/').next().unwrap_or("").parse()
        {
            let name = b.trim_end_matches(':').into();
            out.push(LocalInterface {
                name,
                ipv4: vec![ip],
                is_up: true,
            });
        } else if !l.starts_with([' ', '\t'])
            && let Some((n, r)) = l.split_once(':')
        {
            let is_up = r.to_ascii_uppercase().contains("UP");
            out.push(LocalInterface {
                name: n.trim().into(),
                ipv4: vec![],
                is_up,
            });
        } else if let [_, ip_s, ..] = p.as_slice()
            && p[0] == "inet"
            && let (Some(c), Ok(ip)) = (out.last_mut(), ip_s.parse())
        {
            c.ipv4.push(ip);
        }
    }
    out
}

#[derive(Debug, Clone)]
pub struct ConnectService {
    db: DbPool,
    pub identity: HostIdentity,
    offline_only: bool,
    port: u16,
    pub ifaces: Option<Vec<LocalInterface>>,
    cancels: Arc<Mutex<HashMap<Uuid, CancellationToken>>>,
}

impl ConnectService {
    pub fn new(db: DbPool, identity: HostIdentity, addr: &str, offline_only: bool) -> Self {
        let port = addr
            .rsplit_once(':')
            .map_or(8080, |x| x.1.parse().unwrap_or(8080));
        Self {
            db,
            identity,
            offline_only,
            port,
            ifaces: None,
            cancels: Arc::default(),
        }
    }

    pub async fn reconcile_binding(&self) -> Result<Option<String>, AppError> {
        reconcile_identity_binding(&self.db, &self.identity).await
    }

    pub async fn get_status(&self, _p: &Principal) -> Result<ConnectStatusResponse, AppError> {
        let m = self.reconcile_binding().await?;
        let q = "SELECT driver_id,installed,enabled,config_json FROM connect_driver_states";
        let q = sqlx::query_as(q);
        let rows: Vec<(String, bool, bool, Value)> =
            q.fetch_all(self.db.pool()).await.map_err(ei)?;
        let st: DriverStateMap = rows
            .into_iter()
            .map(|(k, i, e, c)| (k, (i, e, c)))
            .collect();
        let ifs = (!self.offline_only).then(|| self.ifaces.clone().unwrap_or_else(local_ifaces));
        let ifs = ifs.unwrap_or_default();
        let dns = if self.offline_only {
            None
        } else {
            std::env::var("FDBASE_TAILSCALE_DNS").ok()
        };
        Ok(evaluate_connect_status(
            &self.identity,
            m.as_deref(),
            self.offline_only,
            self.port,
            &st,
            &ifs,
            dns.as_deref(),
        ))
    }

    pub async fn update_driver(
        &self,
        p: &Principal,
        drv: &str,
        req: UpdateConnectDriverRequest,
    ) -> Result<ConnectDriverView, AppError> {
        if !matches!(p.role, Role::Owner | Role::Admin) {
            return Err(AppError::Forbidden("admin required".into()));
        }
        let &(id, par, def_en, rm) = SPECS
            .iter()
            .find(|s| s.0 == drv.trim())
            .ok_or_else(|| AppError::NotFound(format!("unknown '{drv}'")))?;
        let sel =
            "SELECT installed,enabled,config_json FROM connect_driver_states WHERE driver_id=$1";
        let q = sqlx::query_as(sel).bind(id);
        let cur: Option<(bool, bool, Value)> =
            q.fetch_optional(self.db.pool()).await.map_err(ei)?;
        let (mut inst, mut en, mut cfg) = cur.unwrap_or((true, def_en, json!({})));
        if req.uninstall == Some(true) {
            if !rm {
                return Err(AppError::BadRequest(format!("'{id}' cannot uninstall")));
            }
            (inst, en, cfg) = (false, false, json!({}));
        } else {
            if let Some(v) = req.enabled {
                if !inst && v {
                    return Err(AppError::Conflict("uninstalled".into()));
                }
                en = v;
            }
            if let Some(c) = req.config {
                validate_driver_config(id, &c)?;
                cfg = c;
            }
        }
        let up = "INSERT INTO connect_driver_states (driver_id,parent_id,installed,enabled,config_json,updated_by,updated_at) VALUES ($1,$2,$3,$4,$5,$6,NOW()) ON CONFLICT (driver_id) DO UPDATE SET installed=EXCLUDED.installed,enabled=EXCLUDED.enabled,config_json=EXCLUDED.config_json,updated_by=EXCLUDED.updated_by,updated_at=NOW()";
        let q = sqlx::query(up)
            .bind(id)
            .bind(par)
            .bind(inst)
            .bind(en)
            .bind(&cfg);
        q.bind(p.user_id.as_uuid())
            .execute(self.db.pool())
            .await
            .map_err(ei)?;
        let ds = self.get_status(p).await?.drivers;
        ds.into_iter()
            .find(|d| d.id == id)
            .ok_or_else(|| ei("missing"))
    }

    pub async fn register_authorized_device(
        &self,
        id: Uuid,
        p: &Principal,
        (name, plat, pk, src): (&str, &str, &str, &str),
        gid: Option<Uuid>,
    ) -> Result<AuthorizedDeviceView, AppError> {
        let sc = serde_json::to_value(default_scopes_for_platform(plat)).map_err(ei)?;
        let scopes: Vec<String> = serde_json::from_value(sc).map_err(ei)?;
        let (pk, fp) = (pk.trim(), &AuthService::hash_token(pk.trim())[..16]);
        let pl = plat.trim().to_ascii_lowercase();
        let pl = if pl.is_empty() { "unknown" } else { &pl };
        let ins = "INSERT INTO authorized_devices (device_id,org_id,owner_user_id,device_name,platform,device_pubkey,device_key_fingerprint,source,grant_id,scopes,session_active,device_key_retained,revoked_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,TRUE,TRUE,NULL) ON CONFLICT (device_id) DO UPDATE SET device_name=EXCLUDED.device_name,scopes=EXCLUDED.scopes,session_active=TRUE,device_key_retained=TRUE,revoked_at=NULL,updated_at=NOW() RETURNING row_to_json(authorized_devices)";
        let q = sqlx::query_as(ins)
            .bind(id)
            .bind(p.org_id.as_uuid())
            .bind(p.user_id.as_uuid());
        let q = q
            .bind(name.trim())
            .bind(pl)
            .bind(pk)
            .bind(fp)
            .bind(src)
            .bind(gid);
        let (v,): (Value,) = q
            .bind(&scopes)
            .fetch_one(self.db.pool())
            .await
            .map_err(ei)?;
        self.cancels.locked().insert(id, CancellationToken::new());
        serde_json::from_value(v).map_err(ei)
    }

    pub async fn list_devices(
        &self,
        p: &Principal,
    ) -> Result<AuthorizedDeviceListResponse, AppError> {
        let q = "SELECT row_to_json(d) FROM authorized_devices d WHERE org_id=$1 ORDER BY created_at DESC";
        let q = sqlx::query_as(q).bind(p.org_id.as_uuid());
        let rows: Vec<(Value,)> = q.fetch_all(self.db.pool()).await.map_err(ei)?;
        let d: Result<Vec<_>, _> = rows
            .into_iter()
            .map(|(v,)| serde_json::from_value(v))
            .collect();
        Ok(AuthorizedDeviceListResponse {
            devices: d.map_err(ei)?,
        })
    }

    pub fn subscribe_device_session(&self, id: Uuid) -> CancellationToken {
        self.cancels.locked().entry(id).or_default().child_token()
    }

    pub async fn exit_device(
        &self,
        p: &Principal,
        id: Uuid,
        full: bool,
    ) -> Result<(bool, bool, bool, bool), AppError> {
        let q = "SELECT org_id,owner_user_id,device_key_retained FROM authorized_devices WHERE device_id=$1";
        let q = sqlx::query_as(q).bind(id);
        let row: Option<(Uuid, Uuid, bool)> = q.fetch_optional(self.db.pool()).await.map_err(ei)?;
        let (org, own, ret) = row.ok_or_else(|| AppError::NotFound("device not found".into()))?;
        let adm = matches!(p.role, Role::Owner | Role::Admin);
        if org != p.org_id.as_uuid() || (own != p.user_id.as_uuid() && !adm) {
            return Err(AppError::Forbidden("owner or admin required".into()));
        }
        let sql = if full {
            "UPDATE authorized_devices SET session_active=FALSE,device_key_retained=FALSE,revoked_at=COALESCE(revoked_at,NOW()),updated_at=NOW() WHERE device_id=$1"
        } else {
            "UPDATE authorized_devices SET session_active=FALSE,updated_at=NOW() WHERE device_id=$1"
        };
        sqlx::query(sql)
            .bind(id)
            .execute(self.db.pool())
            .await
            .map_err(ei)?;
        if full && let Some(tok) = self.cancels.locked().remove(&id) {
            tok.cancel();
        }
        Ok((true, !full && ret, full, full || !ret))
    }

    pub async fn create_pair(
        &self,
        p: &Principal,
        ttl_secs: Option<i64>,
    ) -> Result<ConnectPairResponse, AppError> {
        let st = self.get_status(p).await?;
        if st.identity_recovery_required {
            return Err(AppError::Conflict("identity recovery required".into()));
        }
        let ttl = ttl_secs.unwrap_or(180).clamp(120, 180);
        let h = Uuid::new_v4().simple().to_string().to_ascii_uppercase();
        let short_code = format!("{}-{}", &h[..4], &h[4..8]);
        let mut urls = Vec::new();
        for r in st.drivers.iter().flat_map(|d| &d.advertised_routes) {
            if !urls.contains(&r.url) {
                urls.push(r.url.clone());
            }
        }
        let (hi, sk) = (&self.identity.host_id, &self.identity.sign_public_b64);
        let uri = build_pair_uri(hi, sk, &short_code, &urls);
        let (pair_id, expires_at) = (Uuid::new_v4(), Utc::now() + Duration::seconds(ttl));
        Ok(ConnectPairResponse {
            pair_id,
            uri,
            short_code,
            urls,
            expires_at,
        })
    }

    pub async fn verify_device_authorized(
        &self,
        pk: &SigningPublicKey,
    ) -> Result<AuthorizedDeviceView, AppError> {
        let (u, s) = (pk.to_b64url(), B64.encode(pk.0));
        let keys = [
            u.clone(),
            s.clone(),
            format!("ed25519:{u}"),
            format!("ed25519:{s}"),
        ];
        let sql = "SELECT row_to_json(d) FROM authorized_devices d WHERE device_pubkey = ANY($1) ORDER BY updated_at DESC LIMIT 1";
        let (val,): (Value,) = sqlx::query_as(sql)
            .bind(&keys[..])
            .fetch_optional(self.db.pool())
            .await
            .map_err(ei)?
            .ok_or_else(|| AppError::Forbidden("unauthorized".into()))?;
        let d: AuthorizedDeviceView = serde_json::from_value(val).map_err(ei)?;
        if d.revoked_at.is_some()
            || !d.device_key_retained
            || d.lease_until.is_some_and(|e| e <= Utc::now())
        {
            return Err(AppError::Forbidden("revoked or expired".into()));
        }
        Ok(d)
    }

    pub async fn list_active_device_pubkeys_b64url(&self) -> Result<Vec<String>, AppError> {
        let sql = "SELECT device_pubkey FROM authorized_devices WHERE revoked_at IS NULL AND device_key_retained = TRUE AND (lease_until IS NULL OR lease_until > NOW())";
        let rows: Vec<(String,)> = sqlx::query_as(sql)
            .fetch_all(self.db.pool())
            .await
            .map_err(ei)?;
        let mut out: Vec<String> = rows
            .into_iter()
            .filter_map(|(r,)| parse_device_signing_pubkey(&r).ok().map(|k| k.to_b64url()))
            .collect();
        out.sort();
        out.dedup();
        Ok(out)
    }

    pub async fn active_relay_target(&self) -> Result<Option<(String, Option<String>)>, AppError> {
        if self.offline_only || self.reconcile_binding().await?.is_some() {
            return Ok(None);
        }
        let rows: Vec<(String, bool, bool, Value)> = sqlx::query_as(
            "SELECT driver_id,installed,enabled,config_json FROM connect_driver_states",
        )
        .fetch_all(self.db.pool())
        .await
        .map_err(ei)?;
        let st: DriverStateMap = rows
            .into_iter()
            .map(|(k, i, e, c)| (k, (i, e, c)))
            .collect();
        if !st.get(CORE_CONNECT_PLUGIN_ID).is_none_or(|r| r.1) {
            return Ok(None);
        }
        let pick = |id, def: Option<&str>| {
            let (true, true, c) = st.get(id)? else {
                return None;
            };
            if id == CONNECT_DRIVER_CLOUD && !c["claimed"].as_bool().unwrap_or(false) {
                return None;
            }
            let u = cfg_str(c, "relay_url").or(def)?;
            Some((u.to_string(), cfg_str(c, "relay_token").map(str::to_string)))
        };
        Ok(pick(CONNECT_DRIVER_SELF_RELAY, None)
            .or_else(|| pick(CONNECT_DRIVER_CLOUD, Some("wss://relay.fdbase.com"))))
    }
}

pub(crate) fn evaluate_connect_status(
    id: &HostIdentity,
    mismatch: Option<&str>,
    off: bool,
    port: u16,
    st: &DriverStateMap,
    ifs: &[LocalInterface],
    dns: Option<&str>,
) -> ConnectStatusResponse {
    use ConnectDriverRuntimeState as S;
    use ConnectRouteKind as K;
    let rec = mismatch.is_some();
    let (lan, (ts_ip, ts_host)) = (discover_lan_addresses(ifs), detect_tailscale(ifs, dns));
    let parent_enabled = st.get(CORE_CONNECT_PLUGIN_ID).is_none_or(|r| r.1);
    let p_eff = !off && !rec && parent_enabled;
    let (mut drivers, mut out) = (Vec::with_capacity(SPECS.len()), Vec::new());

    for &(d, parent, def_en, uninstallable) in SPECS {
        let (installed, self_enabled, config) =
            st.get(d).cloned().unwrap_or((true, def_en, json!({})));
        let effective_enabled = p_eff && (parent.is_none() || (installed && self_enabled));
        let (mut rts, mut dormant) = (Vec::new(), false);
        let runtime_state = match (off, rec, installed, effective_enabled) {
            (true, ..) => S::OfflineLocked,
            (_, true, ..) => S::RecoveryLocked,
            (_, _, false, _) => S::Uninstalled,
            (_, _, _, false) => S::Disabled,
            _ => match d {
                CONNECT_DRIVER_LAN => {
                    for ip in &lan {
                        rts.push(rt(d, K::Lan, format!("ws://{ip}:{port}"), 20));
                    }
                    S::Active
                }
                CONNECT_DRIVER_TAILSCALE => {
                    if let Some(h) = &ts_host {
                        rts.push(rt(d, K::Tailscale, format!("wss://{h}:{port}"), 10));
                    }
                    if let Some(a) = ts_ip {
                        rts.push(rt(d, K::Tailscale, format!("ws://{a}:{port}"), 12));
                    }
                    S::Active
                }
                CONNECT_DRIVER_CLOUD if config["claimed"].as_bool().unwrap_or(false) => {
                    let r = cfg_str(&config, "relay_url").unwrap_or("wss://relay.fdbase.com");
                    let h = cfg_str(&config, "hub_url").unwrap_or("https://connect.fdbase.com");
                    rts.push(rt(d, K::Relay, r.into(), 40));
                    out.push(json!({"driver_id": d, "endpoint": h, "purpose": "oidc_directory"}));
                    out.push(json!({"driver_id": d, "endpoint": r, "purpose": "e2ee_relay"}));
                    S::Active
                }
                CONNECT_DRIVER_SELF_RELAY if let Some(r) = cfg_str(&config, "relay_url") => {
                    rts.push(rt(d, K::Relay, r.into(), 35));
                    out.push(json!({"driver_id": d, "endpoint": r, "purpose": "self_relay"}));
                    S::Active
                }
                CONNECT_DRIVER_CLOUD | CONNECT_DRIVER_SELF_RELAY => {
                    dormant = true;
                    S::Dormant
                }
                _ => S::Active,
            },
        };
        drivers.push(ConnectDriverView {
            id: d.into(),
            parent_id: parent.map(str::to_string),
            uninstallable,
            installed,
            self_enabled,
            effective_enabled,
            dormant,
            runtime_state,
            config,
            advertised_routes: rts,
        });
    }
    let has = |k| {
        drivers
            .iter()
            .any(|d| d.id == k && !d.advertised_routes.is_empty())
    };
    let (ts, ln) = (has(CONNECT_DRIVER_TAILSCALE), has(CONNECT_DRIVER_LAN));
    let path = match (off, rec, ts, ln, out.is_empty()) {
        (true, ..) => "offline_only",
        (_, true, ..) => "identity_recovery_locked",
        (.., true, _, _) => "direct_tailscale",
        (.., true, _) => "direct_lan",
        (.., false) => "e2ee_relay",
        _ => "loopback_only",
    };
    let mut warn: Vec<String> = mismatch
        .map(|e| format!("identity mismatch: PG={e}"))
        .into_iter()
        .collect();
    if off {
        warn.push("FDBASE_OFFLINE_ONLY=1".into());
    }
    let lan_s: Vec<_> = lan.iter().map(ToString::to_string).collect();
    let netcheck = json!({"identity_state": if rec { "recovery_required" } else { "bound" }, "host_kx_pub_b64": id.kx_public_b64, "host_pub_sha256": id.host_pub_sha256, "lan_addresses": lan_s, "tailscale_ip": ts_ip.map(|i| i.to_string()), "tailscale_dns": ts_host, "recommended_path": path, "warnings": warn});
    ConnectStatusResponse {
        host_id: id.host_id.clone(),
        host_sign_pub_b64: id.sign_public_b64.clone(),
        identity_recovery_required: rec,
        offline_only: off,
        dormant: off || rec || out.is_empty(),
        parent_enabled,
        drivers,
        outbound_endpoints: out,
        netcheck,
    }
}

pub(crate) fn validate_driver_config(drv: &str, cfg: &Value) -> Result<(), AppError> {
    if !cfg.is_object() {
        return Err(AppError::BadRequest("JSON object required".into()));
    }
    if let Some(url) = cfg_str(cfg, "relay_url") {
        let p = Url::parse(url).map_err(|e| AppError::BadRequest(format!("{drv}: {e}")))?;
        if !matches!(p.scheme(), "wss" | "https") {
            return Err(AppError::BadRequest("wss/https required".into()));
        }
        let ip = p
            .host_str()
            .and_then(|h| h.trim_matches(['[', ']']).parse().ok());
        if ip.is_some_and(is_imds_or_link_local_ip) {
            return Err(AppError::Forbidden("IMDS blocked".into()));
        }
    }
    Ok(())
}

pub(crate) fn build_pair_uri(id: &str, sk: &str, code: &str, urls: &[String]) -> String {
    let mut s = form_urlencoded::Serializer::new(String::new());
    s.extend_pairs([("v", "2"), ("id", id), ("sk", sk), ("code", code)]);
    if !urls.is_empty() {
        s.append_pair("urls", &urls.join(","));
    }
    format!("fdb://pair?{}", s.finish())
}

fn local_ifaces() -> Vec<LocalInterface> {
    let (b, a): (_, &[&str]) = if cfg!(target_os = "linux") {
        ("ip", &["-o", "addr", "show"])
    } else {
        ("ifconfig", &[])
    };
    let Ok(o) = Command::new(b).args(a).output() else {
        return vec![];
    };
    if o.status.success() {
        parse_interfaces(&String::from_utf8_lossy(&o.stdout))
    } else {
        vec![]
    }
}

fn rt(d: &str, kind: ConnectRouteKind, url: String, priority: u8) -> AdvertisedRouteView {
    let direct = !matches!(kind, ConnectRouteKind::Relay);
    AdvertisedRouteView {
        driver_id: d.into(),
        kind,
        url,
        priority,
        direct,
    }
}
fn ce(e: impl std::fmt::Display) -> AppError {
    AppError::Config(e.to_string())
}
fn ei(e: impl std::fmt::Display) -> AppError {
    AppError::Internal(e.to_string())
}
fn host_sha(sp: &str, kp: &str) -> String {
    hex::encode(Sha256::digest(format!("fdbase:host-identity:v1:{sp}:{kp}")))
}
fn dec32(s: &str) -> Result<[u8; 32], AppError> {
    let v = B64.decode(s.trim()).map_err(ce)?;
    v.try_into().map_err(|_| ce("32B key"))
}
fn cfg_str<'a>(c: &'a Value, k: &str) -> Option<&'a str> {
    c[k].as_str().map(str::trim).filter(|s| !s.is_empty())
}

#[cfg(test)]
#[path = "connect_test.rs"]
mod tests;

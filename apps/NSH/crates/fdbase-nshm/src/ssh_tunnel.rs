//! ADR-0009 `connect.ssh` — Hardened desktop OpenSSH `-L` tunnel process supervisor.
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

pub const SSH_CONTROL_DIR_MODE: u32 = 0o700;
pub const SSH_CONTROL_PERSIST_SEC: u32 = 60;
pub const SSH_SERVER_ALIVE_INTERVAL_SEC: u32 = 15;
pub const SSH_SERVER_ALIVE_COUNT_MAX: u32 = 3;

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SshConfigHostEntry {
    pub alias: String,
    pub host_name: Option<String>,
    pub user: Option<String>,
    pub port: Option<u16>,
    pub identity_file: Option<String>,
    pub proxy_jump: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SshTunnelStartRequest {
    pub host_alias: String,
    pub local_port: u16,
    #[serde(default = "default_remote_port")]
    pub remote_port: u16,
    #[serde(default)]
    pub control_dir: Option<String>,
    pub expected_host_id: String,
    #[serde(default)]
    pub strict_host_key_checking: Option<String>,
}
fn default_remote_port() -> u16 {
    8080
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SshTunnelStatusSnapshot {
    pub phase: String,
    pub host_alias: Option<String>,
    pub local_endpoint: Option<String>,
    pub pid: Option<u32>,
    pub verified_host_id: Option<String>,
    pub credentials_authorized: bool,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
}

impl SshTunnelStatusSnapshot {
    pub fn idle() -> Self {
        Self {
            phase: "idle".into(),
            ..Self::default()
        }
    }
    fn err(alias: &str, code: &str, msg: impl Into<String>) -> Self {
        let (a, c, m) = (Some(alias.into()), Some(code.into()), Some(msg.into()));
        Self {
            phase: "error".into(),
            host_alias: a,
            error_code: c,
            error_message: m,
            ..Self::default()
        }
    }
}

struct ActiveTunnel {
    child: Child,
    alias: String,
    ctl: String,
    status: SshTunnelStatusSnapshot,
}

pub fn is_safe_ssh_alias(a: &str) -> bool {
    let b = a.as_bytes();
    let ok = |c: &u8| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'_' | b'-');
    !b.is_empty() && b.len() <= 128 && b[0].is_ascii_alphanumeric() && b.iter().all(ok)
}

pub fn parse_ssh_config_str(content: &str) -> Vec<SshConfigHostEntry> {
    let (mut out, mut idx_map, mut cur) = (Vec::new(), HashMap::new(), Vec::new());
    for raw in content.lines() {
        let s = raw.split('#').next().unwrap_or("").trim();
        let Some((k, v)) = (!s.is_empty()).then(|| split_kv(s)).flatten() else {
            continue;
        };
        if k == "match" {
            cur.clear();
        } else if k == "host" {
            cur.clear();
            for t in v.split_whitespace() {
                if t.contains(['*', '?']) || t.starts_with('!') || !is_safe_ssh_alias(t) {
                    continue;
                }
                let idx = *idx_map.entry(t.to_string()).or_insert_with(|| {
                    out.push(SshConfigHostEntry {
                        alias: t.into(),
                        ..SshConfigHostEntry::default()
                    });
                    out.len() - 1
                });
                cur.push(idx);
            }
        } else {
            for &i in &cur {
                let Some(e) = out.get_mut(i) else { continue };
                match k.as_str() {
                    "hostname" if e.host_name.is_none() => e.host_name = Some(v.clone()),
                    "user" if e.user.is_none() => e.user = Some(v.clone()),
                    "port" if e.port.is_none() => e.port = v.parse().ok().filter(|&p| p >= 1),
                    "identityfile" if e.identity_file.is_none() => {
                        e.identity_file = Some(v.clone())
                    }
                    "proxyjump" if e.proxy_jump.is_none() => e.proxy_jump = Some(v.clone()),
                    _ => {}
                }
            }
        }
    }
    out
}

fn split_kv(line: &str) -> Option<(String, String)> {
    let i = match (line.find('='), line.find(char::is_whitespace)) {
        (Some(e), Some(w)) => e.min(w),
        (Some(i), None) | (None, Some(i)) => i,
        _ => return None,
    };
    let k = line[..i].trim().to_ascii_lowercase();
    let v = line[i + 1..].trim().trim_matches(['"', '\'']).to_string();
    (i > 0 && !k.is_empty() && !v.is_empty()).then_some((k, v))
}

pub fn build_control_path(dir: &str) -> Result<String, String> {
    let clean = dir.trim().trim_end_matches('/');
    if clean.is_empty() || clean.contains("..") || clean.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return Err("ControlPath directory must be clean without traversal".into());
    }
    Ok(format!("{clean}/fdbase-%C.sock"))
}

pub fn build_hardened_ssh_args(
    req: &SshTunnelStartRequest,
    control_dir: &str,
) -> Result<(Vec<String>, String), String> {
    let alias = req.host_alias.trim();
    if !is_safe_ssh_alias(alias) {
        return Err(format!("Unsafe SSH host alias: '{alias}'"));
    }
    if req.local_port < 1024 || req.remote_port == 0 || req.expected_host_id.trim().is_empty() {
        return Err("Invalid local/remote port or missing expectedHostId".into());
    }
    let strict = match req.strict_host_key_checking.as_deref().unwrap_or("yes") {
        s @ ("yes" | "accept-new") => s,
        o => return Err(format!("Unsupported StrictHostKeyChecking '{o}'")),
    };
    let ctl = build_control_path(control_dir)?;
    let opts = [
        "BatchMode=yes".into(),
        "ControlMaster=auto".into(),
        format!("ControlPath={ctl}"),
        format!("ControlPersist={SSH_CONTROL_PERSIST_SEC}"),
        "ExitOnForwardFailure=yes".into(),
        format!("ServerAliveInterval={SSH_SERVER_ALIVE_INTERVAL_SEC}"),
        format!("ServerAliveCountMax={SSH_SERVER_ALIVE_COUNT_MAX}"),
        format!("StrictHostKeyChecking={strict}"),
    ];
    let mut args = vec!["-N".into(), "-T".into()];
    opts.into_iter().for_each(|o| args.extend(["-o".into(), o]));
    let fwd = format!("127.0.0.1:{}:127.0.0.1:{}", req.local_port, req.remote_port);
    args.extend(["-L".into(), fwd, "--".into(), alias.into()]);
    Ok((args, ctl))
}

pub fn parse_lsof_pids(stdout: &str) -> Vec<u32> {
    stdout
        .lines()
        .filter_map(|l| l.strip_prefix('p')?.trim().parse::<u32>().ok())
        .collect()
}

pub struct SshTunnelSupervisor {
    default_control_dir: PathBuf,
    active: Mutex<Option<ActiveTunnel>>,
}

impl SshTunnelSupervisor {
    pub fn new(data_dir: &Path) -> Self {
        Self {
            default_control_dir: data_dir.join("ssh-ctl"),
            active: Mutex::new(None),
        }
    }

    pub fn list_config_hosts(&self, path: Option<&Path>) -> Vec<SshConfigHostEntry> {
        let home = || std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".ssh/config"));
        let Some(p) = path.map(PathBuf::from).or_else(home) else {
            return Vec::new();
        };
        std::fs::read_to_string(p)
            .map(|r| parse_ssh_config_str(&r))
            .unwrap_or_default()
    }

    pub async fn status(&self) -> SshTunnelStatusSnapshot {
        let mut g = self.active.lock().await;
        if let Some(a) = g.as_mut() {
            if matches!(a.child.try_wait(), Ok(Some(_))) {
                *g = None;
                return SshTunnelStatusSnapshot::idle();
            }
            return a.status.clone();
        }
        SshTunnelStatusSnapshot::idle()
    }

    pub async fn start(&self, req: SshTunnelStartRequest) -> SshTunnelStatusSnapshot {
        self.stop().await;
        let alias = req.host_alias.trim().to_string();
        let dir = req
            .control_dir
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let dir = dir
            .map(PathBuf::from)
            .unwrap_or_else(|| self.default_control_dir.clone());
        let (args, ctl) = match build_hardened_ssh_args(&req, &dir.to_string_lossy()) {
            Ok(v) => v,
            Err(m) => return SshTunnelStatusSnapshot::err(&alias, "INVALID_SPEC", m),
        };
        if let Err(m) = ensure_hardened_control_dir(&dir) {
            return SshTunnelStatusSnapshot::err(&alias, "INSECURE_CONTROL_DIR", m);
        }
        let mut cmd = Command::new("ssh");
        cmd.args(&args)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let Ok(mut child) = cmd.kill_on_drop(true).spawn() else {
            return SshTunnelStatusSnapshot::err(&alias, "SPAWN_FAILED", "Failed to spawn ssh");
        };
        let Some(pid) = child.id() else {
            terminate_child(&mut child, &ctl, &alias).await;
            return SshTunnelStatusSnapshot::err(&alias, "SPAWN_FAILED", "No SSH PID");
        };
        if !wait_for_listener_pid(req.local_port, pid).await {
            terminate_child(&mut child, &ctl, &alias).await;
            let msg = format!("127.0.0.1:{} not owned by PID {pid}", req.local_port);
            return SshTunnelStatusSnapshot::err(&alias, "LOCAL_PORT_PID_MISMATCH", msg);
        }
        let ep = format!("http://127.0.0.1:{}", req.local_port);
        let obs = probe_remote_host_id(&ep).await;
        let exp = req.expected_host_id.trim();
        if obs.as_deref().map(str::trim) != Some(exp) {
            terminate_child(&mut child, &ctl, &alias).await;
            let msg = format!(
                "Expected '{exp}', got '{}'",
                obs.as_deref().unwrap_or("none")
            );
            return SshTunnelStatusSnapshot::err(&alias, "REMOTE_HOST_ID_MISMATCH", msg);
        }
        let snap = SshTunnelStatusSnapshot {
            phase: "connected".into(),
            host_alias: Some(alias.clone()),
            local_endpoint: Some(ep),
            pid: Some(pid),
            verified_host_id: Some(exp.into()),
            credentials_authorized: true,
            ..SshTunnelStatusSnapshot::default()
        };
        let active = ActiveTunnel {
            child,
            alias,
            ctl,
            status: snap.clone(),
        };
        *self.active.lock().await = Some(active);
        snap
    }

    pub async fn stop(&self) -> SshTunnelStatusSnapshot {
        if let Some(mut a) = self.active.lock().await.take() {
            terminate_child(&mut a.child, &a.ctl, &a.alias).await;
        }
        SshTunnelStatusSnapshot::idle()
    }

    pub async fn shutdown(&self) {
        let _ = self.stop().await;
    }

    pub async fn invoke(&self, action: &str, raw: Option<&str>) -> Result<Value, (String, String)> {
        let ser = |e: serde_json::Error| ("SERIALIZE_ERROR".to_string(), e.to_string());
        match action.trim() {
            "list_config_hosts" => {
                let p = raw.and_then(|r| serde_json::from_str::<Value>(r).ok());
                let p = p
                    .as_ref()
                    .and_then(|v| v["configPath"].as_str().map(PathBuf::from));
                serde_json::to_value(self.list_config_hosts(p.as_deref())).map_err(ser)
            }
            "start" => {
                let req = serde_json::from_str(raw.unwrap_or("{}"))
                    .map_err(|e| ("INVALID_INPUT".into(), e.to_string()))?;
                serde_json::to_value(self.start(req).await).map_err(ser)
            }
            "stop" => serde_json::to_value(self.stop().await).map_err(ser),
            "status" => serde_json::to_value(self.status().await).map_err(ser),
            o => Err(("INVALID_ACTION".into(), format!("unknown action '{o}'"))),
        }
    }
}

pub(crate) fn ensure_hardened_control_dir(dir: &Path) -> Result<(), String> {
    if !dir.exists() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let p = std::fs::Permissions::from_mode(SSH_CONTROL_DIR_MODE);
            std::fs::set_permissions(dir, p).map_err(|e| e.to_string())?;
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let m = std::fs::metadata(dir)
            .map_err(|e| e.to_string())?
            .permissions()
            .mode()
            & 0o777;
        if m != SSH_CONTROL_DIR_MODE {
            return Err(format!("ControlPath dir must be 0700 (got 0{m:o})"));
        }
    }
    Ok(())
}

async fn wait_for_listener_pid(port: u16, pid: u32) -> bool {
    let target = format!("-iTCP:{port}");
    for _ in 0..20 {
        let mut cmd = Command::new("lsof");
        cmd.args(["-nP", &target, "-sTCP:LISTEN", "-Fp"])
            .stdin(Stdio::null())
            .stderr(Stdio::null());
        if let Ok(o) = cmd.output().await
            && o.status.success()
            && parse_lsof_pids(&String::from_utf8_lossy(&o.stdout)).contains(&pid)
        {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
    false
}

async fn probe_remote_host_id(ep: &str) -> Option<String> {
    let cli = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .no_proxy()
        .build()
        .ok()?;
    let url = format!("{}/api/v1/capabilities", ep.trim_end_matches('/'));
    let resp = cli.get(url).send().await.ok()?;
    let val: Value = resp
        .status()
        .is_success()
        .then_some(resp)?
        .json()
        .await
        .ok()?;
    ["host_id", "server_id", "host_identity_proof"]
        .iter()
        .find_map(|k| {
            val.get(*k)?
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
        })
        .map(str::to_string)
}

async fn terminate_child(child: &mut Child, ctl: &str, alias: &str) {
    let _ = child.kill().await;
    let _ = child.wait().await;
    let opt = format!("ControlPath={ctl}");
    let mut cmd = Command::new("ssh");
    cmd.args(["-O", "exit", "-o", &opt, "--", alias])
        .stdin(Stdio::null())
        .stdout(Stdio::null());
    let _ = tokio::time::timeout(Duration::from_secs(2), cmd.stderr(Stdio::null()).status()).await;
}

#[cfg(test)]
#[path = "ssh_tunnel_test.rs"]
mod tests;

//! Hardened SSH remote `fdbase-node` registry, prober, and UDS tunnel manager (ADR-0001).
//!
//! Security invariants:
//! - Strict allowlist validation on every `SshNodeTarget` field (`id`, `host`, `user`, `port`,
//!   `remote_socket_path`, `identity_file`) to eliminate SSH option injection (`-oProxyCommand=...`)
//!   and remote shell metacharacter injection.
//! - Zero password or private key material persisted in `SshNodeTarget` or `ssh-nodes.json`.
//! - Probe commands use a fixed constant remote shell snippet with zero user interpolation.
//! - Atomic `0600` JSON persistence under `<data_dir>/ssh-nodes.json`.
//! - Cross-platform `process-wrap` supervision (`ProcessGroup::leader()` on Unix, `JobObject` +
//!   `CREATE_NO_WINDOW` on Windows, `KillOnDrop` everywhere) so closing or dropping an
//!   `SshTunnelHandle` leaves zero orphan `ssh` processes and cleans up the local socket file.

use std::collections::BTreeMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::RwLock;
use std::time::{Duration, Instant};

use process_wrap::tokio::{ChildWrapper, CommandWrap, KillOnDrop};
use serde::{Deserialize, Serialize};
use tokio::io::AsyncReadExt;
use uuid::Uuid;

use crate::discovery::default_edge_data_dir;
use crate::error::{EdgeError, EdgeResult};

/// Persisted filename inside the edge data directory.
pub const SSH_NODES_FILENAME: &str = "ssh-nodes.json";

/// Default SSH TCP port.
pub const DEFAULT_SSH_PORT: u16 = 22;

/// Fixed, non-interpolated remote command executed by `probe_node`.
pub const PROBE_REMOTE_COMMAND: &str = "uname -sm && (command -v fdbase-node >/dev/null 2>&1 && fdbase-node --version || echo __MISSING__)";

/// Sentinel emitted by `PROBE_REMOTE_COMMAND` when `fdbase-node` is not on the remote `PATH`.
pub const PROBE_MISSING_SENTINEL: &str = "__MISSING__";

const SSH_NODES_SCHEMA_VERSION: u32 = 1;
const MAX_ID_LEN: usize = 64;
const MAX_HOST_LEN: usize = 253;
const MAX_USER_LEN: usize = 64;
const MAX_LABEL_LEN: usize = 128;
const MAX_TAG_LEN: usize = 64;
const MAX_TAGS_COUNT: usize = 32;
const MAX_SOCKET_PATH_LEN: usize = 1024;
const MAX_IDENTITY_PATH_LEN: usize = 1024;
const MAX_PROBE_CAPTURE_BYTES: usize = 64 * 1024;

const fn default_ssh_port() -> u16 {
    DEFAULT_SSH_PORT
}

/// Host key verification policy enforced on every SSH invocation.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SshHostKeyPolicy {
    #[default]
    Strict,
    AcceptNew,
}

impl SshHostKeyPolicy {
    /// Returns the exact OpenSSH `StrictHostKeyChecking` option value.
    pub const fn as_ssh_option_value(self) -> &'static str {
        match self {
            Self::Strict => "yes",
            Self::AcceptNew => "accept-new",
        }
    }
}

/// Metadata describing a remote `fdbase-node` reachable over SSH.
///
/// Never stores passwords, passphrases, or private key material.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SshNodeTarget {
    pub id: String,
    pub label: String,
    pub host: String,
    #[serde(default = "default_ssh_port")]
    pub port: u16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity_file: Option<PathBuf>,
    pub remote_socket_path: String,
    #[serde(default)]
    pub strict_host_key: SshHostKeyPolicy,
    #[serde(default)]
    pub tags: Vec<String>,
}

/// Structured result returned by [`SshNodeManager::probe_node`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SshNodeProbeResult {
    pub reachable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_os: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remote_arch: Option<String>,
    pub node_installed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub node_version: Option<String>,
    pub latency_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Strictly validates every field of an [`SshNodeTarget`] to prevent SSH option injection,
/// remote shell injection, and path traversal.
pub fn validate_ssh_target(target: &SshNodeTarget) -> EdgeResult<()> {
    validate_node_id(&target.id)?;
    validate_label(&target.label)?;
    validate_host(&target.host)?;
    validate_port(target.port)?;
    if let Some(ref user) = target.user {
        validate_user(user)?;
    }
    if let Some(ref identity_file) = target.identity_file {
        validate_identity_file(identity_file)?;
    }
    validate_remote_socket_path(&target.remote_socket_path)?;
    validate_tags(&target.tags)?;
    Ok(())
}

fn validate_node_id(id: &str) -> EdgeResult<()> {
    if id.is_empty() || id.len() > MAX_ID_LEN {
        return Err(EdgeError::InvalidConfig(format!(
            "ssh node id must be 1..={MAX_ID_LEN} characters"
        )));
    }
    let mut chars = id.chars();
    let Some(first) = chars.next() else {
        return Err(EdgeError::InvalidConfig(
            "ssh node id must not be empty".to_string(),
        ));
    };
    if !first.is_ascii_alphanumeric() {
        return Err(EdgeError::InvalidConfig(format!(
            "ssh node id '{id}' must start with an ASCII letter or digit"
        )));
    }
    if !chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-')) {
        return Err(EdgeError::InvalidConfig(format!(
            "ssh node id '{id}' contains invalid characters"
        )));
    }
    Ok(())
}

fn validate_label(label: &str) -> EdgeResult<()> {
    if label.len() > MAX_LABEL_LEN {
        return Err(EdgeError::InvalidConfig(format!(
            "ssh node label exceeds maximum length ({MAX_LABEL_LEN})"
        )));
    }
    if label.chars().any(|c| c.is_control()) {
        return Err(EdgeError::InvalidConfig(
            "ssh node label must not contain control characters".to_string(),
        ));
    }
    Ok(())
}

fn validate_host(host: &str) -> EdgeResult<()> {
    if host.is_empty() || host.len() > MAX_HOST_LEN {
        return Err(EdgeError::InvalidConfig(format!(
            "ssh host must be 1..={MAX_HOST_LEN} characters"
        )));
    }
    if host.starts_with('-') {
        return Err(EdgeError::InvalidConfig(
            "ssh host must not start with '-'".to_string(),
        ));
    }
    if host.chars().any(|c| {
        c.is_whitespace()
            || c.is_control()
            || is_forbidden_shell_or_ssh_char(c)
            || !(c.is_ascii_alphanumeric() || matches!(c, '.' | ':' | '_' | '-'))
    }) {
        return Err(EdgeError::InvalidConfig(
            "ssh host contains forbidden characters".to_string(),
        ));
    }
    Ok(())
}

fn validate_user(user: &str) -> EdgeResult<()> {
    if user.is_empty() || user.len() > MAX_USER_LEN {
        return Err(EdgeError::InvalidConfig(format!(
            "ssh user must be 1..={MAX_USER_LEN} characters"
        )));
    }
    if user.starts_with('-') {
        return Err(EdgeError::InvalidConfig(
            "ssh user must not start with '-'".to_string(),
        ));
    }
    if user.chars().any(|c| {
        c.is_whitespace()
            || c.is_control()
            || is_forbidden_shell_or_ssh_char(c)
            || !(c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    }) {
        return Err(EdgeError::InvalidConfig(
            "ssh user contains forbidden characters".to_string(),
        ));
    }
    Ok(())
}

fn validate_port(port: u16) -> EdgeResult<()> {
    if port == 0 {
        return Err(EdgeError::InvalidConfig(
            "ssh port must be in range 1..=65535".to_string(),
        ));
    }
    Ok(())
}

fn validate_identity_file(path: &Path) -> EdgeResult<()> {
    let Some(raw) = path.to_str() else {
        return Err(EdgeError::InvalidConfig(
            "ssh identity_file must be valid UTF-8".to_string(),
        ));
    };
    if raw.is_empty() || raw.len() > MAX_IDENTITY_PATH_LEN {
        return Err(EdgeError::InvalidConfig(format!(
            "ssh identity_file must be 1..={MAX_IDENTITY_PATH_LEN} bytes"
        )));
    }
    if raw.starts_with('-') {
        return Err(EdgeError::InvalidConfig(
            "ssh identity_file must not start with '-'".to_string(),
        ));
    }
    if raw.chars().any(|c| c.is_control()) {
        return Err(EdgeError::InvalidConfig(
            "ssh identity_file must not contain control characters".to_string(),
        ));
    }
    Ok(())
}

fn validate_remote_socket_path(path: &str) -> EdgeResult<()> {
    if path.is_empty() || path.len() > MAX_SOCKET_PATH_LEN {
        return Err(EdgeError::InvalidConfig(format!(
            "remote_socket_path must be 1..={MAX_SOCKET_PATH_LEN} bytes"
        )));
    }
    if !path.starts_with('/') || path == "/" {
        return Err(EdgeError::InvalidConfig(
            "remote_socket_path must be a non-root absolute Unix path starting with '/'"
                .to_string(),
        ));
    }
    if path.contains("..") {
        return Err(EdgeError::InvalidConfig(
            "remote_socket_path must not contain '..' traversal segments".to_string(),
        ));
    }
    if path.chars().any(|c| {
        c.is_whitespace()
            || c.is_control()
            || !(c.is_ascii_alphanumeric() || matches!(c, '/' | '.' | '_' | '-'))
    }) {
        return Err(EdgeError::InvalidConfig(
            "remote_socket_path contains forbidden characters".to_string(),
        ));
    }
    Ok(())
}

fn validate_local_socket_path(path: &Path) -> EdgeResult<String> {
    let Some(raw) = path.to_str() else {
        return Err(EdgeError::InvalidConfig(
            "local_socket_path must be valid UTF-8".to_string(),
        ));
    };
    if raw.is_empty() || raw.len() > MAX_SOCKET_PATH_LEN {
        return Err(EdgeError::InvalidConfig(format!(
            "local_socket_path must be 1..={MAX_SOCKET_PATH_LEN} bytes"
        )));
    }
    if raw.starts_with('-') {
        return Err(EdgeError::InvalidConfig(
            "local_socket_path must not start with '-'".to_string(),
        ));
    }
    if raw.contains(':') {
        return Err(EdgeError::InvalidConfig(
            "local_socket_path must not contain ':'".to_string(),
        ));
    }
    if raw.chars().any(|c| c.is_control()) {
        return Err(EdgeError::InvalidConfig(
            "local_socket_path must not contain control characters".to_string(),
        ));
    }
    if path.parent().is_none() {
        return Err(EdgeError::InvalidConfig(
            "local_socket_path must have a parent directory".to_string(),
        ));
    }
    Ok(raw.to_string())
}

fn validate_tags(tags: &[String]) -> EdgeResult<()> {
    if tags.len() > MAX_TAGS_COUNT {
        return Err(EdgeError::InvalidConfig(format!(
            "ssh node tags exceed maximum count ({MAX_TAGS_COUNT})"
        )));
    }
    for tag in tags {
        if tag.is_empty() || tag.len() > MAX_TAG_LEN || tag.chars().any(|c| c.is_control()) {
            return Err(EdgeError::InvalidConfig(
                "ssh node tag must be non-empty and free of control characters".to_string(),
            ));
        }
    }
    Ok(())
}

fn is_forbidden_shell_or_ssh_char(c: char) -> bool {
    matches!(
        c,
        ';' | '|'
            | '&'
            | '$'
            | '('
            | ')'
            | '{'
            | '}'
            | '['
            | ']'
            | '<'
            | '>'
            | '\''
            | '"'
            | '\\'
            | '`'
            | '@'
            | '/'
    )
}

fn format_ssh_destination(target: &SshNodeTarget) -> String {
    match target.user.as_deref() {
        Some(user) => format!("{user}@{}", target.host),
        None => target.host.clone(),
    }
}

fn push_common_hardened_ssh_args(
    args: &mut Vec<String>,
    target: &SshNodeTarget,
    clear_all_forwardings: bool,
) -> EdgeResult<()> {
    args.push("-o".to_string());
    args.push("BatchMode=yes".to_string());
    args.push("-o".to_string());
    args.push("ConnectTimeout=10".to_string());
    args.push("-o".to_string());
    args.push("ServerAliveInterval=15".to_string());
    args.push("-o".to_string());
    args.push("ServerAliveCountMax=3".to_string());
    args.push("-o".to_string());
    args.push("ExitOnForwardFailure=yes".to_string());
    args.push("-o".to_string());
    args.push("ForwardAgent=no".to_string());

    if clear_all_forwardings {
        args.push("-o".to_string());
        args.push("ClearAllForwardings=yes".to_string());
    }

    args.push("-o".to_string());
    args.push(format!(
        "StrictHostKeyChecking={}",
        target.strict_host_key.as_ssh_option_value()
    ));

    args.push("-p".to_string());
    args.push(target.port.to_string());

    if let Some(ref identity_file) = target.identity_file {
        let Some(id_str) = identity_file.to_str() else {
            return Err(EdgeError::InvalidConfig(
                "ssh identity_file must be valid UTF-8".to_string(),
            ));
        };
        args.push("-i".to_string());
        args.push(id_str.to_string());
    }

    Ok(())
}

/// Builds hardened `ssh` arguments for probing a remote `fdbase-node`.
///
/// Always validates `target`, enforces non-interactive security options including
/// `ClearAllForwardings=yes`, separates options from destination with `--`, and passes the
/// fixed constant [`PROBE_REMOTE_COMMAND`] with zero user-input interpolation.
pub fn build_probe_ssh_args(target: &SshNodeTarget) -> EdgeResult<Vec<String>> {
    validate_ssh_target(target)?;

    let mut args = Vec::with_capacity(24);
    push_common_hardened_ssh_args(&mut args, target, true)?;
    args.push("-T".to_string());
    args.push("--".to_string());
    args.push(format_ssh_destination(target));
    args.push(PROBE_REMOTE_COMMAND.to_string());
    Ok(args)
}

/// Builds hardened `ssh` arguments for opening a local-to-remote Unix Domain Socket tunnel
/// (`-N -T -L <local_socket_path>:<remote_socket_path>`).
///
/// Omits `ClearAllForwardings=yes` so the explicit `-L` UDS forward takes effect while keeping
/// all other hardened options (`BatchMode`, timeouts, `ExitOnForwardFailure`, `ForwardAgent=no`,
/// `StrictHostKeyChecking`, and `--` option terminator) enforced.
pub fn build_tunnel_ssh_args(
    target: &SshNodeTarget,
    local_socket_path: &Path,
) -> EdgeResult<Vec<String>> {
    validate_ssh_target(target)?;
    let local_str = validate_local_socket_path(local_socket_path)?;

    let mut args = Vec::with_capacity(24);
    push_common_hardened_ssh_args(&mut args, target, false)?;
    args.push("-N".to_string());
    args.push("-T".to_string());
    args.push("-L".to_string());
    args.push(format!("{local_str}:{}", target.remote_socket_path));
    args.push("--".to_string());
    args.push(format_ssh_destination(target));
    Ok(args)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PersistedSshNodes {
    version: u32,
    nodes: Vec<SshNodeTarget>,
}

/// Thread-safe, atomically persisted registry of SSH remote `fdbase-node` targets stored at
/// `<data_dir>/ssh-nodes.json` with `0600` permissions on Unix.
pub struct SshNodeRegistry {
    file_path: PathBuf,
    entries: RwLock<BTreeMap<String, SshNodeTarget>>,
}

impl SshNodeRegistry {
    /// Opens (or initializes) `<data_dir>/ssh-nodes.json`.
    pub fn open(data_dir: impl AsRef<Path>) -> EdgeResult<Self> {
        let dir = data_dir.as_ref();
        ensure_private_dir(dir)?;
        let file_path = dir.join(SSH_NODES_FILENAME);
        let registry = Self {
            file_path,
            entries: RwLock::new(BTreeMap::new()),
        };
        registry.reload_from_disk()?;
        Ok(registry)
    }

    /// Opens the default `<default_edge_data_dir()>/ssh-nodes.json` registry.
    pub fn open_default() -> EdgeResult<Self> {
        Self::open(default_edge_data_dir())
    }

    /// Returns the backing JSON file path (`<data_dir>/ssh-nodes.json`).
    pub fn store_path(&self) -> &Path {
        &self.file_path
    }

    /// Lists all registered SSH nodes sorted deterministically by `id`.
    pub fn list(&self) -> Vec<SshNodeTarget> {
        match self.entries.read() {
            Ok(guard) => guard.values().cloned().collect(),
            Err(poisoned) => poisoned.into_inner().values().cloned().collect(),
        }
    }

    /// Looks up a registered SSH node by `id`.
    pub fn get(&self, id: &str) -> Option<SshNodeTarget> {
        match self.entries.read() {
            Ok(guard) => guard.get(id).cloned(),
            Err(poisoned) => poisoned.into_inner().get(id).cloned(),
        }
    }

    /// Validates, inserts or updates `target`, and atomically persists the registry.
    pub fn upsert(&self, target: SshNodeTarget) -> EdgeResult<SshNodeTarget> {
        validate_ssh_target(&target)?;

        let mut guard = self.write_lock()?;
        let id = target.id.clone();
        let previous = guard.insert(id.clone(), target.clone());
        if let Err(err) = self.persist_locked(&guard) {
            match previous {
                Some(old) => {
                    guard.insert(id, old);
                }
                None => {
                    guard.remove(&id);
                }
            }
            return Err(err);
        }
        Ok(target)
    }

    /// Removes the node with `id` and atomically persists the registry.
    /// Returns `Ok(true)` if an entry was removed, `Ok(false)` otherwise.
    pub fn remove(&self, id: &str) -> EdgeResult<bool> {
        let mut guard = self.write_lock()?;
        let Some(previous) = guard.remove(id) else {
            return Ok(false);
        };
        if let Err(err) = self.persist_locked(&guard) {
            guard.insert(previous.id.clone(), previous);
            return Err(err);
        }
        Ok(true)
    }

    fn reload_from_disk(&self) -> EdgeResult<()> {
        if !self.file_path.exists() {
            return Ok(());
        }
        let raw = std::fs::read_to_string(&self.file_path)?;
        if raw.trim().is_empty() {
            return Ok(());
        }
        let persisted: PersistedSshNodes = serde_json::from_str(&raw)?;
        let mut guard = self.write_lock()?;
        guard.clear();
        for node in persisted.nodes {
            // Defense-in-depth against externally tampered files: skip invalid targets.
            if validate_ssh_target(&node).is_ok() {
                guard.insert(node.id.clone(), node);
            }
        }
        Ok(())
    }

    fn persist_locked(&self, map: &BTreeMap<String, SshNodeTarget>) -> EdgeResult<()> {
        let payload = PersistedSshNodes {
            version: SSH_NODES_SCHEMA_VERSION,
            nodes: map.values().cloned().collect(),
        };
        let json = serde_json::to_vec_pretty(&payload)?;
        atomic_write_private_file(&self.file_path, &json)
    }

    fn write_lock(
        &self,
    ) -> EdgeResult<std::sync::RwLockWriteGuard<'_, BTreeMap<String, SshNodeTarget>>> {
        self.entries
            .write()
            .map_err(|_| EdgeError::InvalidConfig("ssh node registry lock poisoned".to_string()))
    }
}

/// Async SSH prober and managed UDS tunnel launcher.
#[derive(Debug, Default, Clone)]
pub struct SshNodeManager;

impl SshNodeManager {
    pub const fn new() -> Self {
        Self
    }

    /// Probes a remote `fdbase-node` over SSH within `timeout`, returning OS/arch and whether
    /// `fdbase-node` is installed along with its version and probe latency.
    pub async fn probe_node(
        &self,
        target: &SshNodeTarget,
        ssh_binary_override: Option<&Path>,
        timeout: Duration,
    ) -> EdgeResult<SshNodeProbeResult> {
        let args = build_probe_ssh_args(target)?;
        let ssh_bin = ssh_binary_override.unwrap_or_else(|| Path::new("ssh"));
        let started = Instant::now();

        let mut wrap = build_ssh_command_wrap(ssh_bin, &args, true);
        let mut child = wrap.spawn()?;

        let stdout = child.stdout().take();
        let stderr = child.stderr().take();

        let stdout_task = tokio::spawn(async move { read_bounded_stream(stdout).await });
        let stderr_task = tokio::spawn(async move { read_bounded_stream(stderr).await });

        let wait_outcome = tokio::time::timeout(timeout, child.wait()).await;
        let latency_ms = started.elapsed().as_millis().min(u128::from(u64::MAX)) as u64;

        let status = match wait_outcome {
            Ok(Ok(status)) => status,
            Ok(Err(err)) => {
                terminate_wrapped_child(&mut *child, Duration::from_millis(100)).await;
                stdout_task.abort();
                stderr_task.abort();
                return Ok(SshNodeProbeResult {
                    reachable: false,
                    remote_os: None,
                    remote_arch: None,
                    node_installed: false,
                    node_version: None,
                    latency_ms,
                    error: Some(format!("failed waiting for ssh probe: {err}")),
                });
            }
            Err(_) => {
                terminate_wrapped_child(&mut *child, Duration::from_millis(100)).await;
                stdout_task.abort();
                stderr_task.abort();
                return Ok(SshNodeProbeResult {
                    reachable: false,
                    remote_os: None,
                    remote_arch: None,
                    node_installed: false,
                    node_version: None,
                    latency_ms,
                    error: Some(format!(
                        "ssh probe timed out after {}ms",
                        timeout.as_millis()
                    )),
                });
            }
        };

        let stdout_text = stdout_task.await.unwrap_or_default();
        let stderr_text = stderr_task.await.unwrap_or_default();

        if !status.success() {
            let detail = stderr_text.trim();
            let err_msg = if detail.is_empty() {
                format!("ssh probe failed with status {status}")
            } else {
                format!("ssh probe failed ({status}): {detail}")
            };
            return Ok(SshNodeProbeResult {
                reachable: false,
                remote_os: None,
                remote_arch: None,
                node_installed: false,
                node_version: None,
                latency_ms,
                error: Some(err_msg),
            });
        }

        Ok(parse_probe_stdout(&stdout_text, latency_ms))
    }

    /// Spawns a managed SSH UDS tunnel (`-N -T -L <local_socket_path>:<remote_socket_path>`)
    /// under `process-wrap` supervision so dropping or closing the returned [`SshTunnelHandle`]
    /// cleanly terminates the entire `ssh` process group and removes any stale local socket file.
    pub async fn open_uds_tunnel(
        &self,
        target: &SshNodeTarget,
        local_socket_path: impl AsRef<Path>,
        ssh_binary_override: Option<&Path>,
    ) -> EdgeResult<SshTunnelHandle> {
        let local_path = local_socket_path.as_ref().to_path_buf();
        let args = build_tunnel_ssh_args(target, &local_path)?;

        let parent = local_path.parent().ok_or_else(|| {
            EdgeError::InvalidConfig("local_socket_path must have a parent directory".to_string())
        })?;
        ensure_private_dir_strict(parent)?;
        remove_stale_socket_file(&local_path)?;

        let ssh_bin = ssh_binary_override.unwrap_or_else(|| Path::new("ssh"));
        let mut wrap = build_ssh_command_wrap(ssh_bin, &args, false);
        let child = wrap.spawn()?;
        let pid = child.id();

        Ok(SshTunnelHandle {
            target_id: target.id.clone(),
            local_socket_path: local_path,
            remote_socket_path: target.remote_socket_path.clone(),
            pid,
            child: Some(child),
        })
    }
}

/// Active SSH UDS tunnel handle backed by `process-wrap` (`ProcessGroup` / `JobObject` +
/// `KillOnDrop`).
///
/// Closing via [`Self::close`] or dropping the handle terminates the underlying `ssh` process
/// group and removes the local Unix domain socket file.
pub struct SshTunnelHandle {
    target_id: String,
    local_socket_path: PathBuf,
    remote_socket_path: String,
    pid: Option<u32>,
    child: Option<Box<dyn ChildWrapper>>,
}

impl SshTunnelHandle {
    pub fn target_id(&self) -> &str {
        &self.target_id
    }

    pub fn local_socket_path(&self) -> &Path {
        &self.local_socket_path
    }

    pub fn remote_socket_path(&self) -> &str {
        &self.remote_socket_path
    }

    pub fn pid(&self) -> Option<u32> {
        self.pid
    }

    /// Returns `true` if the underlying `ssh` tunnel process is still running.
    pub fn is_running(&mut self) -> bool {
        let Some(ref mut child) = self.child else {
            return false;
        };
        matches!(child.try_wait(), Ok(None))
    }

    /// Gracefully terminates the SSH tunnel process group and removes the local socket file.
    pub async fn close(mut self) -> EdgeResult<()> {
        if let Some(mut child) = self.child.take() {
            terminate_wrapped_child(&mut *child, Duration::from_millis(200)).await;
        }
        let _ = remove_stale_socket_file(&self.local_socket_path);
        Ok(())
    }
}

impl Drop for SshTunnelHandle {
    fn drop(&mut self) {
        // Drop the `process-wrap` child first so `KillOnDrop` terminates the process group
        // before unlinking the local socket file.
        let _ = self.child.take();
        let _ = remove_stale_socket_file(&self.local_socket_path);
    }
}

fn build_ssh_command_wrap(ssh_bin: &Path, args: &[String], capture_stdout: bool) -> CommandWrap {
    let mut wrap = CommandWrap::with_new(ssh_bin, |cmd| {
        cmd.args(args)
            .stdin(Stdio::null())
            .stdout(if capture_stdout {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stderr(Stdio::piped());
    });

    #[cfg(unix)]
    {
        use process_wrap::tokio::ProcessGroup;
        wrap.wrap(ProcessGroup::leader());
    }

    #[cfg(windows)]
    {
        use process_wrap::tokio::{CreationFlags, JobObject};
        use windows::Win32::System::Threading::CREATE_NO_WINDOW;
        wrap.wrap(CreationFlags(CREATE_NO_WINDOW));
        wrap.wrap(JobObject);
    }

    wrap.wrap(KillOnDrop);
    wrap
}

async fn terminate_wrapped_child(child: &mut dyn ChildWrapper, grace: Duration) {
    #[cfg(unix)]
    {
        let _ = child.signal(libc::SIGTERM);
        let bounded = grace.clamp(Duration::from_millis(50), Duration::from_millis(500));
        if tokio::time::timeout(bounded, child.wait()).await.is_ok() {
            return;
        }
    }
    #[cfg(not(unix))]
    let _ = grace;

    let _ = std::pin::Pin::from(child.kill()).await;
    let _ = tokio::time::timeout(Duration::from_millis(400), child.wait()).await;
}

async fn read_bounded_stream<R>(stream: Option<R>) -> String
where
    R: tokio::io::AsyncRead + Unpin,
{
    let Some(mut reader) = stream else {
        return String::new();
    };
    let mut out = Vec::new();
    let mut chunk = [0u8; 2048];
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if out.len() < MAX_PROBE_CAPTURE_BYTES {
                    let take = n.min(MAX_PROBE_CAPTURE_BYTES - out.len());
                    out.extend_from_slice(&chunk[..take]);
                }
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_probe_stdout(stdout: &str, latency_ms: u64) -> SshNodeProbeResult {
    let mut lines = stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty());

    let (remote_os, remote_arch) = match lines.next() {
        Some(uname_line) => {
            let mut parts = uname_line.split_whitespace();
            let os = parts.next().map(str::to_string);
            let arch = parts.next().map(str::to_string);
            (os, arch)
        }
        None => (None, None),
    };

    let (node_installed, node_version) = match lines.next() {
        None => (false, None),
        Some(line) if line == PROBE_MISSING_SENTINEL => (false, None),
        Some(line) => {
            let version = line
                .strip_prefix("fdbase-node ")
                .map(str::trim)
                .filter(|v| !v.is_empty())
                .unwrap_or(line)
                .to_string();
            (true, Some(version))
        }
    };

    SshNodeProbeResult {
        reachable: true,
        remote_os,
        remote_arch,
        node_installed,
        node_version,
        latency_ms,
        error: None,
    }
}

fn ensure_private_dir(dir: &Path) -> EdgeResult<()> {
    let existed = dir.exists();
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    if !existed {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    #[cfg(not(unix))]
    let _ = existed;
    Ok(())
}

fn ensure_private_dir_strict(dir: &Path) -> EdgeResult<()> {
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn remove_stale_socket_file(path: &Path) -> EdgeResult<()> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.is_dir() {
                return Err(EdgeError::InvalidConfig(format!(
                    "local_socket_path points to a directory: {}",
                    path.display()
                )));
            }
            std::fs::remove_file(path)?;
            Ok(())
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(EdgeError::Io(err)),
    }
}

fn atomic_write_private_file(target: &Path, bytes: &[u8]) -> EdgeResult<()> {
    let parent = target.parent().ok_or_else(|| {
        EdgeError::InvalidConfig(format!(
            "ssh registry path has no parent: {}",
            target.display()
        ))
    })?;
    ensure_private_dir(parent)?;

    let file_name = target
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or(SSH_NODES_FILENAME);
    let tmp_path = parent.join(format!(".{file_name}.tmp.{}", Uuid::new_v4().simple()));

    let write_result = (|| -> EdgeResult<()> {
        #[cfg(unix)]
        let mut file = {
            use std::os::unix::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp_path)?
        };
        #[cfg(not(unix))]
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;

        file.write_all(bytes)?;
        file.sync_all()?;

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o600))?;
        }
        drop(file);
        std::fs::rename(&tmp_path, target)?;
        Ok(())
    })();

    if write_result.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
    }
    write_result
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn sample_target() -> SshNodeTarget {
        SshNodeTarget {
            id: "dev-box-01".to_string(),
            label: "Remote Dev Box".to_string(),
            host: "dev.example.internal".to_string(),
            port: 2222,
            user: Some("builder".to_string()),
            identity_file: Some(PathBuf::from("/etc/fdbase/id_ed25519")),
            remote_socket_path: "/run/fdbase/node.sock".to_string(),
            strict_host_key: SshHostKeyPolicy::Strict,
            tags: vec!["linux".to_string(), "gpu".to_string()],
        }
    }

    #[test]
    fn validate_ssh_target_accepts_valid_targets_and_ipv6() {
        let valid = sample_target();
        assert!(validate_ssh_target(&valid).is_ok());

        let mut ipv6 = sample_target();
        ipv6.host = "2001:db8::42".to_string();
        ipv6.user = None;
        ipv6.identity_file = None;
        ipv6.port = DEFAULT_SSH_PORT;
        ipv6.strict_host_key = SshHostKeyPolicy::AcceptNew;
        assert!(validate_ssh_target(&ipv6).is_ok());
    }

    #[test]
    fn validate_ssh_target_rejects_option_and_shell_injection_payloads() {
        // Leading `-` option injection in host
        let mut t = sample_target();
        t.host = "-oProxyCommand=sh".to_string();
        assert!(validate_ssh_target(&t).is_err());

        // Shell metacharacters in host
        for bad_host in [
            "host;id",
            "host$(whoami)",
            "host`id`",
            "host|cat",
            "host&bg",
            "host name",
            "host\nProxyCommand=id",
            "user@host",
            "host/path",
            "host'quote",
            "host\"quote",
            "host\\slash",
            "",
        ] {
            let mut h = sample_target();
            h.host = bad_host.to_string();
            assert!(
                validate_ssh_target(&h).is_err(),
                "expected host '{bad_host}' to be rejected"
            );
        }

        // Option/shell injection in user
        for bad_user in [
            "-oProxyCommand=id",
            "alice;id",
            "$(whoami)",
            "alice\nbob",
            "alice@bob",
            "alice/bob",
            "",
        ] {
            let mut u = sample_target();
            u.user = Some(bad_user.to_string());
            assert!(
                validate_ssh_target(&u).is_err(),
                "expected user '{bad_user}' to be rejected"
            );
        }

        // Invalid ports
        let mut p = sample_target();
        p.port = 0;
        assert!(validate_ssh_target(&p).is_err());

        // Invalid ids
        for bad_id in ["", "-leading-dash", ".dot", "bad id", "bad/id", "bad;id"] {
            let mut i = sample_target();
            i.id = bad_id.to_string();
            assert!(
                validate_ssh_target(&i).is_err(),
                "expected id '{bad_id}' to be rejected"
            );
        }
        let mut long_id = sample_target();
        long_id.id = "a".repeat(65);
        assert!(validate_ssh_target(&long_id).is_err());

        // Invalid remote_socket_path (relative, traversal, shell chars, spaces, newlines, colon)
        for bad_sock in [
            "relative/node.sock",
            "/",
            "/run/../etc/passwd",
            "/run/fdbase/..node.sock",
            "/run/fdbase/node;id.sock",
            "/run/fdbase/$(whoami).sock",
            "/run/fdbase/node name.sock",
            "/run/fdbase/node\n.sock",
            "/run/fdbase/node'x.sock",
            "/run/fdbase/node:8080.sock",
        ] {
            let mut s = sample_target();
            s.remote_socket_path = bad_sock.to_string();
            assert!(
                validate_ssh_target(&s).is_err(),
                "expected remote_socket_path '{bad_sock}' to be rejected"
            );
        }

        // Invalid identity_file
        for bad_id_file in ["-oProxyCommand=id", "/tmp/key\nInjected", ""] {
            let mut f = sample_target();
            f.identity_file = Some(PathBuf::from(bad_id_file));
            assert!(
                validate_ssh_target(&f).is_err(),
                "expected identity_file '{bad_id_file}' to be rejected"
            );
        }
    }

    #[test]
    fn build_probe_ssh_args_enforces_exact_hardening_flags() {
        let target = sample_target();
        let args = build_probe_ssh_args(&target).unwrap();
        assert_eq!(
            args,
            vec![
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=10",
                "-o",
                "ServerAliveInterval=15",
                "-o",
                "ServerAliveCountMax=3",
                "-o",
                "ExitOnForwardFailure=yes",
                "-o",
                "ForwardAgent=no",
                "-o",
                "ClearAllForwardings=yes",
                "-o",
                "StrictHostKeyChecking=yes",
                "-p",
                "2222",
                "-i",
                "/etc/fdbase/id_ed25519",
                "-T",
                "--",
                "builder@dev.example.internal",
                PROBE_REMOTE_COMMAND,
            ]
        );

        let mut accept_new = sample_target();
        accept_new.user = None;
        accept_new.identity_file = None;
        accept_new.strict_host_key = SshHostKeyPolicy::AcceptNew;
        let args2 = build_probe_ssh_args(&accept_new).unwrap();
        assert!(args2.contains(&"StrictHostKeyChecking=accept-new".to_string()));
        assert!(!args2.contains(&"-i".to_string()));
        assert_eq!(args2[args2.len() - 3], "--");
        assert_eq!(args2[args2.len() - 2], "dev.example.internal");
        assert_eq!(args2[args2.len() - 1], PROBE_REMOTE_COMMAND);
    }

    #[test]
    fn build_tunnel_ssh_args_enforces_hardening_flags_and_uds_forwarding() {
        let target = sample_target();
        let local_sock = Path::new("/tmp/fdbase-tunnels/dev-box-01.sock");
        let args = build_tunnel_ssh_args(&target, local_sock).unwrap();

        assert_eq!(
            args,
            vec![
                "-o",
                "BatchMode=yes",
                "-o",
                "ConnectTimeout=10",
                "-o",
                "ServerAliveInterval=15",
                "-o",
                "ServerAliveCountMax=3",
                "-o",
                "ExitOnForwardFailure=yes",
                "-o",
                "ForwardAgent=no",
                "-o",
                "StrictHostKeyChecking=yes",
                "-p",
                "2222",
                "-i",
                "/etc/fdbase/id_ed25519",
                "-N",
                "-T",
                "-L",
                "/tmp/fdbase-tunnels/dev-box-01.sock:/run/fdbase/node.sock",
                "--",
                "builder@dev.example.internal",
            ]
        );
        // Must NOT pass ClearAllForwardings=yes on tunnel so explicit `-L` takes effect.
        assert!(!args.contains(&"ClearAllForwardings=yes".to_string()));

        // Rejects colon in local socket path (would break `-L` spec).
        assert!(build_tunnel_ssh_args(&target, Path::new("/tmp/bad:path.sock")).is_err());
    }

    #[test]
    fn registry_persists_atomically_with_0600_mode_reloads_and_removes() {
        let dir = tempdir().unwrap();
        let registry = SshNodeRegistry::open(dir.path()).unwrap();
        assert!(registry.list().is_empty());

        let t1 = sample_target();
        let mut t2 = sample_target();
        t2.id = "alpha-node".to_string();
        t2.label = "Alpha Node".to_string();
        t2.strict_host_key = SshHostKeyPolicy::AcceptNew;

        registry.upsert(t1.clone()).unwrap();
        registry.upsert(t2.clone()).unwrap();

        assert_eq!(registry.list().len(), 2);
        // Sorted deterministically by id
        assert_eq!(registry.list()[0].id, "alpha-node");
        assert_eq!(registry.list()[1].id, "dev-box-01");
        assert_eq!(registry.get("dev-box-01"), Some(t1.clone()));
        assert_eq!(registry.get("nonexistent"), None);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(registry.store_path())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600, "ssh-nodes.json must have 0600 permissions");
        }

        // Reload fresh instance from disk
        let reloaded = SshNodeRegistry::open(dir.path()).unwrap();
        assert_eq!(reloaded.list().len(), 2);
        assert_eq!(reloaded.get("alpha-node"), Some(t2));
        assert_eq!(reloaded.get("dev-box-01"), Some(t1));

        // Remove existing and nonexistent entries
        assert!(reloaded.remove("dev-box-01").unwrap());
        assert!(!reloaded.remove("dev-box-01").unwrap());
        assert_eq!(reloaded.list().len(), 1);

        let reloaded_after = SshNodeRegistry::open(dir.path()).unwrap();
        assert_eq!(reloaded_after.list().len(), 1);
        assert_eq!(reloaded_after.get("dev-box-01"), None);
    }

    #[cfg(unix)]
    fn write_executable_script(dir: &Path, name: &str, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = dir.join(name);
        std::fs::write(&path, body).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn probe_node_parses_installed_and_missing_outputs_via_mock_ssh() {
        let dir = tempdir().unwrap();
        let manager = SshNodeManager::new();
        let target = sample_target();

        let installed_script = write_executable_script(
            dir.path(),
            "mock-ssh-installed.sh",
            "#!/bin/sh\necho 'Darwin arm64'\necho 'fdbase-node 0.3.0'\n",
        );
        let res = manager
            .probe_node(&target, Some(&installed_script), Duration::from_secs(5))
            .await
            .unwrap();
        assert!(res.reachable);
        assert_eq!(res.remote_os.as_deref(), Some("Darwin"));
        assert_eq!(res.remote_arch.as_deref(), Some("arm64"));
        assert!(res.node_installed);
        assert_eq!(res.node_version.as_deref(), Some("0.3.0"));
        assert!(res.error.is_none());

        let missing_script = write_executable_script(
            dir.path(),
            "mock-ssh-missing.sh",
            "#!/bin/sh\necho 'Linux x86_64'\necho '__MISSING__'\n",
        );
        let res_missing = manager
            .probe_node(&target, Some(&missing_script), Duration::from_secs(5))
            .await
            .unwrap();
        assert!(res_missing.reachable);
        assert_eq!(res_missing.remote_os.as_deref(), Some("Linux"));
        assert_eq!(res_missing.remote_arch.as_deref(), Some("x86_64"));
        assert!(!res_missing.node_installed);
        assert_eq!(res_missing.node_version, None);
        assert!(res_missing.error.is_none());

        let failing_script = write_executable_script(
            dir.path(),
            "mock-ssh-fail.sh",
            "#!/bin/sh\necho 'Permission denied (publickey).' >&2\nexit 255\n",
        );
        let res_fail = manager
            .probe_node(&target, Some(&failing_script), Duration::from_secs(5))
            .await
            .unwrap();
        assert!(!res_fail.reachable);
        assert!(!res_fail.node_installed);
        assert!(
            res_fail
                .error
                .as_deref()
                .unwrap_or_default()
                .contains("Permission denied")
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn open_uds_tunnel_prepares_0700_dir_and_cleans_up_process_and_socket_on_drop() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempdir().unwrap();
        let tunnel_dir = dir.path().join("tunnels");
        let local_sock = tunnel_dir.join("dev-box-01.sock");
        let pid_file = dir.path().join("tunnel.pid");

        let mock_ssh = write_executable_script(
            dir.path(),
            "mock-ssh-tunnel.sh",
            &format!(
                "#!/bin/sh\ntouch '{}'\necho $$ > '{}'\nsleep 30\n",
                local_sock.display(),
                pid_file.display()
            ),
        );

        let manager = SshNodeManager::new();
        let target = sample_target();
        let mut handle = manager
            .open_uds_tunnel(&target, &local_sock, Some(&mock_ssh))
            .await
            .unwrap();

        let dir_mode = std::fs::metadata(&tunnel_dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(dir_mode, 0o700, "tunnel parent dir must have 0700 mode");
        assert!(handle.is_running());

        // Wait for mock ssh to create the placeholder socket file and record its PID.
        let mut child_pid: Option<i32> = None;
        for _ in 0..50 {
            if local_sock.exists()
                && let Ok(txt) = std::fs::read_to_string(&pid_file)
                && let Ok(p) = txt.trim().parse::<i32>()
            {
                child_pid = Some(p);
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let pid = child_pid.expect("mock ssh tunnel should have started");
        assert!(local_sock.exists());

        // Dropping the handle must kill the process group and remove the stale socket file.
        drop(handle);
        tokio::time::sleep(Duration::from_millis(120)).await;

        assert!(
            !local_sock.exists(),
            "stale local socket file should be removed on drop"
        );
        let alive = unsafe { libc::kill(pid, 0) } == 0;
        assert!(!alive, "tunnel ssh process {pid} should be terminated");
    }
}

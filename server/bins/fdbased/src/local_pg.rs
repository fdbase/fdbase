//! Managed portable PostgreSQL 17 lifecycle for `fdbase local` zero-config mode.

use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use fdbase_platform::db::DbPool;
use fdbase_proto::AppError;
use sha2::{Digest, Sha256};
use tokio::process::{Child, Command as TokioCommand};

const LOCAL_LOCK_FILENAME: &str = ".fdbase-local.lock";
const PGDATA_DIRNAME: &str = "pgdata";
const PGSOCK_DIRNAME: &str = "pgsock";
const MAX_UNIX_SOCKET_DIR_BYTES: usize = 90;
const PG_READY_TIMEOUT: Duration = Duration::from_secs(30);
const PG_FAST_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(8);

/// Minimal low-memory desktop PostgreSQL 17 configuration written to `postgresql.auto.conf`.
const DESKTOP_PG_AUTO_CONF: &str = "\
# Managed by fdbase local (minimal desktop low-memory profile)
shared_buffers = '16MB'
work_mem = '2MB'
maintenance_work_mem = '16MB'
max_connections = 20
jit = off
wal_level = minimal
max_wal_senders = 0
logging_collector = off
bgwriter_delay = 1000ms
fsync = on
full_page_writes = on
synchronous_commit = on
";

/// Exclusive lock file guard for `<data_dir>/.fdbase-local.lock`.
struct LocalLockGuard {
    path: PathBuf,
    _file: File,
}

impl Drop for LocalLockGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

/// Foreground-managed portable PostgreSQL 17 instance bound to private UDS (Unix) or loopback TCP (Windows).
pub struct ManagedPg {
    child: Option<Child>,
    database_url: String,
    _lock_guard: LocalLockGuard,
}

impl ManagedPg {
    /// Returns the PostgreSQL connection URL for the `fdbase` database.
    #[must_use]
    pub fn database_url(&self) -> &str {
        &self.database_url
    }

    /// Initializes (if needed) and starts a foreground-managed PostgreSQL 17 instance inside `data_dir`.
    pub async fn start(data_dir: &Path, pg_bin_dir: Option<&Path>) -> Result<Self, AppError> {
        fs::create_dir_all(data_dir).map_err(|err| {
            AppError::Config(format!(
                "failed creating local data directory '{}': {err}",
                data_dir.display()
            ))
        })?;

        let lock_file = acquire_exclusive_lock(data_dir)?;
        let bin_dir = resolve_pg_bin_dir(pg_bin_dir)?;
        let pgdata = data_dir.join(PGDATA_DIRNAME);

        // Safety state machine: never delete a live postmaster.pid.
        cleanup_stale_postmaster_pid(&pgdata)?;

        let pg_user = resolve_pg_username();
        if !pgdata.join("PG_VERSION").is_file() {
            run_initdb(&bin_dir, &pgdata, &pg_user)?;
        }

        write_desktop_pg_config(&pgdata)?;

        #[cfg(unix)]
        let (mut child, admin_url, database_url, sock_dir_for_ready) = {
            let sock_dir = prepare_private_socket_dir(data_dir)?;
            write_pg_hba_unix(&pgdata)?;

            let postgres_bin = bin_dir.join(exe_name("postgres"));
            let mut cmd = TokioCommand::new(&postgres_bin);
            cmd.arg("-D")
                .arg(&pgdata)
                .arg("-c")
                .arg("listen_addresses=")
                .arg("-c")
                .arg(format!("unix_socket_directories={}", sock_dir.display()))
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::inherit());

            let child = cmd.spawn().map_err(|err| {
                AppError::Internal(format!(
                    "failed spawning postgres '{}': {err}",
                    postgres_bin.display()
                ))
            })?;

            let encoded_sock = percent_encode_query_value(&sock_dir.to_string_lossy());
            let encoded_user = percent_encode_query_value(&pg_user);
            let admin_url =
                format!("postgres://{encoded_user}@localhost/postgres?host={encoded_sock}");
            let app_url = format!("postgres://{encoded_user}@localhost/fdbase?host={encoded_sock}");
            (child, admin_url, app_url, Some(sock_dir))
        };

        #[cfg(not(unix))]
        let (mut child, admin_url, database_url, sock_dir_for_ready) = {
            let port = pick_free_loopback_port()?;
            write_pg_hba_windows(&pgdata)?;

            let postgres_bin = bin_dir.join(exe_name("postgres"));
            let mut cmd = TokioCommand::new(&postgres_bin);
            cmd.arg("-D")
                .arg(&pgdata)
                .arg("-c")
                .arg("listen_addresses=127.0.0.1")
                .arg("-p")
                .arg(port.to_string())
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::inherit());

            let child = cmd.spawn().map_err(|err| {
                AppError::Internal(format!(
                    "failed spawning postgres '{}': {err}",
                    postgres_bin.display()
                ))
            })?;

            let encoded_user = percent_encode_query_value(&pg_user);
            let admin_url = format!("postgres://{encoded_user}@127.0.0.1:{port}/postgres");
            let app_url = format!("postgres://{encoded_user}@127.0.0.1:{port}/fdbase");
            (child, admin_url, app_url, None::<PathBuf>)
        };

        if let Err(err) = wait_for_pg_ready(
            &mut child,
            &bin_dir,
            sock_dir_for_ready.as_deref(),
            &pg_user,
            &admin_url,
        )
        .await
        {
            graceful_stop_child(&mut child).await;
            return Err(err);
        }

        if let Err(err) = ensure_fdbase_database(&admin_url).await {
            graceful_stop_child(&mut child).await;
            return Err(err);
        }

        tracing::info!(
            pg_bin_dir = %bin_dir.display(),
            pgdata = %pgdata.display(),
            "managed portable PostgreSQL 17 ready"
        );

        Ok(Self {
            child: Some(child),
            database_url,
            _lock_guard: lock_file,
        })
    }

    /// Performs PostgreSQL Fast Shutdown (`SIGINT` on Unix, matching `pg_ctl -m fast stop`,
    /// bounded by 8s) so active/idle pool connections never stall shutdown and WAL flushes cleanly.
    pub async fn shutdown(mut self) {
        if let Some(mut child) = self.child.take() {
            graceful_stop_child(&mut child).await;
        }
    }
}

impl Drop for ManagedPg {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            #[cfg(unix)]
            if let Some(pid) = child.id() {
                let _ = send_unix_signal(pid, "-INT");
                return;
            }
            let _ = child.start_kill();
        }
    }
}

fn acquire_exclusive_lock(data_dir: &Path) -> Result<LocalLockGuard, AppError> {
    let lock_path = data_dir.join(LOCAL_LOCK_FILENAME);

    for attempt in 0..2 {
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&lock_path)
        {
            Ok(mut file) => {
                let _ = writeln!(file, "{}", std::process::id());
                let _ = file.flush();
                return Ok(LocalLockGuard {
                    path: lock_path,
                    _file: file,
                });
            }
            Err(err) if err.kind() == ErrorKind::AlreadyExists && attempt == 0 => {
                let existing_pid = fs::read_to_string(&lock_path)
                    .ok()
                    .and_then(|s| s.lines().next().and_then(|l| l.trim().parse::<u32>().ok()));
                if let Some(pid) = existing_pid
                    && is_live_fdbase_process(pid)
                {
                    return Err(AppError::Conflict(format!(
                        "another `fdbase local` instance (pid={pid}) already holds lock '{}'",
                        lock_path.display()
                    )));
                }
                // Stale lock from a previously terminated process (or recycled PID); remove and retry once.
                let _ = fs::remove_file(&lock_path);
            }
            Err(err) if err.kind() == ErrorKind::AlreadyExists => {
                return Err(AppError::Conflict(format!(
                    "another `fdbase local` instance already holds lock '{}'",
                    lock_path.display()
                )));
            }
            Err(err) => {
                return Err(AppError::Config(format!(
                    "failed creating local lock file '{}': {err}",
                    lock_path.display()
                )));
            }
        }
    }

    Err(AppError::Conflict(format!(
        "another `fdbase local` instance already holds lock '{}'",
        lock_path.display()
    )))
}

/// Resolves the PostgreSQL 17 `bin/` directory in priority order:
/// 1. `--pg-bin-dir`
/// 2. `FDBASE_PG_BIN_DIR`
/// 3. Relative to current executable: `../Resources/pg17/bin` (macOS `.app`), then `../pg17/bin`
/// 4. Homebrew / system paths and `PATH`
pub fn resolve_pg_bin_dir(explicit: Option<&Path>) -> Result<PathBuf, AppError> {
    let exe_path = env::current_exe().ok();
    resolve_pg_bin_dir_with(
        explicit,
        env::var("FDBASE_PG_BIN_DIR").ok().as_deref(),
        exe_path.as_deref(),
        env::var_os("PATH").as_deref(),
    )
}

fn resolve_pg_bin_dir_with(
    explicit: Option<&Path>,
    env_dir: Option<&str>,
    current_exe: Option<&Path>,
    path_env: Option<&std::ffi::OsStr>,
) -> Result<PathBuf, AppError> {
    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Some(dir) = explicit {
        if has_pg_binaries(dir) {
            return Ok(dir.to_path_buf());
        }
        return Err(AppError::Config(format!(
            "--pg-bin-dir '{}' does not contain postgres and initdb binaries",
            dir.display()
        )));
    }

    if let Some(raw) = env_dir.map(str::trim).filter(|s| !s.is_empty()) {
        let dir = PathBuf::from(raw);
        if has_pg_binaries(&dir) {
            return Ok(dir);
        }
        candidates.push(dir);
    }

    if let Some(exe) = current_exe
        && let Some(exe_dir) = exe.parent()
    {
        candidates.push(exe_dir.join("../Resources/pg17/bin"));
        candidates.push(exe_dir.join("../pg17/bin"));
    }

    #[cfg(unix)]
    {
        candidates.push(PathBuf::from("/opt/homebrew/opt/postgresql@17/bin"));
        candidates.push(PathBuf::from("/usr/local/opt/postgresql@17/bin"));
        candidates.push(PathBuf::from("/opt/homebrew/bin"));
        candidates.push(PathBuf::from("/usr/local/bin"));
        candidates.push(PathBuf::from("/usr/lib/postgresql/17/bin"));
    }

    if let Some(raw_path) = path_env {
        candidates.extend(env::split_paths(raw_path));
    }

    for candidate in candidates {
        if has_pg_binaries(&candidate) {
            return Ok(candidate);
        }
    }

    Err(AppError::Config(
        "could not locate PostgreSQL 17 binaries (postgres, initdb); pass --pg-bin-dir or set FDBASE_PG_BIN_DIR".into(),
    ))
}

fn has_pg_binaries(dir: &Path) -> bool {
    dir.join(exe_name("postgres")).is_file() && dir.join(exe_name("initdb")).is_file()
}

fn exe_name(base: &str) -> String {
    #[cfg(windows)]
    {
        format!("{base}.exe")
    }
    #[cfg(not(windows))]
    {
        base.to_string()
    }
}

/// Inspects `pgdata/postmaster.pid` (invoked ONLY AFTER `acquire_exclusive_lock` proved no live
/// `fdbase local` owns this `data_dir`).
///
/// - If the recorded PID is dead or not a `postgres` process: removes the stale `postmaster.pid`.
/// - If the recorded PID is an orphaned `postgres` belonging specifically to THIS `pgdata`
///   (e.g. left behind after `kill -9` on `fdbase local` or power loss): sends PostgreSQL Fast
///   Shutdown (`SIGINT`) and waits up to 5s for clean WAL flush/exit before escalating to `SIGKILL`
///   and removing any leftover `postmaster.pid`.
/// - If the recorded PID belongs to an unrelated `postgres` on a different `pgdata`: refuses safely.
pub(crate) fn cleanup_stale_postmaster_pid(pgdata: &Path) -> Result<(), AppError> {
    let pid_file = pgdata.join("postmaster.pid");
    if !pid_file.is_file() {
        return Ok(());
    }

    let content = fs::read_to_string(&pid_file).map_err(|err| {
        AppError::Internal(format!("failed reading '{}': {err}", pid_file.display()))
    })?;

    let first_line = content.lines().next().unwrap_or("").trim();
    if let Ok(pid) = first_line.parse::<u32>()
        && is_live_postgres_process(pid)
    {
        if is_postgres_process_for_pgdata(pid, pgdata) {
            tracing::warn!(
                pid,
                pgdata = %pgdata.display(),
                "terminating orphaned postgres process from crashed fdbase local via SIGINT fast shutdown"
            );
            #[cfg(unix)]
            {
                let _ = send_unix_signal(pid, "-INT");
                let deadline = Instant::now() + Duration::from_secs(5);
                while Instant::now() < deadline && is_process_alive(pid) {
                    std::thread::sleep(Duration::from_millis(50));
                }
                if is_process_alive(pid) {
                    let _ = send_unix_signal(pid, "-KILL");
                    let kill_deadline = Instant::now() + Duration::from_secs(2);
                    while Instant::now() < kill_deadline && is_process_alive(pid) {
                        std::thread::sleep(Duration::from_millis(50));
                    }
                }
            }
            if is_live_postgres_process(pid) {
                return Err(AppError::Conflict(format!(
                    "orphaned postgres process (pid={pid}) in '{}' could not be terminated",
                    pgdata.display()
                )));
            }
        } else {
            return Err(AppError::Conflict(format!(
                "live postgres process (pid={pid}) is already using '{}'; refusing to remove postmaster.pid",
                pgdata.display()
            )));
        }
    }

    if pid_file.is_file() {
        tracing::warn!(
            path = %pid_file.display(),
            recorded_pid = %first_line,
            "removing stale postmaster.pid after confirming process is no longer alive"
        );
        fs::remove_file(&pid_file).map_err(|err| {
            AppError::Internal(format!(
                "failed removing stale '{}': {err}",
                pid_file.display()
            ))
        })?;
    }
    Ok(())
}

fn is_postgres_process_for_pgdata(pid: u32, pgdata: &Path) -> bool {
    #[cfg(unix)]
    {
        let output = match std::process::Command::new("ps")
            .args(["-p", &pid.to_string(), "-o", "args="])
            .stdin(Stdio::null())
            .output()
        {
            Ok(o) if o.status.success() => o,
            _ => return false,
        };
        let args = String::from_utf8_lossy(&output.stdout);
        let raw = pgdata.to_string_lossy();
        if args.contains(raw.as_ref()) {
            return true;
        }
        if let Ok(canon) = fs::canonicalize(pgdata)
            && args.contains(canon.to_string_lossy().as_ref())
        {
            return true;
        }
        false
    }
    #[cfg(not(unix))]
    {
        let _ = (pid, pgdata);
        false
    }
}

/// Returns `true` if `pid` is alive on the host OS.
pub(crate) fn is_process_alive(pid: u32) -> bool {
    #[cfg(unix)]
    {
        send_unix_signal(pid, "-0")
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        false
    }
}

fn is_live_postgres_process(pid: u32) -> bool {
    if !is_process_alive(pid) {
        return false;
    }

    #[cfg(unix)]
    {
        process_comm_matches(pid, &["postgres", "postmaster"]).unwrap_or(false)
    }

    #[cfg(not(unix))]
    {
        false
    }
}

fn is_live_fdbase_process(pid: u32) -> bool {
    if !is_process_alive(pid) {
        return false;
    }
    if pid == std::process::id() {
        return true;
    }

    #[cfg(unix)]
    {
        // Conservative on `ps` errors: assume live to avoid breaking an active lock.
        process_comm_matches(pid, &["fdbase"]).unwrap_or(true)
    }

    #[cfg(not(unix))]
    {
        true
    }
}

#[cfg(unix)]
fn process_comm_matches(pid: u32, needles: &[&str]) -> Option<bool> {
    let output = std::process::Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "comm="])
        .stdin(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let comm = String::from_utf8_lossy(&output.stdout).to_ascii_lowercase();
    Some(needles.iter().any(|needle| comm.contains(needle)))
}

#[cfg(unix)]
fn send_unix_signal(pid: u32, signal_flag: &str) -> bool {
    std::process::Command::new("kill")
        .args([signal_flag, &pid.to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}

fn resolve_pg_username() -> String {
    #[cfg(unix)]
    {
        if let Ok(user) = env::var("USER") {
            let trimmed = user.trim();
            if !trimmed.is_empty() {
                return trimmed.to_string();
            }
        }
        if let Ok(out) = std::process::Command::new("id").arg("-un").output()
            && out.status.success()
        {
            let name = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !name.is_empty() {
                return name;
            }
        }
        "fdbase".to_string()
    }
    #[cfg(not(unix))]
    {
        "fdbase".to_string()
    }
}

fn run_initdb(bin_dir: &Path, pgdata: &Path, pg_user: &str) -> Result<(), AppError> {
    let initdb_bin = bin_dir.join(exe_name("initdb"));
    let output = std::process::Command::new(&initdb_bin)
        .arg("-D")
        .arg(pgdata)
        .arg(format!("--username={pg_user}"))
        .arg("--encoding=UTF8")
        .arg("--locale-provider=builtin")
        .arg("--builtin-locale=C.UTF-8")
        .arg("--data-checksums")
        .output()
        .map_err(|err| {
            AppError::Internal(format!(
                "failed executing initdb '{}': {err}",
                initdb_bin.display()
            ))
        })?;

    if output.status.success() {
        return Ok(());
    }

    let stderr = String::from_utf8_lossy(&output.stderr);
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("locale-provider")
        || lower.contains("builtin-locale")
        || lower.contains("unrecognized option")
        || lower.contains("invalid option")
    {
        tracing::warn!(
            "initdb does not support --locale-provider=builtin; falling back to --locale=C"
        );
        if pgdata.exists() {
            let _ = fs::remove_dir_all(pgdata);
        }
        let fallback = std::process::Command::new(&initdb_bin)
            .arg("-D")
            .arg(pgdata)
            .arg(format!("--username={pg_user}"))
            .arg("--encoding=UTF8")
            .arg("--locale=C")
            .arg("--data-checksums")
            .output()
            .map_err(|err| {
                AppError::Internal(format!(
                    "failed executing fallback initdb '{}': {err}",
                    initdb_bin.display()
                ))
            })?;
        if fallback.status.success() {
            return Ok(());
        }
        let fallback_err = String::from_utf8_lossy(&fallback.stderr);
        return Err(AppError::Internal(format!(
            "initdb fallback failed: {}",
            fallback_err.trim()
        )));
    }

    Err(AppError::Internal(format!(
        "initdb failed: {}",
        stderr.trim()
    )))
}

fn write_desktop_pg_config(pgdata: &Path) -> Result<(), AppError> {
    let conf_path = pgdata.join("postgresql.auto.conf");
    fs::write(&conf_path, DESKTOP_PG_AUTO_CONF).map_err(|err| {
        AppError::Internal(format!("failed writing '{}': {err}", conf_path.display()))
    })
}

#[cfg(unix)]
fn write_pg_hba_unix(pgdata: &Path) -> Result<(), AppError> {
    let hba_path = pgdata.join("pg_hba.conf");
    let content = "# Managed by fdbase local (0700 private UDS + kernel UID peer isolation)\nlocal all all peer\n";
    fs::write(&hba_path, content).map_err(|err| {
        AppError::Internal(format!("failed writing '{}': {err}", hba_path.display()))
    })
}

#[cfg(not(unix))]
fn write_pg_hba_windows(pgdata: &Path) -> Result<(), AppError> {
    let hba_path = pgdata.join("pg_hba.conf");
    let content = "# Managed by fdbase local (loopback-only)\nhost all all 127.0.0.1/32 trust\n";
    fs::write(&hba_path, content).map_err(|err| {
        AppError::Internal(format!("failed writing '{}': {err}", hba_path.display()))
    })
}

#[cfg(unix)]
fn prepare_private_socket_dir(data_dir: &Path) -> Result<PathBuf, AppError> {
    use std::os::unix::fs::PermissionsExt;

    let sock_dir = compute_socket_dir(data_dir);
    fs::create_dir_all(&sock_dir).map_err(|err| {
        AppError::Internal(format!(
            "failed creating postgres socket dir '{}': {err}",
            sock_dir.display()
        ))
    })?;
    fs::set_permissions(&sock_dir, fs::Permissions::from_mode(0o700)).map_err(|err| {
        AppError::Internal(format!(
            "failed setting 0700 permissions on '{}': {err}",
            sock_dir.display()
        ))
    })?;
    cleanup_stale_pg_sockets(&sock_dir);
    Ok(sock_dir)
}

#[cfg(unix)]
fn cleanup_stale_pg_sockets(sock_dir: &Path) {
    let Ok(entries) = fs::read_dir(sock_dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if name_str.starts_with(".s.PGSQL.") {
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// Computes the private Unix domain socket directory for PostgreSQL, falling back to
/// `$TMPDIR/fdbase-pg-<hash>` when `<data_dir>/pgsock` exceeds 90 bytes (`sun_path` safety).
pub(crate) fn compute_socket_dir(data_dir: &Path) -> PathBuf {
    let candidate = data_dir.join(PGSOCK_DIRNAME);
    if candidate.as_os_str().len() <= MAX_UNIX_SOCKET_DIR_BYTES {
        return candidate;
    }
    let canonical = fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf());
    let digest = Sha256::digest(canonical.to_string_lossy().as_bytes());
    let short_hash = &hex::encode(digest)[..16];
    env::temp_dir().join(format!("fdbase-pg-{short_hash}"))
}

#[cfg(not(unix))]
fn pick_free_loopback_port() -> Result<u16, AppError> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0")
        .map_err(|err| AppError::Internal(format!("failed binding ephemeral port: {err}")))?;
    let addr = listener
        .local_addr()
        .map_err(|err| AppError::Internal(format!("failed reading ephemeral port: {err}")))?;
    Ok(addr.port())
}

fn percent_encode_query_value(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for byte in raw.bytes() {
        let is_unreserved =
            byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~');
        if is_unreserved {
            out.push(char::from(byte));
        } else {
            out.push('%');
            out.push_str(&format!("{byte:02X}"));
        }
    }
    out
}

async fn wait_for_pg_ready(
    child: &mut Child,
    bin_dir: &Path,
    sock_dir: Option<&Path>,
    pg_user: &str,
    admin_url: &str,
) -> Result<(), AppError> {
    let deadline = Instant::now() + PG_READY_TIMEOUT;
    let pg_isready_bin = bin_dir.join(exe_name("pg_isready"));
    let has_pg_isready = pg_isready_bin.is_file();

    loop {
        if let Some(status) = child
            .try_wait()
            .map_err(|err| AppError::Internal(format!("failed polling postgres process: {err}")))?
        {
            return Err(AppError::Internal(format!(
                "managed postgres exited prematurely with status {status}"
            )));
        }

        let ready = if has_pg_isready {
            let mut cmd = TokioCommand::new(&pg_isready_bin);
            cmd.arg("-q")
                .arg("-U")
                .arg(pg_user)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            if let Some(dir) = sock_dir {
                cmd.arg("-d").arg("postgres").arg("-h").arg(dir);
            } else {
                cmd.arg("-d").arg(admin_url);
            }
            cmd.status().await.is_ok_and(|s| s.success())
        } else {
            DbPool::connect(admin_url, 1).await.is_ok()
        };

        if ready {
            return Ok(());
        }

        if Instant::now() >= deadline {
            return Err(AppError::Internal(
                "timed out waiting for managed PostgreSQL 17 to accept connections".into(),
            ));
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
    }
}

async fn ensure_fdbase_database(admin_url: &str) -> Result<(), AppError> {
    let admin_pool = DbPool::connect(admin_url, 1).await?;
    let exists: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname = 'fdbase')")
            .fetch_one(admin_pool.pool())
            .await
            .map_err(|err| {
                AppError::Internal(format!("failed checking fdbase database existence: {err}"))
            })?;

    if !exists {
        sqlx::query("CREATE DATABASE fdbase")
            .execute(admin_pool.pool())
            .await
            .map_err(|err| AppError::Internal(format!("failed creating fdbase database: {err}")))?;
    }
    admin_pool.pool().close().await;
    Ok(())
}

async fn graceful_stop_child(child: &mut Child) {
    #[cfg(unix)]
    if let Some(pid) = child.id() {
        // PostgreSQL Fast Shutdown is SIGINT (SIGTERM is Smart Shutdown and waits forever for idle clients).
        let _ = send_unix_signal(pid, "-INT");
        let deadline = Instant::now() + PG_FAST_SHUTDOWN_TIMEOUT;
        while Instant::now() < deadline {
            match child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) => tokio::time::sleep(Duration::from_millis(50)).await,
                Err(_) => break,
            }
        }
    }

    let _ = child.kill().await;
    let _ = child.wait().await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compute_socket_dir_uses_temp_fallback_for_long_paths() {
        let short = PathBuf::from("/tmp/fdb");
        assert_eq!(compute_socket_dir(&short), PathBuf::from("/tmp/fdb/pgsock"));

        let long_segment = "a".repeat(100);
        let long = PathBuf::from(format!("/tmp/{long_segment}"));
        let resolved = compute_socket_dir(&long);
        assert!(
            resolved.to_string_lossy().contains("fdbase-pg-"),
            "expected temp fallback for long path, got {}",
            resolved.display()
        );
        assert!(
            resolved.as_os_str().len() <= MAX_UNIX_SOCKET_DIR_BYTES,
            "fallback socket dir still too long: {}",
            resolved.display()
        );
    }

    #[test]
    fn percent_encode_escapes_spaces_and_slashes() {
        assert_eq!(
            percent_encode_query_value("/Users/a b/Library/Application Support"),
            "%2FUsers%2Fa%20b%2FLibrary%2FApplication%20Support"
        );
    }

    #[test]
    fn cleanup_stale_postmaster_pid_removes_dead_pid_file() -> Result<(), Box<dyn std::error::Error>>
    {
        let dir = env::temp_dir().join(format!(
            "fdbase-pg-pid-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir)?;
        let pid_file = dir.join("postmaster.pid");
        // PID 999999 is not a live postgres process.
        fs::write(&pid_file, "999999\n/tmp/pgdata\n")?;

        cleanup_stale_postmaster_pid(&dir)?;
        assert!(!pid_file.exists(), "stale postmaster.pid should be removed");
        fs::remove_dir_all(&dir)?;
        Ok(())
    }

    #[test]
    fn resolve_pg_bin_dir_rejects_missing_explicit_dir() {
        let missing = PathBuf::from("/nonexistent/fdbase-pg17/bin");
        let err = resolve_pg_bin_dir_with(Some(&missing), None, None, None);
        assert!(matches!(err, Err(AppError::Config(_))));
    }

    #[cfg(unix)]
    #[test]
    fn cleanup_stale_pg_sockets_removes_only_pgsql_entries()
    -> Result<(), Box<dyn std::error::Error>> {
        let dir = env::temp_dir().join(format!(
            "fdbase-pg-sock-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir)?;
        let sock = dir.join(".s.PGSQL.5432");
        let lock = dir.join(".s.PGSQL.5432.lock");
        let other = dir.join("keep.txt");
        fs::write(&sock, "")?;
        fs::write(&lock, "999999\n")?;
        fs::write(&other, "ok")?;

        cleanup_stale_pg_sockets(&dir);
        assert!(!sock.exists(), "stale .s.PGSQL socket should be removed");
        assert!(!lock.exists(), "stale .s.PGSQL lock should be removed");
        assert!(other.exists(), "unrelated files must remain untouched");
        fs::remove_dir_all(&dir)?;
        Ok(())
    }

    #[test]
    fn acquire_exclusive_lock_recovers_from_dead_pid_lock() -> Result<(), Box<dyn std::error::Error>>
    {
        let dir = env::temp_dir().join(format!(
            "fdbase-lock-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&dir)?;
        let lock_path = dir.join(LOCAL_LOCK_FILENAME);
        fs::write(&lock_path, "999999\n")?;

        {
            let _guard = acquire_exclusive_lock(&dir)?;
            let contents = fs::read_to_string(&lock_path)?;
            assert_eq!(contents.trim(), std::process::id().to_string());
        }
        assert!(!lock_path.exists(), "lock file must be removed on drop");
        fs::remove_dir_all(&dir)?;
        Ok(())
    }
}

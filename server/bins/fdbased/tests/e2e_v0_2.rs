//! Black-box lifecycle E2E test for the real `fdbased` daemon binary against PostgreSQL 17.
//!
//! Spawns `fdbased serve` on an ephemeral local port, verifies `/healthz` and `/` security headers
//! & CSP, sends a real `SIGTERM`, and asserts a clean exit within 5 seconds.

use std::fs;
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use uuid::Uuid;

/// RAII guard that ensures the spawned `fdbased` child process and temporary directories are
/// always cleaned up even if an assertion panics.
struct DaemonGuard {
    child: Option<Child>,
    temp_dirs: Vec<PathBuf>,
}

impl DaemonGuard {
    fn new(child: Child, temp_dirs: Vec<PathBuf>) -> Self {
        Self {
            child: Some(child),
            temp_dirs,
        }
    }

    fn child_mut(&mut self) -> Option<&mut Child> {
        self.child.as_mut()
    }
}

impl Drop for DaemonGuard {
    fn drop(&mut self) {
        if let Some(mut child) = self.child.take() {
            if child.try_wait().ok().flatten().is_none() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        for dir in &self.temp_dirs {
            let _ = fs::remove_dir_all(dir);
        }
    }
}

#[tokio::test]
async fn fdbased_real_binary_boots_serves_healthz_and_exits_cleanly_on_sigterm()
-> Result<(), Box<dyn std::error::Error>> {
    let Some(database_url) = fdbase_platform::db::resolve_test_database_url() else {
        return Ok(());
    };

    // Reserve an ephemeral loopback port and release it right before launching `fdbased`.
    let port = {
        let listener = TcpListener::bind("127.0.0.1:0")?;
        listener.local_addr()?.port()
    };
    let bind_addr = format!("127.0.0.1:{port}");

    let unique = Uuid::new_v4().simple().to_string();
    let data_dir = std::env::temp_dir().join(format!("fdbased-e2e-data-{unique}"));
    let web_dist_dir = std::env::temp_dir().join(format!("fdbased-e2e-web-{unique}"));
    fs::create_dir_all(&data_dir)?;
    fs::create_dir_all(&web_dist_dir)?;
    fs::write(
        web_dist_dir.join("index.html"),
        "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\"><title>FDBase E2E</title></head><body><h1>FDBase</h1></body></html>",
    )?;

    let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");

    let child = Command::new(env!("CARGO_BIN_EXE_fdbased"))
        .arg("serve")
        .env("DATABASE_URL", &database_url)
        .env("FDBASE_BIND_ADDR", &bind_addr)
        .env("FDBASE_DATA_DIR", &data_dir)
        .env("FDBASE_WEB_DIST_DIR", &web_dist_dir)
        .env("FDBASE_MIGRATIONS_DIR", &migrations_dir)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;

    let pid = child.id();
    let mut guard = DaemonGuard::new(child, vec![data_dir, web_dist_dir]);

    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .build()?;
    let health_url = format!("http://{bind_addr}/healthz");
    let root_url = format!("http://{bind_addr}/");

    // Poll `/healthz` for up to 10 seconds until the daemon is ready.
    let deadline = Instant::now() + Duration::from_secs(10);
    let health_resp = loop {
        if let Some(child) = guard.child_mut()
            && let Some(status) = child.try_wait()?
        {
            return Err(format!("fdbased exited prematurely before /healthz: {status}").into());
        }

        match client.get(&health_url).send().await {
            Ok(resp) if resp.status() == reqwest::StatusCode::OK => break resp,
            _ if Instant::now() < deadline => {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            Ok(resp) => {
                return Err(
                    format!("expected 200 OK from {health_url}, got {}", resp.status()).into(),
                );
            }
            Err(err) => {
                return Err(format!("timed out waiting for {health_url}: {err}").into());
            }
        }
    };

    assert_eq!(health_resp.status(), reqwest::StatusCode::OK);
    assert_eq!(
        health_resp
            .headers()
            .get("x-content-type-options")
            .and_then(|v| v.to_str().ok()),
        Some("nosniff"),
        "/healthz must include x-content-type-options: nosniff"
    );

    // Verify `GET /` serves HTML with a `content-security-policy` header.
    let root_resp = client.get(&root_url).send().await?;
    assert_eq!(root_resp.status(), reqwest::StatusCode::OK);
    let content_type = root_resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default()
        .to_string();
    assert!(
        content_type.contains("text/html"),
        "expected text/html on GET /, got '{content_type}'"
    );
    let csp = root_resp
        .headers()
        .get("content-security-policy")
        .and_then(|v| v.to_str().ok())
        .ok_or("missing content-security-policy header on GET /")?
        .to_string();
    assert!(
        csp.contains("default-src 'self'"),
        "unexpected CSP header on GET /: {csp}"
    );
    let html = root_resp.text().await?;
    assert!(
        html.contains("<html"),
        "expected HTML document body on GET /, got: {html}"
    );

    // Send real SIGTERM and verify clean exit within 5 seconds.
    #[cfg(unix)]
    {
        let kill_status = Command::new("kill")
            .args(["-TERM", &pid.to_string()])
            .status()?;
        assert!(
            kill_status.success(),
            "failed sending SIGTERM to fdbased pid {pid}: {kill_status}"
        );
    }
    #[cfg(not(unix))]
    {
        if let Some(child) = guard.child_mut() {
            child.kill()?;
        }
    }

    let exit_deadline = Instant::now() + Duration::from_secs(5);
    let exit_status = loop {
        if let Some(child) = guard.child_mut()
            && let Some(status) = child.try_wait()?
        {
            break status;
        }
        if Instant::now() >= exit_deadline {
            return Err(format!("fdbased pid {pid} did not exit within 5s after SIGTERM").into());
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    };

    #[cfg(unix)]
    assert!(
        exit_status.success(),
        "expected clean exit (code 0) on SIGTERM, got: {exit_status}"
    );

    Ok(())
}

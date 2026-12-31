//! Host HTTP/SSE compliance checks (`fdbase-conformance host`).

use std::time::Duration;

use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE};
use serde_json::Value;

use crate::report::{CheckOutcome, ConformanceReport};

const REQUEST_TIMEOUT_SECS: u64 = 10;

/// Runs live HTTP and SSE conformance probes against a running FDBase host.
pub async fn run_host_checks(base_url: &str, token: Option<&str>) -> ConformanceReport {
    let normalized = base_url.trim_end_matches('/');
    let mut checks = Vec::new();

    let client = match reqwest::Client::builder()
        .timeout(Duration::from_secs(REQUEST_TIMEOUT_SECS))
        .build()
    {
        Ok(c) => c,
        Err(err) => {
            checks.push(CheckOutcome::fail(
                "host.http_client",
                format!("failed to construct HTTP client: {err}"),
            ));
            return ConformanceReport::new("host", normalized, checks);
        }
    };

    checks.push(probe_healthz(&client, normalized).await);
    checks.push(probe_version(&client, normalized).await);
    checks.push(probe_setup_status(&client, normalized).await);

    if let Some(jwt) = token.map(str::trim).filter(|t| !t.is_empty()) {
        checks.push(
            probe_authed_json(&client, normalized, "/api/v1/plugins", "host.plugins", jwt).await,
        );
        checks
            .push(probe_authed_json(&client, normalized, "/api/v1/tools", "host.tools", jwt).await);
        checks.push(probe_events_stream(&client, normalized, jwt).await);
    }

    ConformanceReport::new("host", normalized, checks)
}

async fn probe_healthz(client: &reqwest::Client, base_url: &str) -> CheckOutcome {
    let url = format!("{base_url}/healthz");
    match client.get(&url).send().await {
        Ok(resp) if resp.status().is_success() => CheckOutcome::pass(
            "host.healthz",
            format!("GET /healthz returned {}", resp.status()),
        ),
        Ok(resp) => CheckOutcome::fail(
            "host.healthz",
            format!("GET /healthz returned unexpected status {}", resp.status()),
        ),
        Err(err) => CheckOutcome::fail("host.healthz", format!("GET /healthz failed: {err}")),
    }
}

async fn probe_version(client: &reqwest::Client, base_url: &str) -> CheckOutcome {
    let candidates = ["/api/v1/version", "/api/v1/system/version"];
    let mut last_err = String::new();

    for path in candidates {
        let url = format!("{base_url}{path}");
        match client.get(&url).send().await {
            Ok(resp) if resp.status().is_success() => match resp.json::<Value>().await {
                Ok(body) => {
                    let version = body
                        .get("version")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|v| !v.is_empty());
                    if let Some(ver) = version {
                        return CheckOutcome::pass(
                            "host.version",
                            format!("GET {path} returned valid version JSON (version={ver})"),
                        );
                    }
                    return CheckOutcome::fail(
                        "host.version",
                        format!("GET {path} returned JSON missing non-empty 'version' field"),
                    );
                }
                Err(err) => {
                    return CheckOutcome::fail(
                        "host.version",
                        format!("GET {path} returned invalid JSON: {err}"),
                    );
                }
            },
            Ok(resp) if resp.status() == reqwest::StatusCode::NOT_FOUND => {
                last_err = format!("GET {path} returned 404");
            }
            Ok(resp) => {
                return CheckOutcome::fail(
                    "host.version",
                    format!("GET {path} returned unexpected status {}", resp.status()),
                );
            }
            Err(err) => {
                return CheckOutcome::fail("host.version", format!("GET {path} failed: {err}"));
            }
        }
    }

    CheckOutcome::fail(
        "host.version",
        format!("version endpoint not found ({last_err})"),
    )
}

async fn probe_setup_status(client: &reqwest::Client, base_url: &str) -> CheckOutcome {
    let url = format!("{base_url}/api/v1/setup/status");
    match client.get(&url).send().await {
        Ok(resp) if resp.status().is_success() => match resp.json::<Value>().await {
            Ok(body) if body.is_object() => CheckOutcome::pass(
                "host.setup_status",
                "GET /api/v1/setup/status returned 200 with valid JSON object",
            ),
            Ok(_) => CheckOutcome::fail(
                "host.setup_status",
                "GET /api/v1/setup/status did not return a JSON object",
            ),
            Err(err) => CheckOutcome::fail(
                "host.setup_status",
                format!("GET /api/v1/setup/status returned invalid JSON: {err}"),
            ),
        },
        Ok(resp) => CheckOutcome::fail(
            "host.setup_status",
            format!("GET /api/v1/setup/status returned status {}", resp.status()),
        ),
        Err(err) => CheckOutcome::fail(
            "host.setup_status",
            format!("GET /api/v1/setup/status failed: {err}"),
        ),
    }
}

async fn probe_authed_json(
    client: &reqwest::Client,
    base_url: &str,
    path: &str,
    check_id: &str,
    token: &str,
) -> CheckOutcome {
    let url = format!("{base_url}{path}");
    match client
        .get(&url)
        .header(AUTHORIZATION, format!("Bearer {token}"))
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => match resp.json::<Value>().await {
            Ok(_) => CheckOutcome::pass(check_id, format!("GET {path} returned 200 valid JSON")),
            Err(err) => CheckOutcome::fail(check_id, format!("GET {path} invalid JSON: {err}")),
        },
        Ok(resp) => CheckOutcome::fail(
            check_id,
            format!("GET {path} returned unexpected status {}", resp.status()),
        ),
        Err(err) => CheckOutcome::fail(check_id, format!("GET {path} failed: {err}")),
    }
}

async fn probe_events_stream(
    client: &reqwest::Client,
    base_url: &str,
    token: &str,
) -> CheckOutcome {
    let url = format!("{base_url}/api/v1/events/stream");
    match client
        .get(&url)
        .header(AUTHORIZATION, format!("Bearer {token}"))
        .header(ACCEPT, "text/event-stream")
        .send()
        .await
    {
        Ok(resp) => {
            let status = resp.status();
            let content_type = resp
                .headers()
                .get(CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            if status.is_success()
                && content_type
                    .to_ascii_lowercase()
                    .contains("text/event-stream")
            {
                CheckOutcome::pass(
                    "host.events_stream",
                    format!("GET /api/v1/events/stream returned {status} ({content_type})"),
                )
            } else {
                CheckOutcome::fail(
                    "host.events_stream",
                    format!(
                        "GET /api/v1/events/stream returned status {status} with content-type '{content_type}' (expected 200 text/event-stream)"
                    ),
                )
            }
        }
        Err(err) => CheckOutcome::fail(
            "host.events_stream",
            format!("GET /api/v1/events/stream failed: {err}"),
        ),
    }
}

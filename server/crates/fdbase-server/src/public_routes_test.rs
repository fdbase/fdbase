use std::collections::HashMap;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::sync::Arc;
use std::sync::atomic::{AtomicI64, AtomicUsize, Ordering};

use axum::body::{Body, to_bytes};
use axum::extract::ConnectInfo;
use axum::http::{HeaderMap, HeaderValue, Method, Request, StatusCode, header};
use chrono::{TimeZone, Utc};
use fdbase_ext::{ToolRegistry, WireFrame, WireHttpInvokeParams, WireHttpInvokeResult, WireHub};
use fdbase_platform::PlatformConfig;
use fdbase_proto::{AppError, OrgId, SpaceId};
use serde_json::{Value, json};
use tokio::sync::{Mutex, mpsc};
use tower::ServiceExt;
use uuid::Uuid;

use crate::build_router_stateless;
use crate::public_routes::{
    BindingStatus, BoxFuture, HEADER_CLIENT_IP_HASH, HEADER_PUBLIC_SPACE_ID,
    InMemoryPublicRateLimiter, IpCidr, PreflightDecision, PublicExtensionRecord, PublicRateLimiter,
    PublicRouteBinding, PublicRouteGuardConfig, PublicRouteInvoker, PublicRouteStore,
    RateLimitProfile, classify_preflight_and_crawler, extract_client_ip,
    extract_manifest_public_route_prefixes, hash_client_ip, parse_trusted_proxies,
    sanitize_public_subpath,
};
use crate::public_routes_bridge::{
    PublicRouteBridge, WirePublicRouteInvoker, build_public_routes_router,
};

#[derive(Default)]
struct MockPublicStore {
    extensions: HashMap<String, PublicExtensionRecord>,
    bindings: Vec<PublicRouteBinding>,
    disabled_plugins: Vec<(OrgId, SpaceId, String)>,
    fail_extension_lookup: bool,
}

impl PublicRouteStore for MockPublicStore {
    fn find_extension_by_slug<'a>(
        &'a self,
        slug: &'a str,
    ) -> BoxFuture<'a, Result<Option<PublicExtensionRecord>, AppError>> {
        Box::pin(async move {
            if self.fail_extension_lookup {
                return Err(AppError::Internal(
                    "SQLSTATE 08006: postgres connection refused at 10.0.0.5:5432".into(),
                ));
            }
            Ok(self.extensions.get(slug).cloned())
        })
    }

    fn find_binding<'a>(
        &'a self,
        plugin_id: &'a str,
        plugin_slug: &'a str,
        route_prefix: &'a str,
        resource_slug: &'a str,
    ) -> BoxFuture<'a, Result<Option<PublicRouteBinding>, AppError>> {
        Box::pin(async move {
            let norm = route_prefix.trim_end_matches('/');
            let norm = if norm.is_empty() { "/" } else { norm };
            let found = self.bindings.iter().find(|b| {
                let b_norm = b.route_prefix.trim_end_matches('/');
                let b_norm = if b_norm.is_empty() { "/" } else { b_norm };
                (b.plugin_id == plugin_id || b.plugin_id == plugin_slug)
                    && b_norm == norm
                    && b.resource_slug == resource_slug
            });
            Ok(found.cloned())
        })
    }

    fn is_plugin_enabled<'a>(
        &'a self,
        org_id: OrgId,
        space_id: SpaceId,
        plugin_id: &'a str,
    ) -> BoxFuture<'a, Result<bool, AppError>> {
        Box::pin(async move {
            Ok(!self
                .disabled_plugins
                .iter()
                .any(|(o, s, p)| *o == org_id && *s == space_id && p == plugin_id))
        })
    }
}

enum MockInvokeBehavior {
    Respond(WireHttpInvokeResult),
    FailInternal(String),
}

struct RecordingInvoker {
    calls: Mutex<Vec<WireHttpInvokeParams>>,
    call_count: AtomicUsize,
    behavior: Mutex<MockInvokeBehavior>,
}

impl RecordingInvoker {
    fn ok_json(payload: Value) -> Self {
        let headers = HashMap::from([
            ("content-type".to_string(), "application/json".to_string()),
            ("set-cookie".to_string(), "session=leaked".to_string()),
            ("x-powered-by".to_string(), "internal-engine".to_string()),
        ]);
        Self::with_behavior(MockInvokeBehavior::Respond(WireHttpInvokeResult {
            status: 200,
            headers,
            body: payload.to_string(),
        }))
    }

    fn with_behavior(behavior: MockInvokeBehavior) -> Self {
        Self {
            calls: Mutex::new(Vec::new()),
            call_count: AtomicUsize::new(0),
            behavior: Mutex::new(behavior),
        }
    }

    fn count(&self) -> usize {
        self.call_count.load(Ordering::SeqCst)
    }
}

impl PublicRouteInvoker for RecordingInvoker {
    fn invoke_http<'a>(
        &'a self,
        _plugin_id: &'a str,
        _plugin_slug: &'a str,
        req: WireHttpInvokeParams,
    ) -> BoxFuture<'a, Result<WireHttpInvokeResult, AppError>> {
        Box::pin(async move {
            self.call_count.fetch_add(1, Ordering::SeqCst);
            self.calls.lock().await.push(req);
            match &*self.behavior.lock().await {
                MockInvokeBehavior::Respond(res) => Ok(res.clone()),
                MockInvokeBehavior::FailInternal(msg) => Err(AppError::Internal(msg.clone())),
            }
        })
    }
}

struct TestFixture {
    limiter: Arc<InMemoryPublicRateLimiter>,
    invoker: Arc<RecordingInvoker>,
    now_secs: Arc<AtomicI64>,
    router: axum::Router,
}

fn build_fixture(
    config: PublicRouteGuardConfig,
    store: MockPublicStore,
    invoker: Arc<RecordingInvoker>,
) -> TestFixture {
    let limiter = Arc::new(InMemoryPublicRateLimiter::new());
    let now_secs = Arc::new(AtomicI64::new(1_760_000_040));
    let clock_ref = Arc::clone(&now_secs);
    let bridge = Arc::new(
        PublicRouteBridge::new(
            config,
            Arc::new(store),
            Arc::clone(&limiter) as Arc<dyn PublicRateLimiter>,
            Arc::clone(&invoker) as Arc<dyn PublicRouteInvoker>,
        )
        .with_clock(Arc::new(move || {
            Utc.timestamp_opt(clock_ref.load(Ordering::SeqCst), 0)
                .single()
                .unwrap_or_else(Utc::now)
        })),
    );
    TestFixture {
        limiter,
        invoker,
        now_secs,
        router: build_public_routes_router(bridge),
    }
}

fn default_test_config() -> PublicRouteGuardConfig {
    PublicRouteGuardConfig {
        trusted_proxies: Vec::new(),
        ip_hash_salt: "test-salt-secret-123".to_string(),
        space_hourly_quota: 100,
        max_body_bytes: 64 * 1024,
        max_response_bytes: 64 * 1024,
    }
}

fn grill_store(org_id: OrgId, space_id: SpaceId) -> MockPublicStore {
    let mut store = MockPublicStore::default();
    store.extensions.insert(
        "grill".to_string(),
        PublicExtensionRecord {
            id: "fdbase.grill".to_string(),
            slug: "grill".to_string(),
            manifest_json: json!({
                "schema_version": "fdbase.ext/v3",
                "id": "fdbase.grill",
                "slug": "grill",
                "public_routes": ["/s"],
                "contributes": {
                    "public_routes": [
                        { "prefix": "/surveys/:slug", "rate_limit_profile": "strict" }
                    ]
                }
            }),
        },
    );
    store.bindings.extend([
        PublicRouteBinding {
            id: Uuid::new_v4(),
            plugin_id: "fdbase.grill".to_string(),
            route_prefix: "/s".to_string(),
            resource_slug: "q4-feedback".to_string(),
            org_id,
            space_id,
            rate_limit_profile: RateLimitProfile::Strict,
            status: BindingStatus::Open,
        },
        PublicRouteBinding {
            id: Uuid::new_v4(),
            plugin_id: "fdbase.grill".to_string(),
            route_prefix: "/surveys".to_string(),
            resource_slug: "v3-poll".to_string(),
            org_id,
            space_id,
            rate_limit_profile: RateLimitProfile::PublicForm,
            status: BindingStatus::Open,
        },
        PublicRouteBinding {
            id: Uuid::new_v4(),
            plugin_id: "fdbase.grill".to_string(),
            route_prefix: "/s".to_string(),
            resource_slug: "archived-survey".to_string(),
            org_id,
            space_id,
            rate_limit_profile: RateLimitProfile::PublicForm,
            status: BindingStatus::Closed,
        },
    ]);
    store
}

async fn read_json_body(
    resp: axum::response::Response,
) -> Result<Value, Box<dyn std::error::Error>> {
    let bytes = to_bytes(resp.into_body(), 128 * 1024).await?;
    Ok(serde_json::from_slice(&bytes)?)
}

fn peer(ip: [u8; 4]) -> ConnectInfo<SocketAddr> {
    ConnectInfo(SocketAddr::new(IpAddr::V4(Ipv4Addr::from(ip)), 54_321))
}

#[tokio::test]
async fn unauthenticated_allowlisted_route_succeeds_and_sanitizes_headers()
-> Result<(), Box<dyn std::error::Error>> {
    let (org_id, space_id) = (OrgId::new(), SpaceId::new());
    let fixture = build_fixture(
        default_test_config(),
        grill_store(org_id, space_id),
        Arc::new(RecordingInvoker::ok_json(json!({"question": "Next?"}))),
    );

    let req = Request::builder()
        .method(Method::POST)
        .uri("/p/grill/s/q4-feedback/turns?lang=zh")
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::AUTHORIZATION, "Bearer secret-host-token")
        .header(header::COOKIE, "fdbase_session=super-secret")
        .header("x-fdbase-plugin-token", "wire-secret")
        .header("x-fdbase-public-space-id", Uuid::nil().to_string())
        .header("x-fdbase-client-ip-hash", "forged-hash")
        .header("x-forwarded-for", "1.2.3.4")
        .extension(peer([198, 51, 100, 77]))
        .body(Body::from(r#"{"answer":"yes"}"#))?;

    let resp = fixture.router.clone().oneshot(req).await?;
    assert_eq!(resp.status(), StatusCode::OK);
    assert!(resp.headers().get(header::SET_COOKIE).is_none());
    assert!(resp.headers().get("x-powered-by").is_none());
    assert_eq!(read_json_body(resp).await?, json!({"question": "Next?"}));

    let calls = fixture.invoker.calls.lock().await;
    assert_eq!(calls.len(), 1);
    let fwd = &calls[0];
    assert_eq!(fwd.method, "POST");
    assert_eq!(fwd.path, "/s/q4-feedback/turns");
    assert_eq!(fwd.query.get("lang").map(String::as_str), Some("zh"));
    assert_eq!(fwd.body.as_deref(), Some(r#"{"answer":"yes"}"#));
    for stripped in [
        "authorization",
        "cookie",
        "x-fdbase-plugin-token",
        "x-forwarded-for",
    ] {
        assert!(
            !fwd.headers.contains_key(stripped),
            "header '{stripped}' was not stripped"
        );
    }
    assert_eq!(
        fwd.headers.get(HEADER_PUBLIC_SPACE_ID).map(String::as_str),
        Some(space_id.to_string().as_str())
    );
    let expected_hash = hash_client_ip(
        Some(IpAddr::V4(Ipv4Addr::new(198, 51, 100, 77))),
        "test-salt-secret-123",
    );
    assert_eq!(
        fwd.headers.get(HEADER_CLIENT_IP_HASH).map(String::as_str),
        Some(expected_hash.as_str())
    );
    assert_eq!(expected_hash.len(), 64);
    assert!(!expected_hash.contains("198.51.100.77"));
    drop(calls);

    // Persisted rate-limit bucket keys MUST NEVER contain plaintext IP addresses.
    let keys = fixture.limiter.bucket_keys().await;
    assert!(!keys.is_empty());
    for key in &keys {
        assert!(
            !key.contains("198.51.100.77"),
            "plaintext IP leaked in bucket: {key}"
        );
        assert!(
            !key.contains("1.2.3.4"),
            "forged IP leaked in bucket: {key}"
        );
    }

    // Manifest v3 `contributes.public_routes` object prefix works without auth.
    let v3_resp = fixture
        .router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::GET)
                .uri("/p/grill/surveys/v3-poll")
                .extension(peer([198, 51, 100, 78]))
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(v3_resp.status(), StatusCode::OK);
    Ok(())
}

#[tokio::test]
async fn out_of_allowlist_traversal_closed_binding_and_disabled_plugin_return_404()
-> Result<(), Box<dyn std::error::Error>> {
    let (org_id, space_id) = (OrgId::new(), SpaceId::new());
    let fixture = build_fixture(
        default_test_config(),
        grill_store(org_id, space_id),
        Arc::new(RecordingInvoker::ok_json(json!({"ok": true}))),
    );

    for bad_uri in [
        "/p/grill/admin/secrets",
        "/p/grill/secret/q4-feedback",
        "/p/grill/s/../admin",
        "/p/grill/s/%2e%2e/admin",
        "/p/grill/s/unknown-survey",
        "/p/grill/s/archived-survey",
        "/p/grill",
        "/p/nonexistent/s/q4-feedback",
        "/p/INVALID_SLUG/s/q4-feedback",
    ] {
        let resp = fixture
            .router
            .clone()
            .oneshot(
                Request::builder()
                    .uri(bad_uri)
                    .extension(peer([203, 0, 113, 10]))
                    .body(Body::empty())?,
            )
            .await?;
        assert_eq!(
            resp.status(),
            StatusCode::NOT_FOUND,
            "expected 404 for {bad_uri}"
        );
        assert_eq!(read_json_body(resp).await?, json!({"error": "not_found"}));
    }
    assert_eq!(fixture.invoker.count(), 0);

    let mut disabled_store = grill_store(org_id, space_id);
    disabled_store
        .disabled_plugins
        .push((org_id, space_id, "fdbase.grill".to_string()));
    let disabled_fixture = build_fixture(
        default_test_config(),
        disabled_store,
        Arc::new(RecordingInvoker::ok_json(json!({"ok": true}))),
    );
    let resp = disabled_fixture
        .router
        .clone()
        .oneshot(
            Request::builder()
                .uri("/p/grill/s/q4-feedback")
                .extension(peer([203, 0, 113, 11]))
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    assert_eq!(read_json_body(resp).await?, json!({"error": "not_found"}));
    assert_eq!(disabled_fixture.invoker.count(), 0);

    let main_app = build_router_stateless(PlatformConfig::from_lookup(|_| None)?);
    let stateless_resp = main_app
        .oneshot(
            Request::builder()
                .uri("/p/grill/s/q4-feedback")
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(stateless_resp.status(), StatusCode::NOT_FOUND);
    assert_eq!(
        read_json_body(stateless_resp).await?,
        json!({"error": "not_found"})
    );
    Ok(())
}

#[test]
fn trusted_proxy_extraction_ignores_forged_xff_and_resolves_trusted_chain()
-> Result<(), Box<dyn std::error::Error>> {
    let mut forged = HeaderMap::new();
    forged.insert(
        "x-forwarded-for",
        HeaderValue::from_static("1.1.1.1, 8.8.8.8"),
    );
    forged.insert("x-real-ip", HeaderValue::from_static("9.9.9.9"));

    let untrusted_peer = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(198, 51, 100, 44)), 12_345);
    assert_eq!(
        extract_client_ip(Some(untrusted_peer), &forged, &[]),
        Some(IpAddr::V4(Ipv4Addr::new(198, 51, 100, 44)))
    );

    let trusted = parse_trusted_proxies("10.0.0.0/8, 127.0.0.1/32, fd00::/8")?;
    assert_eq!(
        extract_client_ip(Some(untrusted_peer), &forged, &trusted),
        Some(IpAddr::V4(Ipv4Addr::new(198, 51, 100, 44)))
    );

    // Trusted proxy chain: attacker spoofed left `6.6.6.6`; edge LB appended real `203.0.113.42`;
    // internal hop appended `10.10.0.5`. Right-to-left walk resolves `203.0.113.42`.
    let trusted_peer = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(10, 1, 2, 3)), 443);
    let mut chain = HeaderMap::new();
    chain.insert(
        "x-forwarded-for",
        HeaderValue::from_static("6.6.6.6, 203.0.113.42, 10.10.0.5"),
    );
    assert_eq!(
        extract_client_ip(Some(trusted_peer), &chain, &trusted),
        Some(IpAddr::V4(Ipv4Addr::new(203, 0, 113, 42)))
    );

    let mapped_peer = SocketAddr::new(
        IpAddr::V6(Ipv4Addr::new(10, 20, 30, 40).to_ipv6_mapped()),
        443,
    );
    assert_eq!(
        extract_client_ip(Some(mapped_peer), &chain, &trusted),
        Some(IpAddr::V4(Ipv4Addr::new(203, 0, 113, 42)))
    );

    let v6_peer = SocketAddr::new(
        IpAddr::V6(Ipv6Addr::from(0xfd00_0000_0000_0000_0000_0000_0000_0001)),
        443,
    );
    let mut real_ip_only = HeaderMap::new();
    real_ip_only.insert("x-real-ip", HeaderValue::from_static("2001:db8::42"));
    assert_eq!(
        extract_client_ip(Some(v6_peer), &real_ip_only, &trusted),
        Some(IpAddr::V6("2001:db8::42".parse()?))
    );

    let cidr = IpCidr::parse("192.0.2.0/24")?;
    assert!(cidr.contains(IpAddr::V4(Ipv4Addr::new(192, 0, 2, 99))));
    assert!(!cidr.contains(IpAddr::V4(Ipv4Addr::new(192, 0, 3, 1))));
    let h1 = hash_client_ip(Some(IpAddr::V4(Ipv4Addr::new(203, 0, 113, 42))), "salt-a");
    let h2 = hash_client_ip(Some(IpAddr::V4(Ipv4Addr::new(203, 0, 113, 42))), "salt-b");
    assert_ne!(h1, h2);
    assert_eq!(h1.len(), 64);
    assert!(!h1.contains("203.0.113.42"));
    Ok(())
}

#[tokio::test]
async fn sliding_window_rate_limit_enforces_429_and_decays_over_time()
-> Result<(), Box<dyn std::error::Error>> {
    let (org_id, space_id) = (OrgId::new(), SpaceId::new());
    let fixture = build_fixture(
        default_test_config(),
        grill_store(org_id, space_id),
        Arc::new(RecordingInvoker::ok_json(json!({"ok": true}))),
    );

    // `q4-feedback` uses `RateLimitProfile::Strict` (10 req / 60s).
    // Rotating forged XFF headers from an untrusted peer cannot bypass the bucket.
    for i in 0..10 {
        let resp = fixture
            .router
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/p/grill/s/q4-feedback")
                    .header("x-forwarded-for", format!("198.18.0.{}", i + 1))
                    .extension(peer([198, 51, 100, 90]))
                    .body(Body::empty())?,
            )
            .await?;
        assert_eq!(resp.status(), StatusCode::OK, "request #{i} should succeed");
    }

    let blocked = fixture
        .router
        .clone()
        .oneshot(
            Request::builder()
                .uri("/p/grill/s/q4-feedback")
                .header("x-forwarded-for", "198.18.0.99")
                .extension(peer([198, 51, 100, 90]))
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(blocked.status(), StatusCode::TOO_MANY_REQUESTS);
    assert!(blocked.headers().get(header::RETRY_AFTER).is_some());
    assert_eq!(
        read_json_body(blocked).await?,
        json!({"error": "rate_limited"})
    );
    assert_eq!(fixture.invoker.count(), 10);

    let other_ip = fixture
        .router
        .clone()
        .oneshot(
            Request::builder()
                .uri("/p/grill/s/q4-feedback")
                .extension(peer([198, 51, 100, 91]))
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(other_ip.status(), StatusCode::OK);

    fixture.now_secs.fetch_add(125, Ordering::SeqCst);
    let recovered = fixture
        .router
        .clone()
        .oneshot(
            Request::builder()
                .uri("/p/grill/s/q4-feedback")
                .extension(peer([198, 51, 100, 90]))
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(recovered.status(), StatusCode::OK);
    Ok(())
}

#[tokio::test]
async fn crawlers_and_preflights_never_trigger_session_creation_and_space_quota_breaks()
-> Result<(), Box<dyn std::error::Error>> {
    let (org_id, space_id) = (OrgId::new(), SpaceId::new());
    let mut cfg = default_test_config();
    cfg.space_hourly_quota = 2;
    let fixture = build_fixture(
        cfg,
        grill_store(org_id, space_id),
        Arc::new(RecordingInvoker::ok_json(json!({"session_created": true}))),
    );

    for ua in [
        "Slackbot-LinkExpanding 1.0",
        "Twitterbot/1.0",
        "Discordbot/2.0",
        "WhatsApp/2.23.20.0",
        "TelegramBot",
        "facebookexternalhit/1.1",
        "LinkedInBot/1.0",
        "Googlebot/2.1",
        "Baiduspider/2.0",
        "AhrefsCrawler/7.0",
    ] {
        let resp = fixture
            .router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/p/grill/s/q4-feedback/sessions")
                    .header(header::USER_AGENT, ua)
                    .extension(peer([203, 0, 113, 50]))
                    .body(Body::from("{}"))?,
            )
            .await?;
        assert_eq!(
            resp.status(),
            StatusCode::FORBIDDEN,
            "crawler POST must 403 for {ua}"
        );
        assert_eq!(read_json_body(resp).await?, json!({"error": "forbidden"}));
    }

    let prefetch_post = fixture
        .router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/p/grill/s/q4-feedback/sessions")
                .header("sec-purpose", "prefetch")
                .extension(peer([203, 0, 113, 51]))
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(prefetch_post.status(), StatusCode::FORBIDDEN);

    let slack_get = fixture
        .router
        .clone()
        .oneshot(
            Request::builder()
                .uri("/p/grill/s/q4-feedback")
                .header(header::USER_AGENT, "Slackbot-LinkExpanding 1.0")
                .header(header::ACCEPT, "text/html")
                .extension(peer([203, 0, 113, 52]))
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(slack_get.status(), StatusCode::OK);
    let html = String::from_utf8(to_bytes(slack_get.into_body(), 64 * 1024).await?.to_vec())?;
    assert!(html.contains("og:title"));

    let opt = fixture
        .router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::OPTIONS)
                .uri("/p/grill/s/q4-feedback")
                .extension(peer([203, 0, 113, 53]))
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(opt.status(), StatusCode::NO_CONTENT);

    let head = fixture
        .router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::HEAD)
                .uri("/p/grill/s/q4-feedback")
                .extension(peer([203, 0, 113, 54]))
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(head.status(), StatusCode::OK);
    assert_eq!(fixture.invoker.count(), 0);

    // Space hourly quota breaker (= 2): 2 real requests across different IPs pass; 3rd trips 503.
    for oct in [61u8, 62u8] {
        let ok = fixture
            .router
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/p/grill/s/q4-feedback/sessions")
                    .header(header::USER_AGENT, "Mozilla/5.0 Chrome/130.0")
                    .extension(peer([203, 0, 113, oct]))
                    .body(Body::from("{}"))?,
            )
            .await?;
        assert_eq!(ok.status(), StatusCode::OK);
    }
    let tripped = fixture
        .router
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/p/grill/s/q4-feedback/sessions")
                .header(header::USER_AGENT, "Mozilla/5.0 Chrome/130.0")
                .extension(peer([203, 0, 113, 63]))
                .body(Body::from("{}"))?,
        )
        .await?;
    assert_eq!(tripped.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        read_json_body(tripped).await?,
        json!({"error": "service_unavailable"})
    );
    assert_eq!(fixture.invoker.count(), 2);
    Ok(())
}

#[tokio::test]
async fn internal_upstream_wire_and_db_errors_are_strictly_redacted()
-> Result<(), Box<dyn std::error::Error>> {
    let (org_id, space_id) = (OrgId::new(), SpaceId::new());

    let cases: Vec<(MockInvokeBehavior, StatusCode, &str, &[&str])> = vec![
        (
            MockInvokeBehavior::FailInternal(
                "Anthropic sk-ant-secret-999 failed: SQLSTATE 42P01 relation ext_grill.turns"
                    .into(),
            ),
            StatusCode::SERVICE_UNAVAILABLE,
            "service_unavailable",
            &["Anthropic", "sk-ant", "SQLSTATE", "ext_grill", "42P01"],
        ),
        (
            MockInvokeBehavior::Respond(WireHttpInvokeResult {
                status: 500,
                headers: HashMap::new(),
                body: "panic at src/llm.rs:88 OpenAI gpt-4o-mini upstream 502 Bad Gateway".into(),
            }),
            StatusCode::SERVICE_UNAVAILABLE,
            "service_unavailable",
            &["panic", "OpenAI", "gpt-4o", "502", "src/llm.rs"],
        ),
        (
            MockInvokeBehavior::Respond(WireHttpInvokeResult {
                status: 429,
                headers: HashMap::new(),
                body: "Gemini quota exhausted for project-internal-123".into(),
            }),
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            &["Gemini", "project-internal"],
        ),
        (
            MockInvokeBehavior::Respond(WireHttpInvokeResult {
                status: 401,
                headers: HashMap::new(),
                body: "invalid provider token for anthropic".into(),
            }),
            StatusCode::SERVICE_UNAVAILABLE,
            "service_unavailable",
            &["provider", "anthropic", "token"],
        ),
    ];

    for (idx, (behavior, expected_status, expected_code, forbidden)) in
        cases.into_iter().enumerate()
    {
        let fixture = build_fixture(
            default_test_config(),
            grill_store(org_id, space_id),
            Arc::new(RecordingInvoker::with_behavior(behavior)),
        );
        let resp = fixture
            .router
            .oneshot(
                Request::builder()
                    .uri("/p/grill/s/q4-feedback")
                    .extension(peer([198, 51, 100, (idx + 1) as u8]))
                    .body(Body::empty())?,
            )
            .await?;
        assert_eq!(resp.status(), expected_status);
        let body = String::from_utf8(to_bytes(resp.into_body(), 64 * 1024).await?.to_vec())?;
        assert_eq!(
            serde_json::from_str::<Value>(&body)?,
            json!({"error": expected_code})
        );
        for needle in forbidden {
            assert!(!body.contains(needle), "leaked '{needle}' in {body}");
        }
    }

    let mut failing_store = grill_store(org_id, space_id);
    failing_store.fail_extension_lookup = true;
    let db_fixture = build_fixture(
        default_test_config(),
        failing_store,
        Arc::new(RecordingInvoker::ok_json(json!({}))),
    );
    let db_resp = db_fixture
        .router
        .oneshot(
            Request::builder()
                .uri("/p/grill/s/q4-feedback")
                .extension(peer([198, 51, 100, 9]))
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(db_resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    let db_body = String::from_utf8(to_bytes(db_resp.into_body(), 64 * 1024).await?.to_vec())?;
    assert_eq!(
        serde_json::from_str::<Value>(&db_body)?,
        json!({"error": "service_unavailable"})
    );
    assert!(!db_body.contains("SQLSTATE") && !db_body.contains("10.0.0.5"));
    Ok(())
}

#[tokio::test]
async fn wire_hub_public_route_end_to_end_dispatch_works() -> Result<(), Box<dyn std::error::Error>>
{
    let wire = Arc::new(WireHub::new(Arc::new(ToolRegistry::new())));
    let (outbound_tx, mut outbound_rx) = mpsc::channel::<WireFrame>(16);
    let mut session_plugin_id = None;
    let reg = wire
        .handle_incoming_frame(
            &mut session_plugin_id,
            &outbound_tx,
            WireFrame::request(
                "reg-1",
                "plugin.register",
                json!({
                    "plugin_id": "fdbase.grill",
                    "version": "1.0.0",
                    "tools": [],
                    "capabilities": ["public_routes"]
                }),
            ),
        )
        .await;
    assert!(reg.is_some_and(|f| f.error.is_none()));

    let wire_plugin = Arc::clone(&wire);
    let plugin_task = tokio::spawn(async move {
        let mut sid = Some("fdbase.grill".to_string());
        if let Some(req_frame) = outbound_rx.recv().await {
            let reply = WireFrame::ok_result(
                req_frame.id,
                json!({
                    "status": 200,
                    "headers": { "content-type": "application/json" },
                    "body": "{\"ok\":true,\"via\":\"wire\"}"
                }),
            );
            let _ = wire_plugin
                .handle_incoming_frame(&mut sid, &outbound_tx, reply)
                .await;
        }
    });

    let bridge = Arc::new(PublicRouteBridge::new(
        default_test_config(),
        Arc::new(grill_store(OrgId::new(), SpaceId::new())),
        Arc::new(InMemoryPublicRateLimiter::new()),
        Arc::new(WirePublicRouteInvoker::new(Arc::clone(&wire))),
    ));
    let resp = build_public_routes_router(bridge)
        .oneshot(
            Request::builder()
                .uri("/p/grill/s/q4-feedback")
                .extension(peer([198, 51, 100, 200]))
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(resp.status(), StatusCode::OK);
    assert_eq!(
        read_json_body(resp).await?,
        json!({"ok": true, "via": "wire"})
    );
    let _ = plugin_task.await;
    Ok(())
}

#[test]
fn helper_edge_cases_prefix_extraction_subpath_and_preflight_classification() {
    let manifest = json!({
        "public_routes": ["/s", "/s/", "/s/:slug", "../evil"],
        "contributes": { "publicRoutes": ["/forms/*", { "path": "/v2/intake/{id}" }] }
    });
    assert_eq!(
        extract_manifest_public_route_prefixes(&manifest),
        vec!["/v2/intake", "/forms", "/s"]
    );
    assert_eq!(sanitize_public_subpath(None), Some("/".to_string()));
    assert_eq!(
        sanitize_public_subpath(Some("s/q4-feedback")),
        Some("/s/q4-feedback".to_string())
    );
    assert_eq!(sanitize_public_subpath(Some("s/../secret")), None);
    assert_eq!(sanitize_public_subpath(Some("s//double")), None);
    assert_eq!(sanitize_public_subpath(Some("s/%2e%2e/x")), None);

    let mut headers = HeaderMap::new();
    headers.insert(header::USER_AGENT, HeaderValue::from_static("Mozilla/5.0"));
    assert_eq!(
        classify_preflight_and_crawler(&Method::POST, &headers),
        PreflightDecision::Forward
    );
    assert_eq!(
        classify_preflight_and_crawler(&Method::OPTIONS, &headers),
        PreflightDecision::OptionsNoContent
    );
    assert_eq!(
        classify_preflight_and_crawler(&Method::HEAD, &headers),
        PreflightDecision::HeadReadOnly
    );
}

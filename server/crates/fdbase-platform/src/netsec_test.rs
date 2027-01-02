use std::io::{Error as IoError, ErrorKind};
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use super::*;

#[test]
fn dns_lookup_errors_and_empty_results_fail_closed_and_pin_verified_addrs()
-> Result<(), Box<dyn std::error::Error>> {
    // DNS failure MUST fail closed (never Ok).
    assert!(matches!(
        validate_dns_lookup_result(
            "missing.example",
            Err(IoError::new(ErrorKind::NotFound, "NXDOMAIN")),
            false,
        ),
        Err(AppError::Forbidden(_))
    ));
    assert!(matches!(
        validate_dns_lookup_result(
            "missing.example",
            Err(IoError::new(ErrorKind::NotFound, "NXDOMAIN")),
            true,
        ),
        Err(AppError::Forbidden(_))
    ));

    // Empty DNS result MUST fail closed.
    assert!(matches!(
        validate_dns_lookup_result("empty.example", Ok(Vec::new()), false),
        Err(AppError::Forbidden(_))
    ));

    // Disallowed IPs (0.0.0.0/8, Alibaba/Huawei IMDS 100.100.100.200 + IPv6 forms) MUST fail closed.
    assert!(!is_public_ip(IpAddr::V4(Ipv4Addr::new(0, 0, 0, 0))));
    assert!(!is_public_ip(IpAddr::V4(Ipv4Addr::new(0, 1, 2, 3))));
    for imds in [
        "http://100.100.100.200/latest/meta-data/",
        "http://[::ffff:100.100.100.200]/",
        "http://[64:ff9b::6464:64c8]/",
    ] {
        assert!(matches!(
            validate_outbound_url(imds, true),
            Err(AppError::Forbidden(_))
        ));
    }
    let zero_net = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(0, 1, 2, 3)), 443);
    let aliyun_imds = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(100, 100, 100, 200)), 80);
    assert!(matches!(
        validate_dns_lookup_result("zero.example", Ok(vec![zero_net]), false),
        Err(AppError::Forbidden(_))
    ));
    assert!(matches!(
        validate_dns_lookup_result("aliyun.example", Ok(vec![aliyun_imds]), true),
        Err(AppError::Forbidden(_))
    ));

    // Verified public IP is returned verbatim so SafeDnsResolver pins the exact SocketAddr.
    let public_addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::new(93, 184, 215, 14)), 443);
    let pinned = validate_dns_lookup_result("public.example", Ok(vec![public_addr]), false)?;
    assert_eq!(pinned, vec![public_addr]);
    Ok(())
}

#[tokio::test]
async fn safe_dns_resolver_blocks_localhost_and_imds_without_blocking_tokio()
-> Result<(), Box<dyn std::error::Error>> {
    assert!(matches!(
        resolve_and_validate_outbound_url("http://localhost:8080/healthz", false).await,
        Err(AppError::Forbidden(_))
    ));
    assert!(matches!(
        resolve_and_validate_outbound_url("http://100.100.100.200/latest/meta-data/", true).await,
        Err(AppError::Forbidden(_))
    ));
    assert!(matches!(
        resolve_and_validate_outbound_url("http://0.1.2.3/", false).await,
        Err(AppError::Forbidden(_))
    ));

    // Direct reqwest client using SafeDnsResolver blocks 100.100.100.200 even when allow_private=true.
    let client = build_safe_http_client(true, Duration::from_secs(3))?;
    let Err(err) = client
        .get("http://100.100.100.200/latest/meta-data/")
        .send()
        .await
    else {
        return Err("expected 100.100.100.200 to be blocked by SafeDnsResolver".into());
    };
    assert!(err.is_connect() || err.is_request());
    Ok(())
}

#[tokio::test]
async fn safe_redirect_policy_enforces_exact_max_hops_boundary()
-> Result<(), Box<dyn std::error::Error>> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let server = tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                break;
            };
            let mut buf = [0u8; 1024];
            let n = socket.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]);
            let path = req
                .lines()
                .next()
                .and_then(|line| line.split_whitespace().nth(1))
                .unwrap_or("/");
            let resp = match path {
                "/hop0" => format!(
                    "HTTP/1.1 302 Found\r\nLocation: http://{addr}/hop1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                ),
                "/hop1" => format!(
                    "HTTP/1.1 302 Found\r\nLocation: http://{addr}/hop2\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                ),
                "/hop2" => format!(
                    "HTTP/1.1 302 Found\r\nLocation: http://{addr}/done\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                ),
                _ => "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"
                    .to_string(),
            };
            let _ = socket.write_all(resp.as_bytes()).await;
            let _ = socket.shutdown().await;
        }
    });

    // max_hops = 2: 2 redirects (/hop1 -> /hop2 -> /done) succeeds, 3 redirects (/hop0 -> ...) fails.
    let client_two = reqwest::Client::builder()
        .dns_resolver(safe_dns_resolver(true))
        .redirect(build_safe_redirect_policy(true, 2))
        .timeout(Duration::from_secs(5))
        .build()?;
    let ok_resp = client_two.get(format!("http://{addr}/hop1")).send().await?;
    assert_eq!(ok_resp.status(), reqwest::StatusCode::OK);
    assert_eq!(ok_resp.text().await?, "ok");

    let Err(too_many) = client_two.get(format!("http://{addr}/hop0")).send().await else {
        server.abort();
        return Err("expected 3rd redirect to fail when max_hops = 2".into());
    };
    assert!(too_many.is_redirect());

    // max_hops = 0: even 1 redirect (/hop2 -> /done) fails.
    let client_zero = reqwest::Client::builder()
        .dns_resolver(safe_dns_resolver(true))
        .redirect(build_safe_redirect_policy(true, 0))
        .timeout(Duration::from_secs(5))
        .build()?;
    let Err(zero_err) = client_zero.get(format!("http://{addr}/hop2")).send().await else {
        server.abort();
        return Err("expected 1st redirect to fail when max_hops = 0".into());
    };
    assert!(zero_err.is_redirect());

    server.abort();
    Ok(())
}

#[tokio::test]
async fn safe_tower_connector_blocks_private_and_imds_and_connects_when_allowed()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let mut strict = SafeTowerConnector::new(false, Duration::from_secs(2))?;
    for blocked in [
        "http://127.0.0.1:8080/caldav",
        "http://169.254.169.254/latest/meta-data/",
        "http://10.0.0.1/dav",
        "http://localhost:8080/dav",
        "https://metadata.google.internal/",
    ] {
        let uri: http::Uri = blocked.parse()?;
        let err = strict
            .call(uri)
            .await
            .err()
            .ok_or_else(|| format!("expected '{blocked}' to be rejected"))?;
        assert!(
            is_safe_connect_security_error(err.as_ref()),
            "expected SecurityBlocked for '{blocked}', got: {err}"
        );
    }

    // IMDS must remain blocked even when allow_private = true.
    let mut allow_priv = SafeTowerConnector::new(true, Duration::from_secs(2))?;
    let imds_err = allow_priv
        .call("http://169.254.169.254/latest/meta-data/".parse()?)
        .await
        .err()
        .ok_or("expected IMDS to be blocked even with allow_private = true")?;
    assert!(is_safe_connect_security_error(imds_err.as_ref()));

    // Loopback succeeds when allow_private = true.
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let server = tokio::spawn(async move {
        let _ = listener.accept().await;
    });
    let stream = allow_priv.call(format!("http://{addr}/").parse()?).await?;
    drop(stream);
    let _ = server.await;
    Ok(())
}

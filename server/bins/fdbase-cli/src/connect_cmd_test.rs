use clap::Parser;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use uuid::Uuid;

use crate::connect_cmd::{Rfc8628Step, parse_rfc8628_step, render_ascii_qr};
use crate::{Cli, Command, run};

async fn spawn_mock_json_server(status_line: &'static str, body: String) -> String {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind mock connect server");
    let addr = listener.local_addr().expect("local addr");

    tokio::spawn(async move {
        if let Ok((mut stream, _)) = listener.accept().await {
            let mut buf = [0_u8; 4096];
            let _ = stream.read(&mut buf).await;
            let response = format!(
                "HTTP/1.1 {status_line}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(response.as_bytes()).await;
            let _ = stream.shutdown().await;
        }
    });

    format!("http://{addr}")
}

#[test]
fn cli_parses_all_connect_subcommands() {
    for argv in [
        vec!["fdbase-cli", "connect", "status", "--json"],
        vec!["fdbase-cli", "connect", "pair", "--ttl", "150"],
        vec!["fdbase-cli", "connect", "claim", "--dry-run", "--json"],
        vec!["fdbase-cli", "connect", "devices", "list"],
    ] {
        let cli = Cli::try_parse_from(argv).expect("parse connect subcommand");
        assert!(matches!(cli.command, Command::Connect(_)));
    }

    let req_id = Uuid::new_v4().to_string();
    let c5 = Cli::try_parse_from([
        "fdbase-cli",
        "connect",
        "devices",
        "approve",
        &req_id,
        "--sas",
        "123456",
    ])
    .expect("parse connect devices approve");
    assert!(matches!(c5.command, Command::Connect(_)));

    let dev_id = Uuid::new_v4().to_string();
    let c6 = Cli::try_parse_from([
        "fdbase-cli",
        "connect",
        "devices",
        "revoke",
        &dev_id,
        "--mode",
        "daily-logout",
    ])
    .expect("parse connect devices revoke");
    assert!(matches!(c6.command, Command::Connect(_)));
}

#[test]
fn rfc8628_device_auth_and_poll_contract_handles_all_states() {
    let auth_json = json!({
        "device_code": "dev-code-123",
        "user_code": "ABCD-EFGH",
        "verification_uri": "https://auth.fdbase.com/device",
        "verification_uri_complete": "https://auth.fdbase.com/device?user_code=ABCD-EFGH",
        "expires_in": 600,
        "interval": 5
    });
    let step = parse_rfc8628_step(&auth_json, 5).expect("parse device auth");
    assert_eq!(
        step,
        Rfc8628Step::DeviceAuth(
            "dev-code-123".into(),
            "ABCD-EFGH".into(),
            "https://auth.fdbase.com/device?user_code=ABCD-EFGH".into(),
            5,
            600
        )
    );

    assert_eq!(
        parse_rfc8628_step(&json!({"error": "authorization_pending"}), 5).expect("pending"),
        Rfc8628Step::Pending(5)
    );
    assert_eq!(
        parse_rfc8628_step(&json!({"error": "slow_down"}), 5).expect("slow_down"),
        Rfc8628Step::SlowDown(10)
    );
    assert_eq!(
        parse_rfc8628_step(&json!({"error": "expired_token"}), 5).expect("expired"),
        Rfc8628Step::Expired
    );
    assert_eq!(
        parse_rfc8628_step(&json!({"error": "access_denied"}), 5).expect("denied"),
        Rfc8628Step::Denied
    );
    assert_eq!(
        parse_rfc8628_step(
            &json!({"access_token": "host_claim_tok", "expires_in": 1800}),
            5
        )
        .expect("claimed"),
        Rfc8628Step::Claimed("host_claim_tok".to_string(), 1800)
    );

    let qr = render_ascii_qr("fdb://pair?v=2&id=fdb_host_1234&sk=abc&code=1234-5678");
    assert!(qr.contains("##"));
    assert_eq!(qr.lines().count(), 21);
}

#[tokio::test]
async fn cli_connect_pair_and_claim_dry_run_execute_cleanly() {
    let pair_body = json!({
        "pair_id": Uuid::new_v4(),
        "uri": "fdb://pair?v=2&id=fdb_host_0011223344556677&sk=AAAA&code=ABCD-2345&urls=ws%3A%2F%2F192.168.1.5%3A8080",
        "short_code": "ABCD-2345",
        "host_id": "fdb_host_0011223344556677",
        "host_sign_pub_b64": "AAAA",
        "urls": ["ws://192.168.1.5:8080"],
        "expires_at": "2027-01-02T12:00:00Z"
    })
    .to_string();
    let url = spawn_mock_json_server("201 Created", pair_body).await;
    let cli =
        Cli::try_parse_from(["fdbase-cli", "connect", "pair", "--url", &url]).expect("parse pair");
    assert!(run(cli).await.is_ok());

    let claim_cli = Cli::try_parse_from(["fdbase-cli", "connect", "claim", "--dry-run", "--json"])
        .expect("parse claim");
    assert!(run(claim_cli).await.is_ok());
}

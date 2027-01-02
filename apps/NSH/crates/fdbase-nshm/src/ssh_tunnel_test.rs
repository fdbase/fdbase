use super::*;
use tempfile::tempdir;

#[test]
fn parses_ssh_config_and_filters_unsafe_aliases() {
    let cfg = r#"
Host *
  ServerAliveInterval 60
Host prod-vps staging-vps *.corp !blocked
  HostName 203.0.113.10
  User ops
  Port 2222
  IdentityFile ~/.ssh/id_ed25519
Host -oProxyCommand=evil
  HostName 127.0.0.1
Host gpu-box
  HostName=198.51.100.8
  ProxyJump=bastion
"#;
    let parsed = parse_ssh_config_str(cfg);
    let aliases: Vec<&str> = parsed.iter().map(|e| e.alias.as_str()).collect();
    assert_eq!(aliases, vec!["prod-vps", "staging-vps", "gpu-box"]);
    assert_eq!(parsed[0].port, Some(2222));
    assert_eq!(parsed[2].proxy_jump.as_deref(), Some("bastion"));
}

#[test]
fn builds_hardened_args_and_rejects_option_injection() {
    let req = SshTunnelStartRequest {
        host_alias: "prod-vps".into(),
        local_port: 18080,
        remote_port: 8080,
        control_dir: None,
        expected_host_id: "fdb_host_1234".into(),
        strict_host_key_checking: None,
    };
    let (args, ctl) = build_hardened_ssh_args(&req, "/tmp/fdbase-ctl").expect("valid args");
    assert!(ctl.ends_with("/fdbase-%C.sock"));
    assert!(args.contains(&"ControlMaster=auto".to_string()));
    assert!(args.contains(&"ExitOnForwardFailure=yes".to_string()));
    assert!(args.contains(&"ServerAliveInterval=15".to_string()));
    assert!(args.contains(&"ServerAliveCountMax=3".to_string()));
    assert_eq!(&args[args.len() - 2..], &["--", "prod-vps"]);

    let bad = SshTunnelStartRequest {
        host_alias: "-oProxyCommand=id".into(),
        ..req
    };
    assert!(build_hardened_ssh_args(&bad, "/tmp/fdbase-ctl").is_err());
}

#[test]
fn parses_lsof_pids_and_enforces_0700_control_dir() {
    assert_eq!(parse_lsof_pids("p1234\nf5\np5678\n"), vec![1234, 5678]);
    let dir = tempdir().expect("tempdir");
    let ctl = dir.path().join("ssh-ctl");
    assert!(ensure_hardened_control_dir(&ctl).is_ok());

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&ctl, std::fs::Permissions::from_mode(0o755)).expect("chmod 0755");
        let err = ensure_hardened_control_dir(&ctl).unwrap_err();
        assert!(err.contains("0700"));
    }
}

#[tokio::test]
async fn supervisor_rejects_insecure_dir_and_lists_config_file() {
    let dir = tempdir().expect("tempdir");
    let sup = SshTunnelSupervisor::new(dir.path());
    let cfg_file = dir.path().join("config");
    std::fs::write(&cfg_file, "Host edge-01\n  HostName 10.0.0.2\n").expect("write");
    let hosts = sup.list_config_hosts(Some(&cfg_file));
    assert_eq!(hosts.len(), 1);
    assert_eq!(hosts[0].alias, "edge-01");

    let bad_dir = dir.path().join("bad-ctl");
    std::fs::create_dir_all(&bad_dir).expect("mkdir");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&bad_dir, std::fs::Permissions::from_mode(0o755)).expect("chmod");
        let snap = sup
            .start(SshTunnelStartRequest {
                host_alias: "edge-01".into(),
                local_port: 18080,
                remote_port: 8080,
                control_dir: Some(bad_dir.to_string_lossy().to_string()),
                expected_host_id: "host_1".into(),
                strict_host_key_checking: None,
            })
            .await;
        assert_eq!(snap.phase, "error");
        assert_eq!(snap.error_code.as_deref(), Some("INSECURE_CONTROL_DIR"));
        assert!(!snap.credentials_authorized);
    }
    assert_eq!(sup.stop().await.phase, "idle");
}

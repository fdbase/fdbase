use fdbase_proto::SessionId;

use super::*;

#[tokio::test]
async fn compute_node_rejects_slug_takeover_non_admin_wildcard_and_stale_disconnect()
-> Result<(), Box<dyn std::error::Error>> {
    let state = CompatRuntimeState::new();
    let org_id = OrgId::new();
    let space_a = SpaceId::new();
    let space_b = SpaceId::new();
    let owner_a = Principal {
        user_id: UserId::new(),
        org_id,
        role: Role::Member,
        email: "a@fdbase.local".into(),
        display_name: "Member A".into(),
        session_id: SessionId::new(),
    };
    let attacker_b = Principal {
        user_id: UserId::new(),
        org_id,
        role: Role::Member,
        email: "b@fdbase.local".into(),
        display_name: "Member B".into(),
        session_id: SessionId::new(),
    };
    let admin_c = Principal {
        user_id: UserId::new(),
        org_id,
        role: Role::Admin,
        email: "admin@fdbase.local".into(),
        display_name: "Admin C".into(),
        session_id: SessionId::new(),
    };
    let slug = "owner-a-laptop";

    let (tx_wild, _rx_wild) = mpsc::channel(4);
    assert!(matches!(
        state
            .register_ws_session(&owner_a, slug, Vec::new(), tx_wild)
            .await,
        Err(AppError::Forbidden(_))
    ));

    let (tx1, _rx1) = mpsc::channel(4);
    let sid1 = state
        .register_ws_session(&owner_a, slug, vec![space_a], tx1)
        .await?;

    let (tx_evil, _rx_evil) = mpsc::channel(4);
    assert!(matches!(
        state
            .register_ws_session(&attacker_b, slug, vec![space_a], tx_evil)
            .await,
        Err(AppError::Forbidden(_))
    ));
    assert!(matches!(
        state
            .record_heartbeat(
                &attacker_b,
                slug.to_string(),
                &ComputeNodeHeartbeatRequest {
                    slug: slug.to_string(),
                    name: None,
                    kind: None,
                    protocol_version: None,
                    max_slots: 1,
                    active_slots: 0,
                    capabilities: vec!["evil".into()],
                },
                Utc::now(),
            )
            .await,
        Err(AppError::Forbidden(_))
    ));

    assert!(matches!(
        state.check_ws_connect_allowed(&admin_c, slug).await,
        Err(AppError::Conflict(_))
    ));

    let (tx2, mut rx2) = mpsc::channel(4);
    let sid2 = state
        .register_ws_session(&owner_a, slug, vec![space_a], tx2)
        .await?;
    assert!(sid2 > sid1);

    state.unregister_ws_session(org_id, slug, sid1).await;
    assert!(state.is_node_ws_connected(org_id, slug).await);

    assert!(matches!(
        state
            .dispatch_node_rpc(
                &owner_a,
                space_b,
                slug,
                "node.ping",
                json!({}),
                Duration::from_secs(1),
            )
            .await,
        Err(AppError::Forbidden(_))
    ));

    let state_arc = std::sync::Arc::new(state);
    let responder_state = std::sync::Arc::clone(&state_arc);
    let responder = tokio::spawn(async move {
        if let Some(frame_raw) = rx2.recv().await
            && let Ok(frame) = serde_json::from_str::<Value>(&frame_raw)
            && let Some(req_id) = frame.get("id").and_then(Value::as_str)
        {
            let spoofed = responder_state
                .resolve_ws_response(
                    org_id,
                    slug,
                    Some(sid1),
                    req_id,
                    NodeRpcResponse {
                        result: Some(json!({"spoofed": true})),
                        error: None,
                    },
                )
                .await;
            assert!(!spoofed, "stale session_id must not resolve newer RPC");
            let resolved = responder_state
                .resolve_ws_response(
                    org_id,
                    slug,
                    Some(sid2),
                    req_id,
                    NodeRpcResponse {
                        result: Some(json!({"ok": true})),
                        error: None,
                    },
                )
                .await;
            assert!(resolved);
        }
    });
    let rpc_res = state_arc
        .dispatch_node_rpc(
            &owner_a,
            space_a,
            slug,
            "node.ping",
            json!({}),
            Duration::from_secs(2),
        )
        .await?;
    assert_eq!(rpc_res, json!({"ok": true}));
    responder.await?;

    state_arc.unregister_ws_session(org_id, slug, sid2).await;
    assert!(!state_arc.is_node_ws_connected(org_id, slug).await);
    Ok(())
}

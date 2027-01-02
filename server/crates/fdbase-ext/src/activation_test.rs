use super::*;

fn sample_v3(
    id: &str,
    grade: &str,
    extra_ev: &str,
) -> Result<ManifestV3, Box<dyn std::error::Error>> {
    let role = if grade == "G3" { r#""admin""# } else { "null" };
    let raw = format!(
        r#"{{
            "schema_version": "fdbase.ext/v3",
            "id": "{id}",
            "slug": "sample",
            "version": "1.0.0",
            "name": {{ "en": "Sample" }},
            "license": "Apache-2.0",
            "grade": "{grade}",
            "driver": "sidecar",
            "runtime": {{ "tier": "sidecar", "transport": "reverse_ws" }},
            "permissions": {{ "required_role": {role} }},
            "events": {{ "subscribes": ["page.updated"] }},
            "activation_events": [{extra_ev}],
            "contributes": {{
                "commands": [{{ "id": "grill.start", "title": {{}} }}],
                "views": [{{ "id": "grill.panel", "slot": "inspector", "title": {{}} }}],
                "workspace_nodes": [{{ "kind": "inquiry", "label": {{}} }}],
                "chat_participants": [{{ "id": "grill", "handle": "grill" }}],
                "public_routes": [{{ "prefix": "/s" }}]
            }}
        }}"#
    );
    Ok(serde_json::from_str(&raw)?)
}

#[test]
fn infers_events_rejects_non_g3_wildcard_and_tracks_lifecycle()
-> Result<(), Box<dyn std::error::Error>> {
    let mut sched = ActivationScheduler::new();
    let ev = sched.register(&sample_v3("fdbase.grill", "G1", "")?)?;
    for expected in [
        "onCommand:grill.start",
        "onView:grill.panel",
        "onNodeKind:inquiry",
        "onChatParticipant:grill",
        "onPublicRoute:/s",
        "onEvent:page.updated",
    ] {
        assert!(ev.contains(expected), "missing inferred event {expected}");
    }
    assert_eq!(
        sched.state_of("fdbase.grill"),
        Some(ActivationState::Dormant)
    );

    // Segment-boundary public route match: /settings must NOT trigger /s
    assert!(sched.trigger("onPublicRoute:/settings").is_empty());
    assert_eq!(sched.trigger("onPublicRoute:/s/abc"), vec!["fdbase.grill"]);
    assert_eq!(
        sched.state_of("fdbase.grill"),
        Some(ActivationState::Activating)
    );

    // Invalid transition rejected; valid Dormant -> Activating -> Active -> Suspended -> Activating -> Dormant
    assert!(sched.suspend("fdbase.grill").is_err());
    sched.mark_active("fdbase.grill")?;
    assert_eq!(
        sched.state_of("fdbase.grill"),
        Some(ActivationState::Active)
    );
    sched.suspend("fdbase.grill")?;
    assert_eq!(
        sched.state_of("fdbase.grill"),
        Some(ActivationState::Suspended)
    );
    assert_eq!(sched.trigger("onCommand:grill.start"), vec!["fdbase.grill"]);
    sched.mark_failed("fdbase.grill")?;
    assert_eq!(
        sched.state_of("fdbase.grill"),
        Some(ActivationState::Dormant)
    );

    // Reject '*' for G1; allow '*' for G3
    assert!(matches!(
        sched.register(&sample_v3("ext.bad", "G1", r#""*""#)?),
        Err(ActivationError::WildcardForbidden { .. })
    ));
    sched.register(&sample_v3("ext.g3", "G3", r#""*""#)?)?;
    assert_eq!(sched.trigger("onStartupFinished"), vec!["ext.g3"]);
    Ok(())
}

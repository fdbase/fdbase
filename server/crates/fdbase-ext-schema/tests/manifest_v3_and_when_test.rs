use std::collections::HashMap;
use std::path::PathBuf;

use fdbase_ext_schema::{
    ChatParticipantContribution, CommandContribution, ContributesSpec, EditorEmbedContribution,
    EnginesSpec, HostApisSpec, HostLlmSlotDecl, HostLocksSpec, HostPublicRoutesSpec,
    HostStorageSpec, MANIFEST_SCHEMA_VERSION_V2, MANIFEST_SCHEMA_VERSION_V3, ManifestAny,
    ManifestV2, ManifestV3, MenuContribution, PermissionsSpec, PgIsolationMode, PluginDriver,
    PluginGrade, PublicRouteContribution, RuntimeSpec, RuntimeTier, SemVer, SemVerRange,
    StandalonePageContribution, TransportType, UiSlot, ViewContribution, WhenContext,
    WhenEvaluator, WhenValue, WorkspaceNodeContribution,
};
use serde::Deserialize;
use serde_json::json;

#[derive(Deserialize)]
struct GoldenFile {
    limits: GoldenLimits,
    positive_cases: Vec<PositiveCase>,
    negative_cases: Vec<NegativeCase>,
}

#[derive(Deserialize)]
struct GoldenLimits {
    max_expr_length: usize,
    max_tokens: usize,
    max_depth: usize,
    max_array_items: usize,
}

#[derive(Deserialize)]
struct PositiveCase {
    name: String,
    expr: String,
    context: HashMap<String, WhenValue>,
    expected: bool,
}

#[derive(Deserialize)]
struct NegativeCase {
    name: String,
    expr: String,
    expected_error_code: String,
}

fn load_golden() -> Result<GoldenFile, Box<dyn std::error::Error>> {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let path = manifest_dir.join("../../../docs/contracts/when-clause-golden.json");
    let raw = std::fs::read_to_string(&path)?;
    Ok(serde_json::from_str(&raw)?)
}

fn sample_v2() -> ManifestV2 {
    ManifestV2 {
        schema_version: MANIFEST_SCHEMA_VERSION_V2.to_string(),
        id: "ext.demo.legacy".to_string(),
        slug: "demo-legacy".to_string(),
        version: "1.0.0".to_string(),
        name: HashMap::from([("en".to_string(), "Demo Legacy".to_string())]),
        description: None,
        license: "Apache-2.0".to_string(),
        runtime: RuntimeSpec {
            tier: RuntimeTier::Sidecar,
            transport: TransportType::ReverseWs,
            endpoint: None,
            healthcheck: None,
            rpc_timeout_sec: Some(20),
        },
        permissions: PermissionsSpec::default(),
        vault_secrets: Vec::new(),
        events: None,
        public_routes: vec!["/webhooks/demo".to_string()],
        resources: None,
        capabilities: vec!["tools".to_string()],
        tools: Vec::new(),
        grade: Some(PluginGrade::G1),
        driver: Some(PluginDriver::Sidecar),
        capability_slots: Vec::new(),
        ui_slots: vec![UiSlot::HomeWidget],
        widgets: Vec::new(),
        depends_on: vec!["core.workspace".to_string()],
        parent_plugin: None,
    }
}

#[test]
fn when_evaluator_matches_golden_contract_vectors() -> Result<(), Box<dyn std::error::Error>> {
    let golden = load_golden()?;
    assert_eq!(
        golden.limits.max_expr_length,
        fdbase_ext_schema::MAX_WHEN_EXPR_LENGTH
    );
    assert_eq!(golden.limits.max_tokens, fdbase_ext_schema::MAX_WHEN_TOKENS);
    assert_eq!(golden.limits.max_depth, fdbase_ext_schema::MAX_WHEN_DEPTH);
    assert_eq!(
        golden.limits.max_array_items,
        fdbase_ext_schema::MAX_WHEN_ARRAY_ITEMS
    );

    for case in &golden.positive_cases {
        let actual = WhenEvaluator::evaluate(&case.expr, &case.context)
            .map_err(|e| format!("positive case '{}' failed to parse: {e}", case.name))?;
        assert_eq!(
            actual, case.expected,
            "positive case '{}' mismatch for expr `{}`",
            case.name, case.expr
        );
    }

    for case in &golden.negative_cases {
        let err = WhenEvaluator::parse(&case.expr)
            .err()
            .ok_or_else(|| format!("negative case '{}' unexpectedly parsed", case.name))?;
        assert_eq!(
            err.code.as_str(),
            case.expected_error_code,
            "negative case '{}' error code mismatch (got '{}')",
            case.name,
            err
        );
    }

    // Length limit boundary check (> 1024 chars)
    let too_long = "a".repeat(golden.limits.max_expr_length + 1);
    let len_err = WhenEvaluator::parse(&too_long)
        .err()
        .ok_or("expected >1024 char expression to fail")?;
    assert_eq!(len_err.code.as_str(), "expr_length_exceeded");
    assert!(WhenEvaluator::evaluate_optional(None, &WhenContext::new())?);
    Ok(())
}

#[test]
fn manifest_v2_upcasts_losslessly_and_dual_parser_handles_v2_and_v3()
-> Result<(), Box<dyn std::error::Error>> {
    let v2 = sample_v2();
    let v2_json = serde_json::to_string(&v2)?;

    let any = ManifestAny::parse_str(&v2_json)?;
    assert!(matches!(any, ManifestAny::V2(_)));
    let upcast = ManifestV3::parse_lossless(&v2_json)?;
    assert_eq!(upcast.schema_version, MANIFEST_SCHEMA_VERSION_V3);
    assert_eq!(upcast.id, "ext.demo.legacy");
    assert_eq!(upcast.public_routes, vec!["/webhooks/demo"]);
    assert_eq!(upcast.contributes.public_routes.len(), 1);
    assert_eq!(upcast.contributes.public_routes[0].prefix, "/webhooks/demo");
    upcast.validate()?;

    let mut grill = v2.into_v3();
    grill.id = "fdbase.grill".to_string();
    grill.slug = "grill".to_string();
    grill.depends_on = vec!["core.agent".to_string()];
    grill.optional_depends_on = vec![
        "core.workspace".to_string(),
        "core.tables".to_string(),
        "core.connect".to_string(),
    ];
    grill.engines = EnginesSpec {
        fdbase: Some(">=1.2.0 <2.0.0".to_string()),
    };
    grill.activation_events = vec!["onCommand:grill.start".to_string()];
    grill.host_apis = HostApisSpec {
        llm_slots: vec![HostLlmSlotDecl {
            slot: "reasoning".to_string(),
            streaming_allowed: true,
            thinking_delta: true,
        }],
        storage: Some(HostStorageSpec {
            isolation: PgIsolationMode::AppSchema,
            read_only_sql: true,
        }),
        locks: Some(HostLocksSpec {
            enabled: true,
            max_ttl_sec: Some(120),
        }),
        public_routes: Some(HostPublicRoutesSpec {
            prefixes: vec!["/s".to_string()],
            rate_limit_profile: Some("public_form".to_string()),
        }),
    };
    grill.contributes = ContributesSpec {
        commands: vec![CommandContribution {
            id: "grill.start".to_string(),
            title: HashMap::from([("en".to_string(), "Start Grill".to_string())]),
            icon: None,
            required_role: None,
            when: Some("plugin.core.agent.enabled".to_string()),
        }],
        menus: vec![MenuContribution {
            mount: "workspace/node/context".to_string(),
            command: "grill.start".to_string(),
            group: Some("ai".to_string()),
            when: Some("plugin.core.workspace.enabled && node.kind == 'page'".to_string()),
        }],
        views: vec![ViewContribution {
            id: "grill.inspector".to_string(),
            slot: UiSlot::Inspector,
            title: HashMap::from([("en".to_string(), "Inquiry".to_string())]),
            when: Some("view == 'workspace'".to_string()),
        }],
        workspace_nodes: vec![WorkspaceNodeContribution {
            kind: "inquiry".to_string(),
            label: HashMap::from([("en".to_string(), "Inquiry".to_string())]),
            icon: None,
            when: Some("plugin.core.workspace.enabled".to_string()),
        }],
        editor_embeds: vec![EditorEmbedContribution {
            kind: "inquiry".to_string(),
            label: HashMap::from([("en".to_string(), "Inquiry Embed".to_string())]),
            icon: None,
            when: None,
        }],
        chat_participants: vec![ChatParticipantContribution {
            id: "grill".to_string(),
            handle: "grill".to_string(),
            description: None,
            slash_commands: vec!["grill".to_string()],
            when: None,
        }],
        lm_tools: Vec::new(),
        home_widgets: Vec::new(),
        standalone_pages: vec![StandalonePageContribution {
            id: "grill.canvas".to_string(),
            route: "/grill".to_string(),
            title: HashMap::from([("en".to_string(), "Grill Canvas".to_string())]),
            when: None,
        }],
        configuration: Some(json!({ "type": "object", "properties": {} })),
        public_routes: vec![PublicRouteContribution {
            prefix: "/s".to_string(),
            rate_limit_profile: Some("public_form".to_string()),
            when: Some("host.public_url_configured == true".to_string()),
        }],
    };
    grill.validate()?;

    let grill_roundtrip = ManifestV3::parse_lossless(&serde_json::to_string(&grill)?)?;
    assert_eq!(grill_roundtrip, grill);

    // Reject '*' activation event for non-G3 plugins
    let mut bad_star = grill.clone();
    bad_star.activation_events.push("*".to_string());
    assert!(bad_star.validate().is_err());

    // Allow '*' for G3 admin plugins
    let mut g3 = grill.clone();
    g3.grade = Some(PluginGrade::G3);
    g3.permissions.required_role = Some("admin".to_string());
    g3.activation_events = vec!["*".to_string()];
    g3.validate()?;

    // Reject invalid when clause inside contributes
    let mut bad_when = grill.clone();
    bad_when.contributes.menus[0].when = Some("eval('bad')".to_string());
    assert!(bad_when.validate().is_err());

    // Reject overlap between depends_on and optional_depends_on
    let mut overlap = grill;
    overlap.optional_depends_on.push("core.chat".to_string());
    assert!(overlap.validate().is_err());
    Ok(())
}

#[test]
fn semver_range_evaluation_covers_operators_and_prerelease()
-> Result<(), Box<dyn std::error::Error>> {
    let range = SemVerRange::parse(">=1.2.0 <2.0.0")?;
    assert!(range.matches(&SemVer::parse("1.2.0")?));
    assert!(range.matches(&SemVer::parse("1.9.9")?));
    assert!(!range.matches(&SemVer::parse("1.1.9")?));
    assert!(!range.matches(&SemVer::parse("2.0.0")?));

    let caret = SemVerRange::parse("^0.2.3 || ~1.4.0")?;
    assert!(caret.matches(&SemVer::parse("0.2.9")?));
    assert!(!caret.matches(&SemVer::parse("0.3.0")?));
    assert!(caret.matches(&SemVer::parse("1.4.5")?));
    assert!(!caret.matches(&SemVer::parse("1.5.0")?));
    assert!(SemVer::parse("1.0.0-alpha.1")? < SemVer::parse("1.0.0")?);
    assert!(SemVerRange::parse("").is_err());
    Ok(())
}

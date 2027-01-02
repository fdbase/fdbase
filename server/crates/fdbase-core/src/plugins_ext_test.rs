use chrono::Utc;
use fdbase_proto::dto::plugins::CORE_PLUGIN_WORKSPACE;

use super::*;

#[test]
fn installed_extension_summary_cascades_parent_plugin_disable_while_preserving_self() {
    let now = Utc::now();
    let ext = InstalledExtensionMeta {
        id: "ext.demo-notes".to_string(),
        slug: "demo-notes".to_string(),
        name: "Demo Notes".to_string(),
        description: "Demo".to_string(),
        parent_plugin: Some(CORE_PLUGIN_WORKSPACE.to_string()),
    };

    let mut org_states = HashMap::new();
    org_states.insert(
        CORE_PLUGIN_WORKSPACE.to_string(),
        StoredPluginState {
            enabled: false,
            updated_at: now,
            is_canonical: true,
        },
    );
    let space_states = HashMap::new();

    let cascaded = build_extension_summary(ext.clone(), &org_states, &space_states);
    assert!(cascaded.self_enabled);
    assert!(!cascaded.effective_enabled);
    assert!(!cascaded.enabled);

    org_states.insert(
        CORE_PLUGIN_WORKSPACE.to_string(),
        StoredPluginState {
            enabled: true,
            updated_at: now,
            is_canonical: true,
        },
    );
    let restored = build_extension_summary(ext, &org_states, &space_states);
    assert!(restored.self_enabled);
    assert!(restored.effective_enabled);
    assert!(restored.enabled);
}

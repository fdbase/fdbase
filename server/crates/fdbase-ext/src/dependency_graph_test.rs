use std::collections::HashSet;

use super::*;

fn node(
    id: &str,
    deps: &[&str],
    opt: &[&str],
    pack: &[&str],
    engine: Option<&str>,
) -> PluginDependencyNode {
    let to_vec = |xs: &[&str]| xs.iter().map(|s| (*s).to_string()).collect();
    PluginDependencyNode {
        id: id.to_string(),
        version: "1.0.0".to_string(),
        parent_plugin: None,
        depends_on: to_vec(deps),
        optional_depends_on: to_vec(opt),
        extension_pack: to_vec(pack),
        engines_fdbase: engine.map(ToString::to_string),
    }
}

#[test]
fn resolves_dag_engine_enable_disable_and_extension_packs() -> Result<(), Box<dyn std::error::Error>>
{
    let mut r = DependencyResolver::new();
    r.register(node("core.chat", &[], &[], &[], None));
    r.register(node("core.workspace", &[], &[], &[], None));
    r.register(node(
        "fdbase.grill",
        &["core.agent"],
        &["core.workspace"],
        &[],
        Some(">=1.2.0 <2.0.0"),
    ));
    r.register(node("ext.pack.research", &[], &[], &["fdbase.grill"], None));

    let topo = r.topological_sort()?;
    let pos = |k: &str| topo.iter().position(|x| x == k).ok_or("missing");
    assert!(pos("core.chat")? < pos("fdbase.grill")?);
    assert!(pos("fdbase.grill")? < pos("ext.pack.research")?);

    // Engine compatibility check blocks incompatible host version and passes compatible one
    assert!(matches!(
        r.plan_enable("fdbase.grill", &HashSet::new(), "1.1.0"),
        Err(DependencyError::IncompatibleEngine { .. })
    ));
    let plan = r.plan_enable("fdbase.grill", &HashSet::new(), "1.5.0")?;
    assert_eq!(plan.required_dependencies_to_enable, vec!["core.chat"]);
    assert_eq!(plan.enable_order, vec!["core.chat", "fdbase.grill"]);
    assert_eq!(plan.inactive_optional_dependencies, vec!["core.workspace"]);
    assert!(plan.requires_batch_confirmation);

    // Pack enable expands members + transitive hard dependencies
    let pack_plan = r.plan_enable("ext.pack.research", &HashSet::new(), "1.5.0")?;
    assert_eq!(pack_plan.pack_members_to_enable, vec!["fdbase.grill"]);
    assert_eq!(
        pack_plan.enable_order,
        vec!["core.chat", "fdbase.grill", "ext.pack.research"]
    );

    // Disable hard dependency cascades pause; optional dependency only degrades; pack never destroys members
    let enabled: HashSet<String> = [
        "core.chat",
        "core.workspace",
        "fdbase.grill",
        "ext.pack.research",
    ]
    .into_iter()
    .map(String::from)
    .collect();
    let dis_agent = r.plan_disable("core.agent", &enabled)?;
    assert_eq!(dis_agent.cascade_pause, vec!["fdbase.grill"]);
    assert!(dis_agent.has_downstream_impact);

    let dis_ws = r.plan_disable("core.workspace", &enabled)?;
    assert!(dis_ws.cascade_pause.is_empty());
    assert_eq!(dis_ws.degraded_optional_dependents, vec!["fdbase.grill"]);

    let dis_pack = r.plan_disable("ext.pack.research", &enabled)?;
    assert!(dis_pack.cascade_pause.is_empty());

    let exp = r.expand_extension_pack("ext.pack.research")?;
    assert_eq!(exp.members, vec!["fdbase.grill"]);
    assert!(!exp.uninstall_removes_members);
    Ok(())
}

#[test]
fn detects_cycles_and_missing_required_dependencies() {
    let mut cyc = DependencyResolver::new();
    cyc.register(node("ext.a", &["ext.b"], &[], &[], None));
    cyc.register(node("ext.b", &["ext.a"], &[], &[], None));
    assert!(matches!(
        cyc.topological_sort(),
        Err(DependencyError::CycleDetected { .. })
    ));

    let mut miss = DependencyResolver::new();
    miss.register(node("ext.x", &["ext.missing"], &[], &[], None));
    assert!(matches!(
        miss.plan_enable("ext.x", &HashSet::new(), "1.5.0"),
        Err(DependencyError::MissingRequiredDependencies { .. })
    ));
}

//! VSCode-grade plugin dependency graph resolver (ADR-0013 §2.1).

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fmt;

use fdbase_ext_schema::{ManifestV3, SemVer, SemVerRange, normalize_core_plugin_id};
use serde::{Deserialize, Serialize};

use DependencyError as E;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DependencyError {
    UnknownPlugin(String),
    CycleDetected {
        cycle: Vec<String>,
    },
    IncompatibleEngine {
        plugin_id: String,
        required: String,
        host_version: String,
    },
    InvalidSemVer(String),
    MissingRequiredDependencies {
        plugin_id: String,
        missing: Vec<String>,
    },
}
impl fmt::Display for DependencyError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnknownPlugin(id) => write!(f, "unknown plugin '{id}'"),
            Self::CycleDetected { cycle } => write!(f, "cycle: {}", cycle.join(" -> ")),
            Self::IncompatibleEngine {
                plugin_id: p,
                required: r,
                host_version: h,
            } => write!(f, "'{p}' needs '{r}', got '{h}'"),
            Self::InvalidSemVer(m) => write!(f, "invalid SemVer: {m}"),
            Self::MissingRequiredDependencies {
                plugin_id: p,
                missing: m,
            } => write!(f, "'{p}' missing: {}", m.join(", ")),
        }
    }
}
impl std::error::Error for DependencyError {}

macro_rules! dep_dto { ($($n:ident { $(pub $f:ident : $t:ty),* $(,)? });* $(;)?) => { $(#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)] pub struct $n { $(pub $f: $t),* })* }; }
dep_dto!(
    PluginDependencyNode { pub id: String, pub version: String, pub parent_plugin: Option<String>, pub depends_on: Vec<String>, pub optional_depends_on: Vec<String>, pub extension_pack: Vec<String>, pub engines_fdbase: Option<String> };
    EnablePlan { pub target_id: String, pub required_dependencies_to_enable: Vec<String>, pub pack_members_to_enable: Vec<String>, pub enable_order: Vec<String>, pub inactive_optional_dependencies: Vec<String>, pub requires_batch_confirmation: bool };
    DisablePlan { pub target_id: String, pub cascade_pause: Vec<String>, pub degraded_optional_dependents: Vec<String>, pub has_downstream_impact: bool };
    PackExpansion { pub pack_id: String, pub members: Vec<String>, pub missing_members: Vec<String>, pub uninstall_removes_members: bool }
);

fn norm(s: &str) -> String {
    normalize_core_plugin_id(s).into()
}
fn norm_v(xs: &[String]) -> Vec<String> {
    xs.iter().map(|s| norm(s)).collect()
}
fn norm_s(xs: &HashSet<String>) -> HashSet<String> {
    xs.iter().map(|s| norm(s)).collect()
}

impl From<&ManifestV3> for PluginDependencyNode {
    fn from(m: &ManifestV3) -> Self {
        Self {
            id: norm(&m.id),
            version: m.version.clone(),
            parent_plugin: m.parent_plugin.as_deref().map(norm),
            depends_on: norm_v(&m.depends_on),
            optional_depends_on: norm_v(&m.optional_depends_on),
            extension_pack: norm_v(&m.extension_pack),
            engines_fdbase: m.engines.fdbase.clone(),
        }
    }
}

#[derive(Debug, Default, Clone)]
pub struct DependencyResolver {
    nodes: BTreeMap<String, PluginDependencyNode>,
}
#[derive(Default)]
struct Walk {
    visiting: Vec<String>,
    visited: BTreeSet<String>,
    order: Vec<String>,
    missing: BTreeSet<String>,
    packs: BTreeSet<String>,
}

impl DependencyResolver {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }
    pub fn register(&mut self, mut n: PluginDependencyNode) {
        n.id = norm(&n.id);
        n.parent_plugin = n.parent_plugin.as_deref().map(norm);
        n.depends_on = norm_v(&n.depends_on);
        n.optional_depends_on = norm_v(&n.optional_depends_on);
        n.extension_pack = norm_v(&n.extension_pack);
        self.nodes.insert(n.id.clone(), n);
    }
    pub fn register_manifest(&mut self, m: &ManifestV3) {
        self.register(m.into());
    }

    pub fn check_engine_compatibility(&self, id: &str, host_ver: &str) -> Result<(), E> {
        let node = self.get(id)?;
        let Some(req) = &node.engines_fdbase else {
            return Ok(());
        };
        let host = SemVer::parse(host_ver).map_err(|e| E::InvalidSemVer(e.to_string()))?;
        let range = SemVerRange::parse(req).map_err(|e| E::InvalidSemVer(e.to_string()))?;
        if range.matches(&host) {
            return Ok(());
        }
        Err(E::IncompatibleEngine {
            plugin_id: node.id.clone(),
            required: req.clone(),
            host_version: host_ver.into(),
        })
    }

    pub fn topological_sort(&self) -> Result<Vec<String>, E> {
        let mut w = Walk::default();
        for id in self.nodes.keys() {
            self.walk(id, true, true, &mut w)?;
        }
        Ok(w.order)
    }

    pub fn plan_enable(
        &self,
        target_id: &str,
        enabled: &HashSet<String>,
        host_ver: &str,
    ) -> Result<EnablePlan, E> {
        let node = self.get(target_id)?;
        let (target, on, mut w) = (node.id.clone(), norm_s(enabled), Walk::default());
        self.walk(&target, true, true, &mut w)?;
        if !w.missing.is_empty() {
            return Err(E::MissingRequiredDependencies {
                plugin_id: target,
                missing: w.missing.into_iter().collect(),
            });
        }
        for id in &w.order {
            self.check_engine_compatibility(id, host_ver)?;
        }
        let enable_order: Vec<String> = w.order.into_iter().filter(|i| !on.contains(i)).collect();
        let (mut packs, mut reqs) = (Vec::new(), Vec::new());
        for id in &enable_order {
            if w.packs.contains(id) {
                packs.push(id.clone());
            } else if id != &target {
                reqs.push(id.clone());
            }
        }
        let mut opts = BTreeSet::new();
        for o in &node.optional_depends_on {
            if !on.contains(o) && !enable_order.contains(o) {
                opts.insert(o.clone());
            }
        }
        Ok(EnablePlan {
            target_id: target,
            requires_batch_confirmation: !reqs.is_empty() || !packs.is_empty(),
            required_dependencies_to_enable: reqs,
            pack_members_to_enable: packs,
            enable_order,
            inactive_optional_dependencies: opts.into_iter().collect(),
        })
    }

    pub fn plan_disable(&self, id: &str, enabled: &HashSet<String>) -> Result<DisablePlan, E> {
        let (target, on) = (self.get(id)?.id.clone(), norm_s(enabled));
        let mut rev: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
        for n in self.nodes.values() {
            for p in n.prereqs() {
                rev.entry(p).or_default().push(&n.id);
            }
        }
        let (mut hit, mut q) = (BTreeSet::new(), vec![target.as_str()]);
        while let Some(cur) = q.pop() {
            for &d in rev.get(cur).into_iter().flatten() {
                if on.contains(d) && hit.insert(d.to_string()) {
                    q.push(d);
                }
            }
        }
        let mut pause: Vec<String> = self.topological_sort()?.into_iter().rev().collect();
        pause.retain(|i| hit.contains(i));
        let mut deg = Vec::new();
        for n in self.nodes.values() {
            let soft = n.optional_depends_on.iter().any(|o| o == &target);
            if soft && on.contains(&n.id) && !hit.contains(&n.id) && n.id != target {
                deg.push(n.id.clone());
            }
        }
        Ok(DisablePlan {
            target_id: target,
            has_downstream_impact: !pause.is_empty(),
            cascade_pause: pause,
            degraded_optional_dependents: deg,
        })
    }

    pub fn expand_extension_pack(&self, pack_id: &str) -> Result<PackExpansion, E> {
        let (pack, mut w) = (self.get(pack_id)?.id.clone(), Walk::default());
        self.walk(&pack, false, true, &mut w)?;
        let members = w.order.into_iter().filter(|i| i != &pack).collect();
        Ok(PackExpansion {
            pack_id: pack,
            members,
            missing_members: w.missing.into_iter().collect(),
            uninstall_removes_members: false,
        })
    }

    fn get(&self, id: &str) -> Result<&PluginDependencyNode, E> {
        let k = normalize_core_plugin_id(id);
        self.nodes.get(k).ok_or_else(|| E::UnknownPlugin(k.into()))
    }

    fn walk(&self, id: &str, prereqs: bool, packs: bool, w: &mut Walk) -> Result<(), E> {
        if let Some(pos) = w.visiting.iter().position(|v| v == id) {
            let mut cycle = w.visiting[pos..].to_vec();
            cycle.push(id.into());
            return Err(E::CycleDetected { cycle });
        }
        if w.visited.contains(id) {
            return Ok(());
        }
        let Some(node) = self.nodes.get(id) else {
            w.missing.insert(id.into());
            return Ok(());
        };
        w.visiting.push(id.into());
        if prereqs {
            for d in node.prereqs() {
                self.walk(d, prereqs, packs, w)?;
            }
        }
        if packs {
            for m in &node.extension_pack {
                w.packs.insert(m.clone());
                self.walk(m, prereqs, packs, w)?;
            }
        }
        w.visiting.pop();
        w.visited.insert(id.into());
        w.order.push(id.into());
        Ok(())
    }
}

impl PluginDependencyNode {
    fn prereqs(&self) -> impl Iterator<Item = &str> {
        self.parent_plugin
            .as_deref()
            .into_iter()
            .chain(self.depends_on.iter().map(String::as_str))
    }
}

#[cfg(test)]
#[path = "dependency_graph_test.rs"]
mod tests;

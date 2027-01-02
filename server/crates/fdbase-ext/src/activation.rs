//! Lazy plugin activation scheduler and implicit event inference (ADR-0013 §2.3).

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use fdbase_ext_schema::{ManifestV3, PluginGrade};
use serde::{Deserialize, Serialize};

use ActivationError as E;
use ActivationState as S;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActivationState {
    Dormant,
    Activating,
    Active,
    Suspended,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ActivationError {
    UnknownPlugin(String),
    WildcardForbidden {
        plugin_id: String,
        grade: String,
    },
    InvalidTransition {
        plugin_id: String,
        from: ActivationState,
        to: ActivationState,
    },
}
impl fmt::Display for ActivationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::UnknownPlugin(id) => write!(f, "unknown plugin '{id}'"),
            Self::WildcardForbidden {
                plugin_id: p,
                grade: g,
            } => write!(f, "'*' forbidden for {g} '{p}'"),
            Self::InvalidTransition {
                plugin_id: p,
                from,
                to,
            } => write!(f, "'{p}': {from:?} -> {to:?}"),
        }
    }
}
impl std::error::Error for ActivationError {}

#[must_use]
pub fn infer_activation_events(m: &ManifestV3) -> BTreeSet<String> {
    let mut ev: BTreeSet<String> = m
        .activation_events
        .iter()
        .map(|s| s.trim().into())
        .filter(|s: &String| !s.is_empty())
        .collect();
    let c = &m.contributes;
    macro_rules! add {
        ($pfx:expr, $xs:expr, $f:ident) => {
            ev.extend($xs.iter().map(|x| format!("{}{}", $pfx, x.$f)));
        };
    }
    add!("onCommand:", c.commands, id);
    add!("onView:", c.views, id);
    add!("onView:widget.", c.home_widgets, id);
    add!("onView:page.", c.standalone_pages, id);
    add!("onNodeKind:", c.workspace_nodes, kind);
    add!("onNodeKind:embed.", c.editor_embeds, kind);
    add!("onChatParticipant:", c.chat_participants, id);
    add!("onChatParticipant:", c.chat_participants, handle);
    add!("onPublicRoute:", c.public_routes, prefix);
    if let Some(h) = &m.events {
        ev.extend(h.subscribes.iter().map(|t| format!("onEvent:{}", t.trim())));
    }
    ev
}

#[derive(Debug, Default, Clone)]
pub struct ActivationScheduler {
    entries: BTreeMap<String, (S, BTreeSet<String>)>,
}

impl ActivationScheduler {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }
    pub fn register(&mut self, m: &ManifestV3) -> Result<BTreeSet<String>, E> {
        let (events, grade) = (infer_activation_events(m), m.effective_grade());
        if events.contains("*") && grade != PluginGrade::G3 {
            return Err(E::WildcardForbidden {
                plugin_id: m.id.clone(),
                grade: grade.as_str().into(),
            });
        }
        self.entries
            .insert(m.id.clone(), (S::Dormant, events.clone()));
        Ok(events)
    }
    #[must_use]
    pub fn state_of(&self, id: &str) -> Option<S> {
        self.entries.get(id).map(|e| e.0)
    }
    #[must_use]
    pub fn events_of(&self, id: &str) -> Option<&BTreeSet<String>> {
        self.entries.get(id).map(|e| &e.1)
    }
    pub fn trigger(&mut self, event: &str) -> Vec<String> {
        let mut out = Vec::new();
        for (id, (st, evs)) in &mut self.entries {
            if matches!(st, S::Dormant | S::Suspended) && evs.iter().any(|d| matches_ev(d, event)) {
                *st = S::Activating;
                out.push(id.clone());
            }
        }
        out
    }
    pub fn mark_active(&mut self, id: &str) -> Result<(), E> {
        self.set(id, S::Active, Some(S::Activating))
    }
    pub fn mark_failed(&mut self, id: &str) -> Result<(), E> {
        self.set(id, S::Dormant, Some(S::Activating))
    }
    pub fn suspend(&mut self, id: &str) -> Result<(), E> {
        self.set(id, S::Suspended, Some(S::Active))
    }
    pub fn deactivate(&mut self, id: &str) -> Result<(), E> {
        self.set(id, S::Dormant, None)
    }
    fn set(&mut self, id: &str, to: S, expect: Option<S>) -> Result<(), E> {
        let e = self
            .entries
            .get_mut(id)
            .ok_or_else(|| E::UnknownPlugin(id.into()))?;
        if expect.is_some_and(|x| e.0 != x) {
            return Err(E::InvalidTransition {
                plugin_id: id.into(),
                from: e.0,
                to,
            });
        }
        e.0 = to;
        Ok(())
    }
}

fn matches_ev(decl: &str, inc: &str) -> bool {
    if decl == "*" || decl == inc {
        return true;
    }
    let (Some(dp), Some(ip)) = (
        decl.strip_prefix("onPublicRoute:"),
        inc.strip_prefix("onPublicRoute:"),
    ) else {
        return false;
    };
    let n = dp.trim_end_matches('/');
    if n.is_empty() {
        ip.starts_with('/')
    } else {
        ip == n || ip.strip_prefix(n).is_some_and(|r| r.starts_with('/'))
    }
}

#[cfg(test)]
#[path = "activation_test.rs"]
mod tests;

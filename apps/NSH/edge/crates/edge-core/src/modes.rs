//! Cross-agent permission mode partial-order mapping (`Modes::stand_in`).
//!
//! When a fallback chain hands off a turn from one agent harness to another,
//! [`Modes::stand_in`] guarantees that a read-only or manual-approval request
//! can NEVER silently escalate into a more permissive execution mode:
//! - Known modes form a strict total order: `ReadOnly < Ask < AutoEdit < FullAuto`.
//! - [`AgentMode::Unknown`] is incomparable and NEVER acts as a stand-in.
//! - If no target mode satisfies `candidate <= wanted`, [`ModeStandInError::ModeMissing`]
//!   (`MODE_MISSING`) is returned so the fallback router hands off to the next agent.

use std::cmp::Ordering;

use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Stable machine-readable error code returned when no safe stand-in mode exists.
pub const MODE_MISSING_CODE: &str = "MODE_MISSING";

/// Normalized cross-agent execution permission mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentMode {
    /// Strict read-only / planning mode; no filesystem writes or shell execution.
    ReadOnly,
    /// Manual HITL approval required before mutating actions.
    Ask,
    /// Workspace edits auto-approved; shell/network/external actions still gated.
    AutoEdit,
    /// Full autonomous execution within the active ceiling and OS sandbox.
    FullAuto,
    /// Unrecognized or unmapped vendor mode; NEVER participates in stand-in matching.
    Unknown,
}

impl AgentMode {
    /// Numeric permissiveness rank for known modes (`None` for [`Self::Unknown`]).
    #[must_use]
    pub const fn rank(self) -> Option<u8> {
        match self {
            Self::ReadOnly => Some(0),
            Self::Ask => Some(1),
            Self::AutoEdit => Some(2),
            Self::FullAuto => Some(3),
            Self::Unknown => None,
        }
    }

    /// Parses common vendor/wire mode strings across Claude, Codex, Gemini, OpenCode, and ZeroClaw.
    #[must_use]
    pub fn from_wire(raw: &str) -> Self {
        let normalized = raw.trim().to_ascii_lowercase().replace('-', "_");
        match normalized.as_str() {
            "read_only" | "readonly" | "plan" | "plan_only" | "inspect" => Self::ReadOnly,
            "ask" | "manual" | "suggest" | "default" | "on_request" | "untrusted" => Self::Ask,
            "auto_edit" | "autoedit" | "accept_edits" | "acceptedits" | "workspace_write" => {
                Self::AutoEdit
            }
            "full_auto" | "fullauto" | "bypass_permissions" | "bypasspermissions" | "yolo"
            | "danger_full_access" | "auto" => Self::FullAuto,
            _ => Self::Unknown,
        }
    }

    /// Canonical snake_case representation.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ReadOnly => "read_only",
            Self::Ask => "ask",
            Self::AutoEdit => "auto_edit",
            Self::FullAuto => "full_auto",
            Self::Unknown => "unknown",
        }
    }
}

impl PartialOrd for AgentMode {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        match (self.rank(), other.rank()) {
            (Some(lhs), Some(rhs)) => Some(lhs.cmp(&rhs)),
            _ => None,
        }
    }
}

/// Target agent mode descriptor pairing a vendor-native mode ID with its normalized [`AgentMode`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModeDescriptor {
    pub id: String,
    pub mode: AgentMode,
}

impl ModeDescriptor {
    #[must_use]
    pub fn new(id: impl Into<String>, mode: AgentMode) -> Self {
        Self {
            id: id.into(),
            mode,
        }
    }
}

/// Selected stand-in mode on a fallback target agent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StandInMatch {
    pub target_id: String,
    pub resolved_mode: AgentMode,
    pub exact: bool,
}

/// Failure returned when no safe stand-in mode exists for a cross-agent handoff.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum ModeStandInError {
    #[error("{MODE_MISSING_CODE}: no safe stand-in mode <= {wanted:?} among {available:?}")]
    ModeMissing {
        wanted: AgentMode,
        available: Vec<AgentMode>,
    },
}

impl ModeStandInError {
    /// Returns the stable error code (`"MODE_MISSING"`).
    #[must_use]
    pub const fn code(&self) -> &'static str {
        match self {
            Self::ModeMissing { .. } => MODE_MISSING_CODE,
        }
    }
}

/// Stateless cross-agent mode partial-order resolver.
pub struct Modes;

impl Modes {
    /// Selects the most permissive mode in `available` that is still `<= wanted`.
    ///
    /// Invariants:
    /// - Never escalates (`resolved <= wanted` always holds).
    /// - [`AgentMode::Unknown`] never acts as a stand-in and can never be satisfied.
    /// - Returns [`ModeStandInError::ModeMissing`] (`MODE_MISSING`) when no safe match exists.
    pub fn stand_in(
        wanted: AgentMode,
        available: &[AgentMode],
    ) -> Result<AgentMode, ModeStandInError> {
        if wanted == AgentMode::Unknown {
            return Err(ModeStandInError::ModeMissing {
                wanted,
                available: available.to_vec(),
            });
        }

        let best = available
            .iter()
            .copied()
            .filter(|candidate| {
                *candidate != AgentMode::Unknown
                    && matches!(
                        candidate.partial_cmp(&wanted),
                        Some(Ordering::Less | Ordering::Equal)
                    )
            })
            .max_by_key(|candidate| candidate.rank().unwrap_or(0));

        best.ok_or_else(|| ModeStandInError::ModeMissing {
            wanted,
            available: available.to_vec(),
        })
    }

    /// Descriptor-aware variant of [`Self::stand_in`] preserving the target vendor's native ID.
    pub fn stand_in_descriptor(
        wanted: AgentMode,
        available: &[ModeDescriptor],
    ) -> Result<StandInMatch, ModeStandInError> {
        if wanted == AgentMode::Unknown {
            return Err(ModeStandInError::ModeMissing {
                wanted,
                available: available.iter().map(|d| d.mode).collect(),
            });
        }

        let best = available
            .iter()
            .filter(|desc| {
                desc.mode != AgentMode::Unknown
                    && matches!(
                        desc.mode.partial_cmp(&wanted),
                        Some(Ordering::Less | Ordering::Equal)
                    )
            })
            .max_by_key(|desc| desc.mode.rank().unwrap_or(0));

        match best {
            Some(desc) => Ok(StandInMatch {
                target_id: desc.id.clone(),
                resolved_mode: desc.mode,
                exact: desc.mode == wanted,
            }),
            None => Err(ModeStandInError::ModeMissing {
                wanted,
                available: available.iter().map(|d| d.mode).collect(),
            }),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ALL_KNOWN: [AgentMode; 4] = [
        AgentMode::ReadOnly,
        AgentMode::Ask,
        AgentMode::AutoEdit,
        AgentMode::FullAuto,
    ];

    #[test]
    fn stand_in_full_matrix_never_escalates_and_picks_tightest_lower_bound() {
        for wanted in ALL_KNOWN {
            // Exact match always wins when all known modes are available.
            assert_eq!(Modes::stand_in(wanted, &ALL_KNOWN), Ok(wanted));

            // Single-candidate matrix: succeeds iff candidate <= wanted.
            for candidate in ALL_KNOWN {
                let res = Modes::stand_in(wanted, &[candidate]);
                if candidate <= wanted {
                    assert_eq!(res, Ok(candidate));
                } else {
                    let Err(err) = res else {
                        panic!(
                            "expected MODE_MISSING for wanted={wanted:?} candidate={candidate:?}"
                        );
                    };
                    assert_eq!(err.code(), MODE_MISSING_CODE);
                }
            }
        }
    }

    #[test]
    fn stand_in_selects_most_permissive_safe_downgrade() {
        assert_eq!(
            Modes::stand_in(AgentMode::FullAuto, &[AgentMode::ReadOnly, AgentMode::Ask]),
            Ok(AgentMode::Ask)
        );
        assert_eq!(
            Modes::stand_in(
                AgentMode::FullAuto,
                &[AgentMode::ReadOnly, AgentMode::AutoEdit, AgentMode::Unknown]
            ),
            Ok(AgentMode::AutoEdit)
        );
        assert_eq!(
            Modes::stand_in(
                AgentMode::AutoEdit,
                &[AgentMode::ReadOnly, AgentMode::FullAuto]
            ),
            Ok(AgentMode::ReadOnly)
        );
    }

    #[test]
    fn stand_in_rejects_escalation_from_readonly_or_ask() {
        let err_ro = Modes::stand_in(
            AgentMode::ReadOnly,
            &[AgentMode::Ask, AgentMode::AutoEdit, AgentMode::FullAuto],
        );
        assert!(matches!(err_ro, Err(ModeStandInError::ModeMissing { .. })));
        if let Err(err) = err_ro {
            assert_eq!(err.code(), MODE_MISSING_CODE);
        }

        let err_ask = Modes::stand_in(AgentMode::Ask, &[AgentMode::AutoEdit, AgentMode::FullAuto]);
        assert!(matches!(err_ask, Err(ModeStandInError::ModeMissing { .. })));
    }

    #[test]
    fn unknown_mode_never_acts_as_stand_in_or_target() {
        for wanted in ALL_KNOWN {
            let res = Modes::stand_in(wanted, &[AgentMode::Unknown]);
            assert!(matches!(res, Err(ModeStandInError::ModeMissing { .. })));
        }

        let wanted_unknown = Modes::stand_in(AgentMode::Unknown, &ALL_KNOWN);
        assert!(matches!(
            wanted_unknown,
            Err(ModeStandInError::ModeMissing { .. })
        ));
        assert_eq!(AgentMode::Unknown.partial_cmp(&AgentMode::ReadOnly), None);
        assert_eq!(AgentMode::Unknown.partial_cmp(&AgentMode::Unknown), None);
    }

    #[test]
    fn stand_in_descriptor_returns_native_id_and_exact_flag() {
        let descriptors = vec![
            ModeDescriptor::new("plan", AgentMode::ReadOnly),
            ModeDescriptor::new("on-request", AgentMode::Ask),
            ModeDescriptor::new("custom-unknown", AgentMode::Unknown),
        ];

        let exact = Modes::stand_in_descriptor(AgentMode::Ask, &descriptors);
        assert_eq!(
            exact,
            Ok(StandInMatch {
                target_id: "on-request".to_string(),
                resolved_mode: AgentMode::Ask,
                exact: true,
            })
        );

        let downgraded = Modes::stand_in_descriptor(AgentMode::FullAuto, &descriptors);
        assert_eq!(
            downgraded,
            Ok(StandInMatch {
                target_id: "on-request".to_string(),
                resolved_mode: AgentMode::Ask,
                exact: false,
            })
        );
    }

    #[test]
    fn from_wire_maps_vendor_modes_and_falls_back_to_unknown() {
        assert_eq!(AgentMode::from_wire("plan"), AgentMode::ReadOnly);
        assert_eq!(AgentMode::from_wire("on-request"), AgentMode::Ask);
        assert_eq!(AgentMode::from_wire("acceptEdits"), AgentMode::AutoEdit);
        assert_eq!(
            AgentMode::from_wire("bypassPermissions"),
            AgentMode::FullAuto
        );
        assert_eq!(AgentMode::from_wire("experimental_v9"), AgentMode::Unknown);
    }
}

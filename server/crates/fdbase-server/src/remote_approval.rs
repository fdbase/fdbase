//! ADR-0009 Agent Remote Approval Continuity (`Ask Fallback`, TOCTOU re-check, cross-device cancel).

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use chrono::{DateTime, Utc};
use fdbase_connect_proto::sha256_hex;
use fdbase_core::events::EventBus;
use fdbase_proto::dto::events::SystemEvent;
use fdbase_proto::sync::LockExt;
use fdbase_proto::{AppError, ApprovalId, OrgId, SpaceId};
use serde::{Deserialize, Serialize};
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AskTimeoutOutcome {
    ExpiredDeny,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AskFallbackPolicy {
    pub ttl: Duration,
    pub timeout_outcome: AskTimeoutOutcome,
    pub require_toctou_recheck: bool,
}
impl Default for AskFallbackPolicy {
    fn default() -> Self {
        Self {
            ttl: Duration::from_secs(300),
            timeout_outcome: AskTimeoutOutcome::ExpiredDeny,
            require_toctou_recheck: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteApprovalRequest {
    pub approval_id: ApprovalId,
    pub org_id: OrgId,
    pub space_id: SpaceId,
    pub title: String,
    pub state_digest: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SealedApprovalPush(pub ApprovalId, pub DateTime<Utc>, pub String);

pub trait SealedPushSink: Send + Sync + std::fmt::Debug {
    fn dispatch_sealed_push(&self, push: SealedApprovalPush);
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum ApprovalResolution {
    Approved {
        device_id: String,
        state_digest: String,
        rev: u64,
    },
    Denied {
        device_id: String,
        reason: String,
        rev: u64,
    },
    ExpiredDeny {
        reason: String,
        rev: u64,
    },
    ToctouMismatchRejected {
        expected_digest: String,
        actual_digest: String,
        rev: u64,
    },
}
impl ApprovalResolution {
    #[must_use]
    pub const fn is_approved(&self) -> bool {
        matches!(self, Self::Approved { .. })
    }
}

type PendingDec = (String, bool, Option<String>, Option<String>);
#[derive(Debug)]
enum Slot {
    Pending(Option<oneshot::Sender<PendingDec>>),
    Settled,
}

#[must_use]
pub fn compute_state_digest(resource_state: &[u8]) -> String {
    sha256_hex(resource_state)
}

#[derive(Debug)]
pub struct RemoteApprovalGuard {
    events: EventBus,
    push_sink: Mutex<Option<Arc<dyn SealedPushSink>>>,
    slots: Mutex<HashMap<ApprovalId, Slot>>,
}

impl RemoteApprovalGuard {
    #[must_use]
    pub fn new(events: EventBus) -> Self {
        Self {
            events,
            push_sink: Mutex::default(),
            slots: Mutex::default(),
        }
    }
    pub fn set_push_sink(&self, sink: Arc<dyn SealedPushSink>) {
        *self.push_sink.locked() = Some(sink);
    }
    #[must_use]
    pub fn pending_count(&self) -> usize {
        self.slots
            .locked()
            .values()
            .filter(|s| matches!(s, Slot::Pending(_)))
            .count()
    }

    pub async fn request_and_await<F: FnOnce() -> String>(
        &self,
        req: RemoteApprovalRequest,
        pol: &AskFallbackPolicy,
        cur_dig: F,
        cancel: &CancellationToken,
    ) -> ApprovalResolution {
        let ttl = chrono::Duration::from_std(pol.ttl).unwrap_or(chrono::Duration::seconds(300));
        let exp = Utc::now() + ttl;
        if let Some(s) = self.push_sink.locked().clone() {
            s.dispatch_sealed_push(SealedApprovalPush(
                req.approval_id,
                exp,
                req.state_digest.clone(),
            ));
        }
        let (tx, rx) = oneshot::channel();
        self.slots
            .locked()
            .insert(req.approval_id, Slot::Pending(Some(tx)));
        let dec = tokio::select! {
            biased;
            () = cancel.cancelled() => None,
            r = rx => r.ok(),
            () = tokio::time::sleep(pol.ttl) => None,
        };
        let rev = self.broadcast_cancel(&req);
        let res = match dec {
            None => {
                let reason = if cancel.is_cancelled() {
                    "host_cancelled".into()
                } else {
                    format!("ask_fallback_{:?}", pol.timeout_outcome)
                };
                ApprovalResolution::ExpiredDeny { reason, rev }
            }
            Some((device_id, false, note, _)) => ApprovalResolution::Denied {
                device_id,
                reason: note.unwrap_or_else(|| "denied_by_device".into()),
                rev,
            },
            Some((device_id, true, _, obs)) => {
                let act = if pol.require_toctou_recheck {
                    cur_dig()
                } else {
                    req.state_digest.clone()
                };
                let obs_bad = obs.as_deref().is_some_and(|o| o != req.state_digest);
                if pol.require_toctou_recheck && (act != req.state_digest || obs_bad) {
                    ApprovalResolution::ToctouMismatchRejected {
                        expected_digest: req.state_digest,
                        actual_digest: act,
                        rev,
                    }
                } else {
                    ApprovalResolution::Approved {
                        device_id,
                        state_digest: req.state_digest,
                        rev,
                    }
                }
            }
        };
        self.slots.locked().insert(req.approval_id, Slot::Settled);
        res
    }

    pub fn submit_decision(
        &self,
        id: ApprovalId,
        dev: &str,
        ok: bool,
        note: Option<String>,
        obs: Option<String>,
    ) -> Result<(), AppError> {
        match self.slots.locked().get_mut(&id) {
            Some(Slot::Pending(s)) => s
                .take()
                .ok_or_else(|| AppError::Conflict("decided".into()))?
                .send((dev.into(), ok, note, obs))
                .map_err(|_| AppError::Conflict("closed".into())),
            Some(Slot::Settled) => Err(AppError::Conflict("settled".into())),
            None => Err(AppError::NotFound("not pending".into())),
        }
    }

    fn broadcast_cancel(&self, r: &RemoteApprovalRequest) -> u64 {
        let rm = SystemEvent::Removed {
            org_id: r.org_id,
            space_id: Some(r.space_id),
            resource_kind: "pending_approval_card".into(),
            resource_id: r.approval_id.to_string(),
        };
        self.events.publish_sequenced(rm).0.rev
    }
}

//! Realtime organization- and space-scoped system events SSE endpoint with `?since=<rev>` /
//! `Last-Event-ID` resume and strict Space RBAC isolation.

use std::collections::{HashSet, VecDeque};
use std::convert::Infallible;
use std::time::Duration;

use axum::extract::{Query, State};
use axum::http::HeaderMap;
use axum::response::sse::{Event, KeepAlive, Sse};
use chrono::Utc;
use fdbase_core::events::{EventBus, ReplayDecision};
use fdbase_proto::dto::events::{SequencedEvent, SystemEvent};
use fdbase_proto::{ErrorBody, OrgId, Role, SpaceId, SpaceRole};
use futures_util::stream::{self, Stream};
use serde::Deserialize;
use tokio::sync::broadcast;
use tokio::time::{Interval, MissedTickBehavior};
use tokio_util::sync::CancellationToken;
use utoipa::IntoParams;

use crate::auth::AuthPrincipal;
use crate::error::ApiResult;
use crate::state::AppState;

const HEARTBEAT_INTERVAL_SECS: u64 = 15;
const LAST_EVENT_ID_HEADER: &str = "last-event-id";

/// Query parameters for `GET /api/v1/events/stream`.
#[derive(Debug, Default, Deserialize, IntoParams)]
pub struct EventsStreamQuery {
    /// Optional Bearer token for browser `EventSource`.
    pub token: Option<String>,
    /// Optional last received event revision for deterministic replay/resume.
    pub since: Option<u64>,
    /// Optional server boot ID from a previous `hello` frame to detect restarts.
    pub boot_id: Option<String>,
    /// Optional space ID filter (requires at least `Viewer` access to the space).
    pub space_id: Option<SpaceId>,
}

struct EventStreamState {
    org_id: OrgId,
    space_filter: Option<SpaceId>,
    /// `None` means org-level Owner/Admin (access to all spaces in `org_id`);
    /// `Some(set)` restricts space-scoped events to spaces in `set`.
    accessible_spaces: Option<HashSet<SpaceId>>,
    events: EventBus,
    pending: VecDeque<SequencedEvent>,
    rx: broadcast::Receiver<SequencedEvent>,
    last_sent_rev: u64,
    heartbeat: Interval,
    cancel: CancellationToken,
}

impl Drop for EventStreamState {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

/// Streams realtime organization- and space-scoped `SequencedEvent` notifications over SSE.
///
/// Supports `Authorization: Bearer <token>` or `?token=<token>` for browser `EventSource`,
/// plus `?since=<rev>` or the standard `Last-Event-ID` header for gapless reconnect replay.
#[utoipa::path(
    get,
    path = "/api/v1/events/stream",
    tag = "Events",
    security(("bearer_auth" = [])),
    params(EventsStreamQuery),
    responses(
        (status = 200, description = "SSE stream of SequencedEvent payloads", content_type = "text/event-stream"),
        (status = 401, description = "Unauthorized", body = ErrorBody),
        (status = 403, description = "Forbidden", body = ErrorBody),
        (status = 404, description = "Space not found", body = ErrorBody)
    )
)]
pub async fn events_stream(
    State(state): State<AppState>,
    AuthPrincipal(principal): AuthPrincipal,
    Query(query): Query<EventsStreamQuery>,
    headers: HeaderMap,
) -> ApiResult<Sse<impl Stream<Item = Result<Event, Infallible>>>> {
    let services = state.require_services()?;

    if let Some(space_id) = query.space_id {
        services
            .core
            .spaces
            .require_space_access(&principal, space_id, SpaceRole::Viewer)
            .await?;
    }

    let accessible_spaces = if matches!(principal.role, Role::Owner | Role::Admin) {
        None
    } else {
        Some(
            services
                .core
                .spaces
                .list_accessible_space_ids(&principal)
                .await?,
        )
    };

    let effective_since = query.since.or_else(|| parse_last_event_id(&headers));
    let client_boot_id = parse_boot_id_param(query.boot_id.as_deref());
    let events_bus = services.core.events.clone();
    let (pending, rx, last_sent_rev) = build_initial_queue(
        &events_bus,
        effective_since,
        client_boot_id,
        principal.org_id,
        query.space_id,
        accessible_spaces.as_ref(),
    );

    let cancel = state.shutdown.child_token();

    let mut heartbeat = tokio::time::interval(Duration::from_secs(HEARTBEAT_INTERVAL_SECS));
    heartbeat.set_missed_tick_behavior(MissedTickBehavior::Delay);

    let initial_state = EventStreamState {
        org_id: principal.org_id,
        space_filter: query.space_id,
        accessible_spaces,
        events: events_bus,
        pending,
        rx,
        last_sent_rev,
        heartbeat,
        cancel,
    };

    let sse_stream = stream::unfold(initial_state, |mut st| async move {
        loop {
            if st.cancel.is_cancelled() {
                return None;
            }
            if let Some(ev) = st.pending.pop_front() {
                let sse = encode_sequenced_event(&ev, st.events.boot_id());
                return Some((Ok::<Event, Infallible>(sse), st));
            }

            tokio::select! {
                biased;
                () = st.cancel.cancelled() => {
                    return None;
                }
                _ = st.heartbeat.tick() => {
                    let event = SequencedEvent {
                        rev: st.events.current_rev(),
                        event: SystemEvent::Heartbeat { timestamp: Utc::now() },
                    };
                    let sse = encode_sequenced_event(&event, st.events.boot_id());
                    return Some((Ok::<Event, Infallible>(sse), st));
                }
                recv_res = st.rx.recv() => {
                    match recv_res {
                        Ok(sequenced) => {
                            if sequenced.rev <= st.last_sent_rev {
                                continue;
                            }
                            st.last_sent_rev = sequenced.rev;
                            if event_visible_to_subscriber(
                                &sequenced.event,
                                st.org_id,
                                st.space_filter,
                                st.accessible_spaces.as_ref(),
                            ) {
                                let sse = encode_sequenced_event(&sequenced, st.events.boot_id());
                                return Some((Ok::<Event, Infallible>(sse), st));
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(skipped)) => {
                            tracing::debug!(skipped, org_id = %st.org_id, "events SSE subscriber lagged");
                            let (oldest_available_rev, current_rev) = st.events.rev_window();
                            let requested_since = st.last_sent_rev;
                            st.last_sent_rev = current_rev;
                            let resync = SequencedEvent {
                                rev: current_rev,
                                event: SystemEvent::ResyncRequired {
                                    requested_since,
                                    oldest_available_rev,
                                    current_rev,
                                },
                            };
                            let sse = encode_sequenced_event(&resync, st.events.boot_id());
                            return Some((Ok::<Event, Infallible>(sse), st));
                        }
                        Err(broadcast::error::RecvError::Closed) => {
                            return None;
                        }
                    }
                }
            }
        }
    });

    Ok(Sse::new(sse_stream).keep_alive(
        KeepAlive::new()
            .interval(Duration::from_secs(HEARTBEAT_INTERVAL_SECS))
            .text("keep-alive"),
    ))
}

fn parse_last_event_id(headers: &HeaderMap) -> Option<u64> {
    headers
        .get(LAST_EVENT_ID_HEADER)
        .and_then(|val| val.to_str().ok())
        .and_then(|raw| raw.trim().parse::<u64>().ok())
}

fn parse_boot_id_param(raw: Option<&str>) -> Option<uuid::Uuid> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(uuid::Uuid::parse_str(trimmed).unwrap_or_else(|_| uuid::Uuid::nil()))
}

fn build_initial_queue(
    events_bus: &EventBus,
    effective_since: Option<u64>,
    client_boot_id: Option<uuid::Uuid>,
    org_id: OrgId,
    space_filter: Option<SpaceId>,
    accessible_spaces: Option<&HashSet<SpaceId>>,
) -> (
    VecDeque<SequencedEvent>,
    broadcast::Receiver<SequencedEvent>,
    u64,
) {
    match events_bus.subscribe_since_with_boot(effective_since, client_boot_id) {
        ReplayDecision::Replay {
            boot_id,
            missed,
            rx,
            oldest_available_rev,
            current_rev,
        } => {
            let visible: Vec<SequencedEvent> = missed
                .into_iter()
                .filter(|ev| {
                    event_visible_to_subscriber(&ev.event, org_id, space_filter, accessible_spaces)
                })
                .collect();
            let mut queue = VecDeque::with_capacity(visible.len() + 1);
            queue.push_back(SequencedEvent {
                rev: current_rev,
                event: SystemEvent::Hello {
                    boot_id,
                    current_rev,
                    oldest_available_rev,
                    catch_up_count: visible.len() as u64,
                },
            });
            queue.extend(visible);
            (queue, rx, current_rev)
        }
        ReplayDecision::ResyncRequired {
            boot_id,
            requested_since,
            oldest_available_rev,
            current_rev,
            rx,
        } => {
            let mut queue = VecDeque::with_capacity(2);
            queue.push_back(SequencedEvent {
                rev: current_rev,
                event: SystemEvent::Hello {
                    boot_id,
                    current_rev,
                    oldest_available_rev,
                    catch_up_count: 0,
                },
            });
            queue.push_back(SequencedEvent {
                rev: current_rev,
                event: SystemEvent::ResyncRequired {
                    requested_since,
                    oldest_available_rev,
                    current_rev,
                },
            });
            (queue, rx, current_rev)
        }
    }
}

fn event_scope(event: &SystemEvent) -> (Option<OrgId>, Option<SpaceId>) {
    match event {
        SystemEvent::ApprovalCreated { approval, .. }
        | SystemEvent::ApprovalDecided { approval, .. } => {
            (Some(approval.org_id), Some(approval.space_id))
        }
        SystemEvent::ConversationUpdated { conversation, .. } => {
            (Some(conversation.org_id), Some(conversation.space_id))
        }
        SystemEvent::WorkspaceTreeUpdated {
            org_id: ev_org,
            space_id,
            ..
        }
        | SystemEvent::TableUpdated {
            org_id: ev_org,
            space_id,
            ..
        }
        | SystemEvent::BotReplyDelta {
            org_id: ev_org,
            space_id,
            ..
        }
        | SystemEvent::BotThinkingDelta {
            org_id: ev_org,
            space_id,
            ..
        }
        | SystemEvent::BotToolStep {
            org_id: ev_org,
            space_id,
            ..
        }
        | SystemEvent::BotActivity {
            org_id: ev_org,
            space_id,
            ..
        } => (Some(*ev_org), Some(*space_id)),
        SystemEvent::Removed {
            org_id: ev_org,
            space_id,
            ..
        } => (Some(*ev_org), *space_id),
        SystemEvent::Hello { .. }
        | SystemEvent::UpdateAvailable { .. }
        | SystemEvent::UpdaterAvailable { .. }
        | SystemEvent::UpdaterDownloading { .. }
        | SystemEvent::UpdaterVerified { .. }
        | SystemEvent::UpdaterCompleted { .. }
        | SystemEvent::UpdaterRolledBack { .. }
        | SystemEvent::UpdaterFailed { .. }
        | SystemEvent::Heartbeat { .. }
        | SystemEvent::ResyncRequired { .. } => (None, None),
    }
}

fn event_visible_to_subscriber(
    event: &SystemEvent,
    org_id: OrgId,
    space_filter: Option<SpaceId>,
    accessible_spaces: Option<&HashSet<SpaceId>>,
) -> bool {
    let (ev_org_id, ev_space_id) = event_scope(event);

    if let Some(ev_org) = ev_org_id
        && ev_org != org_id
    {
        return false;
    }

    if let Some(ev_space) = ev_space_id {
        if let Some(filter_space) = space_filter
            && ev_space != filter_space
        {
            return false;
        }
        if let Some(allowed) = accessible_spaces
            && !allowed.contains(&ev_space)
        {
            return false;
        }
    }

    true
}

fn serialize_sequenced_event(event: &SequencedEvent, boot_id: uuid::Uuid) -> String {
    if let SystemEvent::ResyncRequired {
        requested_since,
        oldest_available_rev,
        current_rev,
    } = &event.event
    {
        return serde_json::json!({
            "rev": event.rev,
            "type": "resync_required",
            "boot_id": boot_id,
            "requested_since": requested_since,
            "oldest_available_rev": oldest_available_rev,
            "current_rev": current_rev,
        })
        .to_string();
    }
    serde_json::to_string(event).unwrap_or_else(|_| {
        format!(
            r#"{{"rev":{},"type":"heartbeat","timestamp":"{}"}}"#,
            event.rev,
            Utc::now().to_rfc3339()
        )
    })
}

fn encode_sequenced_event(event: &SequencedEvent, boot_id: uuid::Uuid) -> Event {
    let payload = serialize_sequenced_event(event, boot_id);
    Event::default()
        .id(event.rev.to_string())
        .event("system")
        .data(payload)
}

#[cfg(test)]
mod tests {
    use axum::http::HeaderValue;

    use super::*;

    #[test]
    fn parse_last_event_id_handles_valid_and_invalid_headers() {
        let mut headers = HeaderMap::new();
        assert_eq!(parse_last_event_id(&headers), None);

        headers.insert(LAST_EVENT_ID_HEADER, HeaderValue::from_static(" 42 "));
        assert_eq!(parse_last_event_id(&headers), Some(42));

        headers.insert(
            LAST_EVENT_ID_HEADER,
            HeaderValue::from_static("not-a-number"),
        );
        assert_eq!(parse_last_event_id(&headers), None);
    }

    #[test]
    fn visibility_enforces_org_and_space_isolation() {
        let (org_a, org_b) = (OrgId::new(), OrgId::new());
        let (space_1, space_2) = (SpaceId::new(), SpaceId::new());
        let allowed: HashSet<SpaceId> = [space_1].into_iter().collect();
        let mk = |org_id, space_id, kind: &str| SystemEvent::Removed {
            org_id,
            space_id,
            resource_kind: kind.to_string(),
            resource_id: "id".to_string(),
        };
        let (s1, s2, ob, ow) = (
            mk(org_a, Some(space_1), "conversation"),
            mk(org_a, Some(space_2), "kb_document"),
            mk(org_b, Some(space_1), "table"),
            mk(org_a, None, "org_item"),
        );
        let vis = |ev, f, a| event_visible_to_subscriber(ev, org_a, f, a);
        assert!(vis(&s1, None, Some(&allowed)));
        assert!(!vis(&s2, None, Some(&allowed)));
        assert!(!vis(&ob, None, Some(&allowed)));
        assert!(vis(&ow, Some(space_1), Some(&allowed)));
        assert!(vis(&s2, None, None));
        assert!(!vis(&s2, Some(space_1), None));
        assert!(!vis(&ob, None, None));
        let upd = SystemEvent::UpdateAvailable {
            version: "1.0.0".to_string(),
        };
        assert!(vis(&upd, Some(space_1), Some(&allowed)));
    }

    #[test]
    fn bot_events_enforce_strict_org_and_space_rbac_isolation() {
        use fdbase_proto::dto::events::AttentionDot;

        let (org_a, org_b) = (OrgId::new(), OrgId::new());
        let (space_1, space_2) = (SpaceId::new(), SpaceId::new());
        let (thread_id, bot_id) = (uuid::Uuid::new_v4(), uuid::Uuid::new_v4());
        let allowed: HashSet<SpaceId> = [space_1].into_iter().collect();
        let only_s2: HashSet<SpaceId> = [space_2].into_iter().collect();
        let events = vec![
            SystemEvent::BotReplyDelta {
                org_id: org_a,
                space_id: space_1,
                thread_id,
                bot_id,
                bot_slug: "analyst".to_string(),
                bot_name: "分析师".to_string(),
                delta: "chunk".to_string(),
                done: false,
            },
            SystemEvent::BotThinkingDelta {
                org_id: org_a,
                space_id: space_1,
                room_id: thread_id,
                bot_id,
                message_id: uuid::Uuid::new_v4(),
                delta: "thinking...".to_string(),
                done: false,
                thread_id: Some(thread_id),
                bot_slug: Some("analyst".to_string()),
            },
            SystemEvent::BotToolStep {
                org_id: org_a,
                space_id: space_1,
                thread_id,
                bot_id,
                bot_slug: "analyst".to_string(),
                tool_name: "kb_search_documents".to_string(),
                summary: "正在检索空间知识库".to_string(),
                status: "running".to_string(),
                approval_id: None,
            },
            SystemEvent::BotActivity {
                org_id: org_a,
                space_id: space_1,
                thread_id: Some(thread_id),
                bot_id: Some(bot_id),
                action: "message_posted".to_string(),
                summary: "Bot 已回复".to_string(),
                attention_dot: AttentionDot::Unread,
            },
        ];

        for ev in &events {
            assert_eq!(event_scope(ev), (Some(org_a), Some(space_1)));
            assert!(event_visible_to_subscriber(ev, org_a, None, Some(&allowed)));
            assert!(event_visible_to_subscriber(
                ev,
                org_a,
                Some(space_1),
                Some(&allowed)
            ));
            assert!(!event_visible_to_subscriber(
                ev,
                org_a,
                Some(space_2),
                Some(&allowed)
            ));
            assert!(!event_visible_to_subscriber(
                ev,
                org_a,
                None,
                Some(&only_s2)
            ));
            assert!(!event_visible_to_subscriber(ev, org_b, None, None));
        }
    }

    #[test]
    fn initial_queue_emits_hello_first_and_resync_on_boot_id_mismatch() {
        let bus = EventBus::new();
        let org = OrgId::new();
        let ev = SystemEvent::UpdateAvailable {
            version: "1.0.0".to_string(),
        };
        let _ = bus.publish(ev.clone());
        let _ = bus.publish(ev);

        let stale_boot = uuid::Uuid::new_v4();
        let (queue, _rx, last_rev) =
            build_initial_queue(&bus, Some(1), Some(stale_boot), org, None, None);
        assert_eq!((last_rev, queue.len()), (2, 2));
        assert!(matches!(
            queue[0].event,
            SystemEvent::Hello { boot_id, current_rev: 2, catch_up_count: 0, .. } if boot_id == bus.boot_id()
        ));
        assert!(matches!(
            queue[1].event,
            SystemEvent::ResyncRequired {
                requested_since: 1,
                current_rev: 2,
                ..
            }
        ));
        let raw = serialize_sequenced_event(&queue[1], bus.boot_id());
        let parsed: serde_json::Value = serde_json::from_str(&raw).expect("valid resync json");
        assert_eq!(parsed["boot_id"], bus.boot_id().to_string());
        assert_eq!(parsed["current_rev"], 2);

        // Second reconnect with the new boot_id and current_rev emits Hello only (no resync).
        let (q2, _rx2, last_rev2) =
            build_initial_queue(&bus, Some(2), Some(bus.boot_id()), org, None, None);
        assert_eq!((last_rev2, q2.len()), (2, 1));
        assert!(matches!(
            q2[0].event,
            SystemEvent::Hello {
                catch_up_count: 0,
                ..
            }
        ));
    }

    #[test]
    fn updater_lifecycle_events_are_host_scoped_and_serialize_with_dot_tags() {
        let org = OrgId::new();
        let space = SpaceId::new();
        let allowed: HashSet<SpaceId> = [space].into_iter().collect();
        let boot_id = uuid::Uuid::new_v4();

        let events = vec![
            SystemEvent::UpdaterAvailable {
                target: "server".to_string(),
                channel: "stable".to_string(),
                current_version: "1.0.0".to_string(),
                latest_version: "1.1.0".to_string(),
                published_at: None,
                notes_summary: "Security update".to_string(),
            },
            SystemEvent::UpdaterDownloading {
                job_id: "j1".to_string(),
                target_version: "1.1.0".to_string(),
                source_url: "https://fdbase.com/releases/v1.1.0/fdbase.tar.gz".to_string(),
                size_bytes: Some(1024),
            },
            SystemEvent::UpdaterVerified {
                job_id: "j1".to_string(),
                target_version: "1.1.0".to_string(),
                verified_sha256: "a".repeat(64),
            },
            SystemEvent::UpdaterCompleted {
                job_id: "j1".to_string(),
                from_version: "1.0.0".to_string(),
                to_version: "1.1.0".to_string(),
                duration_ms: 420,
            },
            SystemEvent::UpdaterRolledBack {
                job_id: "j2".to_string(),
                from_version: "1.1.0".to_string(),
                to_version: "1.0.0".to_string(),
                reason: "health probe failed".to_string(),
                backup_ref: "fdbased.bak".to_string(),
            },
            SystemEvent::UpdaterFailed {
                job_id: None,
                phase: "checking".to_string(),
                error_code: "check_failed".to_string(),
                sanitized_message: "manifest fetch failed".to_string(),
            },
        ];

        for (idx, ev) in events.into_iter().enumerate() {
            assert_eq!(event_scope(&ev), (None, None));
            assert!(event_visible_to_subscriber(
                &ev,
                org,
                Some(space),
                Some(&allowed)
            ));
            let expected_tag = ev.event_type_name();
            let raw = serialize_sequenced_event(
                &SequencedEvent {
                    rev: (idx + 1) as u64,
                    event: ev,
                },
                boot_id,
            );
            let parsed: serde_json::Value = serde_json::from_str(&raw).expect("valid updater json");
            assert_eq!(parsed["type"], expected_tag);
            assert_eq!(parsed["rev"], (idx + 1) as u64);
        }
    }
}

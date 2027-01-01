//! Pluggable L3 chat & agent business module backed by PostgreSQL 17.
//!
//! `fdbase-mod-chat` stays decoupled from `fdbase-core` by communicating through the async bridge
//! traits in [`bridge`] (`ChatLlmBridge`, `ChatApprovalBridge`, `ChatEventBridge`).

pub mod bridge;
mod domain;
pub mod guard;
pub mod p02;
mod react;
mod repo;
mod repo_p02;
pub mod service;
pub mod zeroclaw;
mod zeroclaw_adapters;

pub use bridge::{
    BoxFuture, ChatApprovalBridge, ChatCitationContext, ChatEventBridge, ChatHistoryMessage,
    ChatLlmBridge, ChatToolBridge, LlmStreamChunk, LlmToolCall, LlmTurnMessage, LlmTurnOutput,
    MockChatBridges, StreamUsage,
};
pub use fdbase_proto::dto::chat::{
    ChatStreamEvent, ConversationSummary, CreateConversationRequest, MessageView,
    SendMessageRequest, TokenUsage, UpdateConversationRequest,
};
pub use guard::{GuardDecision, MAX_REACT_STEPS, RepeatToolGuard, canonical_json};
pub use p02::{
    ATTACHMENTS_CONTEXT_HEADER, ChatAttachment, ChatAttachmentKind, ChatMessageSearchHit,
    CompactionRecord, MAX_WORKSPACE_REFS_PER_MESSAGE, ParsedWorkspaceRef, RichMessageContext,
    SearchMessagesResult, WORKSPACE_REFS_CONTEXT_HEADER, WorkspaceRefContext, WorkspaceRefKind,
    attach_compaction_metadata, attachments_metadata_json, build_attachments_system_context,
    build_search_snippet, build_workspace_refs_system_context, escape_like_pattern,
    extract_compaction_record, parse_workspace_ref_uri, should_auto_title,
    suggest_conversation_title, truncate_utf8, validate_and_normalize_attachments,
    workspace_refs_metadata_json,
};
pub use service::{
    ApprovalTrigger, ChatService, ToolTraceStep, compact_history_for_llm,
    compact_history_with_report, detect_approval_trigger, detect_tool_command, make_preview,
};
pub use zeroclaw::{ChatEngine, ENV_CHAT_ENGINE, ZeroClawChatOptions};

use fdbase_proto::{FdbModule, ModuleMeta};

/// Pluggable L3 chat & agent business module descriptor.
#[derive(Debug, Default, Clone)]
pub struct ChatModule;

impl ChatModule {
    pub const MODULE_ID: &'static str = "chat";

    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl FdbModule for ChatModule {
    fn meta(&self) -> ModuleMeta {
        ModuleMeta {
            id: Self::MODULE_ID,
            name: "Chat & Agent",
            version: env!("CARGO_PKG_VERSION"),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::time::Duration;

    use chrono::Utc;
    use fdbase_platform::db::DbPool;
    use fdbase_proto::dto::approvals::{ApprovalSummary, CreateApprovalRequest};
    use fdbase_proto::dto::events::SystemEvent;
    use fdbase_proto::{
        AppError, ApprovalId, ApprovalRiskLevel, ApprovalStatus, ConversationId, MessageRole,
        MessageStatus, OrgId, Principal, Role, SessionId, SpaceId, UserId,
    };
    use tokio::sync::mpsc;
    use tokio_util::sync::CancellationToken;
    use uuid::Uuid;

    use super::*;
    use crate::service::{StreamDriveOutcome, drive_llm_stream};

    fn test_principal(org_id: OrgId, user_id: UserId) -> Principal {
        Principal {
            user_id,
            org_id,
            role: Role::Owner,
            email: "owner@fdbase.local".to_string(),
            display_name: "Test Owner".to_string(),
            session_id: SessionId::new(),
        }
    }

    #[test]
    fn chat_module_implements_fdb_module_contract() -> Result<(), Box<dyn std::error::Error>> {
        let module = ChatModule::new();
        let meta = module.meta();
        assert_eq!(meta.id, "chat");
        assert_eq!(meta.name, "Chat & Agent");
        assert!(!meta.version.is_empty());
        module.on_shutdown()?;
        Ok(())
    }

    #[test]
    fn detect_approval_trigger_parses_approve_and_action_commands()
    -> Result<(), Box<dyn std::error::Error>> {
        assert!(detect_approval_trigger("Hello, how are you?").is_none());
        assert!(detect_approval_trigger("/approved something").is_none());

        let manual = detect_approval_trigger("/approve Rotate production API keys")
            .ok_or("expected /approve trigger")?;
        assert_eq!(manual.action_kind, "chat.manual_approval");
        assert_eq!(manual.title, "Rotate production API keys");
        assert_eq!(manual.risk_level, ApprovalRiskLevel::High);

        let critical = detect_approval_trigger("/ACTION deploy v0.2.0 to prod cluster")
            .ok_or("expected /action trigger")?;
        assert_eq!(critical.action_kind, "chat.high_risk_action");
        assert_eq!(critical.risk_level, ApprovalRiskLevel::Critical);
        assert!(critical.title.contains("deploy v0.2.0"));

        let medium_high = detect_approval_trigger("/action restart staging cache")
            .ok_or("expected /action trigger")?;
        assert_eq!(medium_high.risk_level, ApprovalRiskLevel::High);
        Ok(())
    }

    #[test]
    fn make_preview_collapses_whitespace_and_truncates_utf8_safely() {
        assert_eq!(make_preview("  hello\n\tworld  "), "hello world");
        let long_cjk = "测试消息".repeat(40);
        let preview = make_preview(&long_cjk);
        assert!(preview.ends_with('…'));
        assert_eq!(preview.chars().count(), 121);
    }

    #[tokio::test]
    async fn unit_stream_cancellation_stops_immediately_and_preserves_partial()
    -> Result<(), Box<dyn std::error::Error>> {
        let org_id = OrgId::new();
        let principal = test_principal(org_id, UserId::new());
        let space_id = SpaceId::new();

        let mock = MockChatBridges::new()
            .with_chunks(vec![
                "chunk-1 ".to_string(),
                "chunk-2 ".to_string(),
                "chunk-3 ".to_string(),
                "chunk-4 ".to_string(),
            ])
            .with_chunk_delay(Duration::from_millis(60));

        let cancel = CancellationToken::new();
        let cancel_clone = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(95)).await;
            cancel_clone.cancel();
        });

        let (stream_tx, mut stream_rx) = mpsc::channel(16);
        let outcome = drive_llm_stream(
            &mock,
            &principal,
            space_id,
            None,
            None,
            vec![ChatHistoryMessage {
                role: MessageRole::User,
                content: "Stream slowly".to_string(),
            }],
            &cancel,
            &stream_tx,
        )
        .await;

        drop(stream_tx);
        let mut received = Vec::new();
        while let Some(ev) = stream_rx.recv().await {
            received.push(ev);
        }

        match outcome {
            StreamDriveOutcome::Cancelled { partial_content } => {
                assert!(
                    partial_content.starts_with("chunk-1"),
                    "expected at least chunk-1 before cancellation, got '{partial_content}'"
                );
                assert!(
                    !partial_content.contains("chunk-4"),
                    "stream should have stopped before chunk-4"
                );
                assert!(!received.is_empty());
            }
            other => {
                return Err(format!("expected Cancelled outcome, got {other:?}").into());
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn unit_mock_approval_bridge_records_approve_trigger()
    -> Result<(), Box<dyn std::error::Error>> {
        let org_id = OrgId::new();
        let principal = test_principal(org_id, UserId::new());
        let space_id = SpaceId::new();
        let conv_id = ConversationId::new();
        let mock = MockChatBridges::new();

        let trigger = detect_approval_trigger("/approve Drop legacy analytics table")
            .ok_or("expected approval trigger")?;
        let approval = mock
            .request_approval(
                &principal,
                CreateApprovalRequest {
                    space_id,
                    conversation_id: Some(conv_id),
                    action_kind: trigger.action_kind,
                    title: trigger.title,
                    summary: trigger.summary,
                    payload_json: Some(trigger.payload_json),
                    risk_level: Some(trigger.risk_level),
                    expires_at: None,
                },
            )
            .await?;

        assert_eq!(approval.org_id, org_id);
        assert_eq!(approval.space_id, space_id);
        assert_eq!(approval.conversation_id, Some(conv_id));
        assert_eq!(approval.status, ApprovalStatus::Pending);
        assert_eq!(mock.recorded_approval_requests().len(), 1);
        assert_eq!(mock.created_approvals().len(), 1);
        Ok(())
    }

    /// PG17-backed approval bridge used only in integration tests so `messages.approval_id`
    /// satisfies the real foreign-key constraint on `approvals(id)`.
    struct PgTestApprovalBridge {
        db: DbPool,
    }

    impl ChatApprovalBridge for PgTestApprovalBridge {
        fn request_approval<'a>(
            &'a self,
            principal: &'a Principal,
            req: CreateApprovalRequest,
        ) -> BoxFuture<'a, Result<ApprovalSummary, AppError>> {
            let db = self.db.clone();
            let org_id = principal.org_id;
            let requested_by = principal.user_id;

            Box::pin(async move {
                let risk = req.risk_level.unwrap_or(ApprovalRiskLevel::High);
                let payload = req.payload_json.unwrap_or_else(|| serde_json::json!({}));
                let row = sqlx::query(
                    r"
                    INSERT INTO approvals (
                        org_id, space_id, conversation_id, requested_by,
                        action_kind, title, summary, payload_json, risk_level, status, expires_at
                    )
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'pending', $10)
                    RETURNING id, created_at
                    ",
                )
                .bind(org_id.as_uuid())
                .bind(req.space_id.as_uuid())
                .bind(req.conversation_id.map(|id| id.as_uuid()))
                .bind(requested_by.as_uuid())
                .bind(&req.action_kind)
                .bind(&req.title)
                .bind(&req.summary)
                .bind(&payload)
                .bind(risk.as_str())
                .bind(req.expires_at)
                .fetch_one(db.pool())
                .await
                .map_err(|err| AppError::Internal(format!("test approval insert failed: {err}")))?;

                let id: Uuid = sqlx::Row::try_get(&row, "id")
                    .map_err(|err| AppError::Internal(err.to_string()))?;
                let created_at: chrono::DateTime<Utc> = sqlx::Row::try_get(&row, "created_at")
                    .map_err(|err| AppError::Internal(err.to_string()))?;

                Ok(ApprovalSummary {
                    id: ApprovalId::from_uuid(id),
                    org_id,
                    space_id: req.space_id,
                    conversation_id: req.conversation_id,
                    requested_by: Some(requested_by),
                    action_kind: req.action_kind,
                    title: req.title,
                    summary: req.summary,
                    payload_json: payload,
                    risk_level: risk,
                    status: ApprovalStatus::Pending,
                    decided_by: None,
                    decision_note: None,
                    decided_at: None,
                    expires_at: req.expires_at,
                    created_at,
                })
            })
        }
    }

    async fn seed_org_user_space(
        db: &DbPool,
        suffix: &str,
    ) -> Result<(Principal, SpaceId), Box<dyn std::error::Error>> {
        let org_id = OrgId::new();
        let user_id = UserId::new();
        let space_id = SpaceId::new();

        sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3)")
            .bind(org_id.as_uuid())
            .bind(format!("chat-test-org-{suffix}"))
            .bind(format!("Chat Test Org {suffix}"))
            .execute(db.pool())
            .await?;

        sqlx::query(
            "INSERT INTO users (id, org_id, email, display_name, password_hash, role) VALUES ($1, $2, $3, $4, $5, 'owner')",
        )
        .bind(user_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("owner-{suffix}@fdbase.local"))
        .bind("Chat Owner")
        .bind("argon2-placeholder")
        .execute(db.pool())
        .await?;

        sqlx::query(
            "INSERT INTO spaces (id, org_id, slug, name, created_by) VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(space_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("space-{suffix}"))
        .bind("Engineering")
        .bind(user_id.as_uuid())
        .execute(db.pool())
        .await?;

        Ok((test_principal(org_id, user_id), space_id))
    }

    #[tokio::test]
    async fn pg17_chat_service_end_to_end_when_database_url_set()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = fdbase_platform::db::resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 4).await?;
        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        let _ = db.run_migrations(&migrations_dir, "0.1.0").await?;

        let suffix = Uuid::new_v4().simple().to_string();
        let (principal, space_id) = seed_org_user_space(&db, &suffix).await?;
        let (other_principal, _other_space_id) =
            seed_org_user_space(&db, &format!("other-{suffix}")).await?;

        let service = ChatService::new(db.clone());
        let pg_approvals: Arc<dyn ChatApprovalBridge> =
            Arc::new(PgTestApprovalBridge { db: db.clone() });

        // 1. Conversation CRUD & org isolation
        let conv = service
            .create_conversation(
                &principal,
                CreateConversationRequest {
                    space_id,
                    title: Some("Release Planning".to_string()),
                    agent_name: Some("Ops Copilot".to_string()),
                    agent_color: Some("#10b981".to_string()),
                    provider_id: None,
                    model_override: Some("gpt-4o-mini".to_string()),
                },
            )
            .await?;
        assert_eq!(conv.title, "Release Planning");
        assert_eq!(conv.agent_name, "Ops Copilot");
        assert_eq!(conv.pending_approval_count, 0);
        assert!(conv.pending_approval_title.is_none());

        // Cross-org access must be blocked with NotFound
        let cross_org = service.get_conversation(&other_principal, conv.id).await;
        assert!(matches!(cross_org, Err(AppError::NotFound(_))));

        // Update conversation
        let updated = service
            .update_conversation(
                &principal,
                conv.id,
                UpdateConversationRequest {
                    title: Some("Release Planning v0.1".to_string()),
                    provider_id: None,
                    model_override: Some("gpt-4o".to_string()),
                },
            )
            .await?;
        assert_eq!(updated.title, "Release Planning v0.1");
        assert_eq!(updated.model_override.as_deref(), Some("gpt-4o"));

        // 2. Normal streaming turn + SystemEvent::ConversationUpdated
        let mock_bridges = Arc::new(
            MockChatBridges::new().with_chunks(vec!["Plan ".to_string(), "ready!".to_string()]),
        );
        let (tx1, mut rx1) = mpsc::channel(16);
        let reply1 = service
            .send_message_stream(
                &principal,
                conv.id,
                SendMessageRequest {
                    content: "Draft our release checklist".to_string(),
                    reply_to_id: None,
                    provider_id: None,
                    model_override: None,
                    referenced_doc_ids: Vec::new(),
                    reasoning_effort: None,
                },
                CancellationToken::new(),
                mock_bridges.clone(),
                Arc::clone(&pg_approvals),
                mock_bridges.clone(),
                tx1,
            )
            .await?;

        assert_eq!(reply1.role, MessageRole::Assistant);
        assert_eq!(reply1.status, MessageStatus::Completed);
        assert_eq!(reply1.content, "Plan ready!");

        let mut events1 = Vec::new();
        while let Ok(ev) = rx1.try_recv() {
            events1.push(ev);
        }
        assert!(matches!(
            events1.first(),
            Some(ChatStreamEvent::MessageStarted { .. })
        ));
        assert!(matches!(
            events1.last(),
            Some(ChatStreamEvent::Completed { usage: Some(_), .. })
        ));
        assert!(
            mock_bridges
                .recorded_events()
                .iter()
                .any(|ev| matches!(ev, SystemEvent::ConversationUpdated { .. }))
        );

        // 3. Quote-reply validation (valid reply_to_id + invalid cross-conversation reply_to_id)
        let bad_reply = service
            .send_message_stream(
                &principal,
                conv.id,
                SendMessageRequest {
                    content: "Invalid quote".to_string(),
                    reply_to_id: Some(fdbase_proto::MessageId::new()),
                    provider_id: None,
                    model_override: None,
                    referenced_doc_ids: Vec::new(),
                    reasoning_effort: None,
                },
                CancellationToken::new(),
                mock_bridges.clone(),
                Arc::clone(&pg_approvals),
                mock_bridges.clone(),
                mpsc::channel(8).0,
            )
            .await;
        assert!(matches!(bad_reply, Err(AppError::BadRequest(_))));

        // Valid quote-reply + HITL /approve trigger
        let (tx2, mut rx2) = mpsc::channel(16);
        let reply2 = service
            .send_message_stream(
                &principal,
                conv.id,
                SendMessageRequest {
                    content: "/approve Deploy v0.1.0 to production".to_string(),
                    reply_to_id: Some(reply1.id),
                    provider_id: None,
                    model_override: None,
                    referenced_doc_ids: Vec::new(),
                    reasoning_effort: None,
                },
                CancellationToken::new(),
                mock_bridges.clone(),
                Arc::clone(&pg_approvals),
                mock_bridges.clone(),
                tx2,
            )
            .await?;

        assert_eq!(reply2.status, MessageStatus::Completed);
        assert!(reply2.approval_id.is_some());
        let mut saw_approval_event = false;
        while let Ok(ev) = rx2.try_recv() {
            if matches!(ev, ChatStreamEvent::ApprovalRequired { .. }) {
                saw_approval_event = true;
            }
        }
        assert!(saw_approval_event);

        // Verify pending_approval_count & pending_approval_title aggregation in list_conversations
        let listed = service
            .list_conversations(&principal, Some(space_id), Some("Release"))
            .await?;
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].pending_approval_count, 1);
        assert_eq!(
            listed[0].pending_approval_title.as_deref(),
            Some("Deploy v0.1.0 to production")
        );

        // 4. Streaming cancellation persisted as MessageStatus::Cancelled
        let slow_mock = Arc::new(
            MockChatBridges::new()
                .with_chunks(vec![
                    "Step 1 ".to_string(),
                    "Step 2 ".to_string(),
                    "Step 3 ".to_string(),
                ])
                .with_chunk_delay(Duration::from_millis(60)),
        );
        let cancel = CancellationToken::new();
        let cancel_trigger = cancel.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(95)).await;
            cancel_trigger.cancel();
        });
        let (tx3, mut rx3) = mpsc::channel(16);
        let reply3 = service
            .send_message_stream(
                &principal,
                conv.id,
                SendMessageRequest {
                    content: "Generate a long report".to_string(),
                    reply_to_id: None,
                    provider_id: None,
                    model_override: None,
                    referenced_doc_ids: Vec::new(),
                    reasoning_effort: None,
                },
                cancel,
                slow_mock.clone(),
                Arc::clone(&pg_approvals),
                slow_mock.clone(),
                tx3,
            )
            .await?;
        assert_eq!(reply3.status, MessageStatus::Cancelled);
        let mut saw_cancelled = false;
        while let Ok(ev) = rx3.try_recv() {
            if matches!(ev, ChatStreamEvent::Cancelled) {
                saw_cancelled = true;
            }
        }
        assert!(saw_cancelled);

        // 5. Message pagination & reply_to_preview join
        let all_msgs = service.list_messages(&principal, conv.id, 50, None).await?;
        assert_eq!(all_msgs.len(), 6); // 3 user + 3 assistant messages
        for pair in all_msgs.windows(2) {
            assert!(pair[0].created_at <= pair[1].created_at);
        }
        let quoted_user_msg = all_msgs
            .iter()
            .find(|m| m.reply_to_id == Some(reply1.id))
            .ok_or("expected quoted user message")?;
        assert!(
            quoted_user_msg
                .metadata_json
                .get("reply_to_preview")
                .is_some()
        );

        let page_newest = service.list_messages(&principal, conv.id, 2, None).await?;
        assert_eq!(page_newest.len(), 2);
        let page_older = service
            .list_messages(&principal, conv.id, 2, Some(page_newest[0].created_at))
            .await?;
        assert!(!page_older.is_empty());
        assert!(
            page_older
                .iter()
                .all(|m| m.created_at < page_newest[0].created_at)
        );

        // 6. Delete conversation + cleanup test orgs
        service.delete_conversation(&principal, conv.id).await?;
        assert!(matches!(
            service.get_conversation(&principal, conv.id).await,
            Err(AppError::NotFound(_))
        ));

        sqlx::query("DELETE FROM orgs WHERE id = $1 OR id = $2")
            .bind(principal.org_id.as_uuid())
            .bind(other_principal.org_id.as_uuid())
            .execute(db.pool())
            .await?;

        Ok(())
    }

    /// In-memory mock `ChatToolBridge` supporting both read-only and write-gated tools.
    struct MockReactToolBridge {
        descriptors: Vec<fdbase_proto::ToolDescriptor>,
        invocations: Arc<std::sync::Mutex<Vec<fdbase_proto::ToolInvocation>>>,
    }

    impl MockReactToolBridge {
        fn new() -> Self {
            Self {
                descriptors: vec![
                    fdbase_proto::ToolDescriptor {
                        name: "kb_search".to_string(),
                        module_id: "kb".to_string(),
                        description: "Search knowledge base documents".to_string(),
                        risk_level: fdbase_proto::ToolRiskLevel::ReadOnly,
                        parameters_schema: serde_json::json!({
                            "type": "object",
                            "properties": { "query": { "type": "string" } },
                            "required": ["query"]
                        }),
                    },
                    fdbase_proto::ToolDescriptor {
                        name: "tables_query".to_string(),
                        module_id: "tables".to_string(),
                        description: "Query rows from a data table".to_string(),
                        risk_level: fdbase_proto::ToolRiskLevel::ReadOnly,
                        parameters_schema: serde_json::json!({
                            "type": "object",
                            "properties": { "table": { "type": "string" } },
                            "required": ["table"]
                        }),
                    },
                    fdbase_proto::ToolDescriptor {
                        name: "tables_create_record".to_string(),
                        module_id: "tables".to_string(),
                        description: "Insert a new record into a data table".to_string(),
                        risk_level: fdbase_proto::ToolRiskLevel::WriteRequiresApproval,
                        parameters_schema: serde_json::json!({
                            "type": "object",
                            "properties": { "title": { "type": "string" } },
                            "required": ["title"]
                        }),
                    },
                ],
                invocations: Arc::new(std::sync::Mutex::new(Vec::new())),
            }
        }

        fn recorded_invocations(&self) -> Vec<fdbase_proto::ToolInvocation> {
            fdbase_proto::LockExt::locked(self.invocations.as_ref()).clone()
        }
    }

    impl ChatToolBridge for MockReactToolBridge {
        fn list_tools(&self) -> Vec<fdbase_proto::ToolDescriptor> {
            self.descriptors.clone()
        }

        fn invoke_tool<'a>(
            &'a self,
            _principal: &'a Principal,
            _space_id: SpaceId,
            invocation: fdbase_proto::ToolInvocation,
        ) -> BoxFuture<'a, Result<fdbase_proto::ToolExecutionOutput, AppError>> {
            let invocations = Arc::clone(&self.invocations);
            Box::pin(async move {
                fdbase_proto::LockExt::locked(invocations.as_ref()).push(invocation.clone());
                let (summary, result_json) = match invocation.tool_name.as_str() {
                    "kb_search" => (
                        "Found 1 architecture doc".to_string(),
                        serde_json::json!({ "hits": [{ "title": "System Spec", "score": 0.98 }] }),
                    ),
                    "tables_query" => (
                        "Returned 2 roadmap tasks".to_string(),
                        serde_json::json!({ "rows": [{ "id": "t1", "status": "done" }] }),
                    ),
                    other => (
                        format!("Executed {other}"),
                        serde_json::json!({ "ok": true, "args": invocation.arguments }),
                    ),
                };
                Ok(fdbase_proto::ToolExecutionOutput {
                    tool_name: invocation.tool_name,
                    ok: true,
                    summary,
                    result_json,
                })
            })
        }
    }

    fn scripted_turn(content: &str, tool_calls: Vec<LlmToolCall>) -> LlmTurnOutput {
        LlmTurnOutput {
            content: content.to_string(),
            thinking: String::new(),
            tool_calls,
            usage: StreamUsage {
                prompt_tokens: 15,
                completion_tokens: 10,
                latency_ms: 12,
                model: "mock-react".to_string(),
                context_window: None,
            },
            finish_reason: "stop".to_string(),
        }
    }

    #[tokio::test]
    async fn react_loop_executes_multi_step_readonly_tools_and_persists_tool_trace()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = fdbase_platform::db::resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 4).await?;
        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        let _ = db.run_migrations(&migrations_dir, "0.1.0").await?;

        let suffix = Uuid::new_v4().simple().to_string();
        let (principal, space_id) = seed_org_user_space(&db, &suffix).await?;
        let service = ChatService::new(db.clone());
        let pg_approvals: Arc<dyn ChatApprovalBridge> =
            Arc::new(PgTestApprovalBridge { db: db.clone() });

        let conv = service
            .create_conversation(
                &principal,
                CreateConversationRequest {
                    space_id,
                    title: Some("ReAct Multi-Step".to_string()),
                    agent_name: None,
                    agent_color: None,
                    provider_id: None,
                    model_override: None,
                },
            )
            .await?;

        let llm = Arc::new(MockChatBridges::new().with_scripted_turns(vec![
            scripted_turn(
                "",
                vec![LlmToolCall {
                    id: "call_1".to_string(),
                    name: "kb_search".to_string(),
                    arguments: serde_json::json!({ "query": "architecture" }),
                }],
            ),
            scripted_turn(
                "",
                vec![LlmToolCall {
                    id: "call_2".to_string(),
                    name: "tables_query".to_string(),
                    arguments: serde_json::json!({ "table": "roadmap" }),
                }],
            ),
            scripted_turn(
                "Architecture spec is verified and roadmap task t1 is done.",
                Vec::new(),
            ),
        ]));
        let tool_bridge = Arc::new(MockReactToolBridge::new());

        let (tx, mut rx) = mpsc::channel(32);
        let reply = service
            .send_message_stream_with_citations_and_tools(
                &principal,
                conv.id,
                SendMessageRequest {
                    content: "Check architecture spec and roadmap status".to_string(),
                    reply_to_id: None,
                    provider_id: None,
                    model_override: None,
                    referenced_doc_ids: Vec::new(),
                    reasoning_effort: None,
                },
                Vec::new(),
                CancellationToken::new(),
                llm.clone(),
                pg_approvals,
                llm.clone(),
                Some(tool_bridge.clone()),
                tx,
            )
            .await?;

        assert_eq!(reply.status, MessageStatus::Completed);
        assert_eq!(
            reply.content,
            "Architecture spec is verified and roadmap task t1 is done."
        );
        assert_eq!(tool_bridge.recorded_invocations().len(), 2);

        let trace = reply
            .metadata_json
            .get("tool_trace")
            .and_then(serde_json::Value::as_array)
            .ok_or("expected metadata_json.tool_trace array")?;
        assert_eq!(trace.len(), 2);
        assert_eq!(trace[0]["tool_name"], "kb_search");
        assert_eq!(trace[0]["status"], "completed");
        assert_eq!(trace[1]["tool_name"], "tables_query");
        assert_eq!(trace[1]["status"], "completed");
        assert!(trace[0]["duration_ms"].is_u64());
        assert!(trace[0]["output"].is_object());

        let mut events = Vec::new();
        while let Ok(ev) = rx.try_recv() {
            events.push(ev);
        }
        let started_count = events
            .iter()
            .filter(|e| matches!(e, ChatStreamEvent::ToolStarted { .. }))
            .count();
        let completed_count = events
            .iter()
            .filter(|e| matches!(e, ChatStreamEvent::ToolCompleted { .. }))
            .count();
        assert_eq!(started_count, 2);
        assert_eq!(completed_count, 2);
        assert!(matches!(
            events.last(),
            Some(ChatStreamEvent::Completed { .. })
        ));

        sqlx::query("DELETE FROM orgs WHERE id = $1")
            .bind(principal.org_id.as_uuid())
            .execute(db.pool())
            .await?;
        Ok(())
    }

    #[tokio::test]
    async fn react_loop_trips_repeat_tool_guard_and_forces_final_answer()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = fdbase_platform::db::resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 4).await?;
        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        let _ = db.run_migrations(&migrations_dir, "0.1.0").await?;

        let suffix = Uuid::new_v4().simple().to_string();
        let (principal, space_id) = seed_org_user_space(&db, &suffix).await?;
        // Explicit React fallback engine test verifying legacy RepeatToolGuard behavior.
        let service = ChatService::new(db.clone()).with_engine(ChatEngine::React);
        let pg_approvals: Arc<dyn ChatApprovalBridge> =
            Arc::new(PgTestApprovalBridge { db: db.clone() });

        let conv = service
            .create_conversation(
                &principal,
                CreateConversationRequest {
                    space_id,
                    title: Some("Repeat Guard Test".to_string()),
                    agent_name: None,
                    agent_color: None,
                    provider_id: None,
                    model_override: None,
                },
            )
            .await?;

        // Scripted loop: LLM repeats the exact same tool call with reordered keys; guard trips on 2nd call
        // and clears active tools so turn 3 produces the final answer.
        let llm = Arc::new(MockChatBridges::new().with_scripted_turns(vec![
            scripted_turn(
                "",
                vec![LlmToolCall {
                    id: "c1".to_string(),
                    name: "kb_search".to_string(),
                    arguments: serde_json::json!({ "a": 1, "b": 2 }),
                }],
            ),
            scripted_turn(
                "",
                vec![LlmToolCall {
                    id: "c2".to_string(),
                    name: "kb_search".to_string(),
                    arguments: serde_json::json!({ "b": 2, "a": 1 }),
                }],
            ),
            scripted_turn(
                "Final answer forced after repeat guard tripped.",
                Vec::new(),
            ),
        ]));
        let tool_bridge = Arc::new(MockReactToolBridge::new());

        let (tx, _rx) = mpsc::channel(32);
        let reply = service
            .send_message_stream_with_citations_and_tools(
                &principal,
                conv.id,
                SendMessageRequest {
                    content: "Keep searching forever".to_string(),
                    reply_to_id: None,
                    provider_id: None,
                    model_override: None,
                    referenced_doc_ids: Vec::new(),
                    reasoning_effort: None,
                },
                Vec::new(),
                CancellationToken::new(),
                llm.clone(),
                pg_approvals,
                llm.clone(),
                Some(tool_bridge.clone()),
                tx,
            )
            .await?;

        assert_eq!(reply.status, MessageStatus::Completed);
        assert_eq!(
            reply.content,
            "Final answer forced after repeat guard tripped."
        );
        // Only the 1st call executed; the 2nd identical call was blocked by RepeatToolGuard.
        assert_eq!(tool_bridge.recorded_invocations().len(), 1);

        // Verify the 3rd LLM call received an empty tool list to force finalization.
        let recorded_calls = llm.recorded_turn_calls();
        assert_eq!(recorded_calls.len(), 3);
        assert!(
            recorded_calls[2].1.is_empty(),
            "expected empty tools after repeat guard tripped"
        );

        sqlx::query("DELETE FROM orgs WHERE id = $1")
            .bind(principal.org_id.as_uuid())
            .execute(db.pool())
            .await?;
        Ok(())
    }

    #[tokio::test]
    async fn react_loop_suspends_write_tool_for_hitl_and_resumes_on_approve_and_reject()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = fdbase_platform::db::resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 4).await?;
        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        let _ = db.run_migrations(&migrations_dir, "0.1.0").await?;

        let suffix = Uuid::new_v4().simple().to_string();
        let (principal, space_id) = seed_org_user_space(&db, &suffix).await?;
        let service = ChatService::new(db.clone());
        let pg_approvals: Arc<dyn ChatApprovalBridge> =
            Arc::new(PgTestApprovalBridge { db: db.clone() });

        let conv = service
            .create_conversation(
                &principal,
                CreateConversationRequest {
                    space_id,
                    title: Some("HITL Write Suspend & Resume".to_string()),
                    agent_name: None,
                    agent_color: None,
                    provider_id: None,
                    model_override: None,
                },
            )
            .await?;

        // 1. LLM attempts a write tool -> must suspend WITHOUT executing the write tool.
        let llm = Arc::new(MockChatBridges::new().with_scripted_turns(vec![
            scripted_turn(
                "",
                vec![LlmToolCall {
                    id: "write_1".to_string(),
                    name: "tables_create_record".to_string(),
                    arguments: serde_json::json!({ "title": "Ship T11-B" }),
                }],
            ),
            scripted_turn(
                "Record 'Ship T11-B' has been created after approval.",
                Vec::new(),
            ),
            scripted_turn(
                "Understood — I did not create the record because you rejected the approval.",
                Vec::new(),
            ),
        ]));
        let tool_bridge = Arc::new(MockReactToolBridge::new());

        let (tx, mut rx) = mpsc::channel(32);
        let suspended = service
            .send_message_stream_with_citations_and_tools(
                &principal,
                conv.id,
                SendMessageRequest {
                    content: "Add a task named Ship T11-B".to_string(),
                    reply_to_id: None,
                    provider_id: None,
                    model_override: None,
                    referenced_doc_ids: Vec::new(),
                    reasoning_effort: None,
                },
                Vec::new(),
                CancellationToken::new(),
                llm.clone(),
                Arc::clone(&pg_approvals),
                llm.clone(),
                Some(tool_bridge.clone()),
                tx,
            )
            .await?;

        // Write tool must NEVER execute before approval.
        assert!(tool_bridge.recorded_invocations().is_empty());
        assert!(suspended.approval_id.is_some());
        assert_eq!(
            suspended.metadata_json["react_state"],
            "suspended_for_approval"
        );
        assert_eq!(
            suspended.metadata_json["tool_trace"][0]["status"],
            "pending_approval"
        );

        let mut approval_opt = None;
        while let Ok(ev) = rx.try_recv() {
            if let ChatStreamEvent::ApprovalRequired { approval } = ev {
                approval_opt = Some(approval);
            }
        }
        let mut approval = approval_opt.ok_or("expected ChatStreamEvent::ApprovalRequired")?;
        assert_eq!(approval.action_kind, "tool.tables_create_record");
        assert_eq!(approval.payload_json["react_suspended"], true);

        // 2. Simulate Approve -> resume_after_approval with executed tool output.
        approval.status = ApprovalStatus::Approved;
        let exec_output = fdbase_proto::ToolExecutionOutput {
            tool_name: "tables_create_record".to_string(),
            ok: true,
            summary: "Created record rec_100".to_string(),
            result_json: serde_json::json!({ "record_id": "rec_100" }),
        };
        let resumed_approved = service
            .resume_after_approval(
                &principal,
                conv.id,
                &approval,
                Some(&exec_output),
                llm.clone(),
                Some(tool_bridge.clone()),
                llm.clone(),
            )
            .await?;
        assert_eq!(
            resumed_approved.content,
            "Record 'Ship T11-B' has been created after approval."
        );
        assert_eq!(resumed_approved.approval_id, Some(approval.id));
        assert_eq!(
            resumed_approved.metadata_json["react_state"],
            "resumed_after_approval"
        );

        // 3. Simulate Reject -> resume_after_approval with None (zero writes executed).
        let mut rejected_approval = approval.clone();
        rejected_approval.status = ApprovalStatus::Rejected;
        rejected_approval.decision_note = Some("Duplicate task".to_string());
        let resumed_rejected = service
            .resume_after_approval(
                &principal,
                conv.id,
                &rejected_approval,
                None,
                llm.clone(),
                Some(tool_bridge.clone()),
                llm.clone(),
            )
            .await?;
        assert!(tool_bridge.recorded_invocations().is_empty());
        assert_eq!(
            resumed_rejected.content,
            "Understood — I did not create the record because you rejected the approval."
        );
        assert_eq!(
            resumed_rejected.metadata_json["approval_status"],
            "rejected"
        );

        sqlx::query("DELETE FROM orgs WHERE id = $1")
            .bind(principal.org_id.as_uuid())
            .execute(db.pool())
            .await?;
        Ok(())
    }
}

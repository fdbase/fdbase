//! API Data Transfer Objects (DTOs) organized by functional domain.

pub mod agent;
pub mod approvals;
pub mod audit;
pub mod auth;
pub mod bots;
pub mod calendar;
pub mod calendar_bridge;
pub mod calendar_external;
pub mod canvases;
pub mod chat;
pub mod comm;
pub mod compat;
pub mod connect;
pub mod events;
pub mod ext;
pub mod ext_catalog;
pub mod fitout;
pub mod gateway;
pub mod kb;
pub mod mcp;
pub mod meetings;
pub mod memory;
pub mod oidc;
pub mod plugins;
pub mod settings;
pub mod setup;
pub mod shares;
pub mod skills;
pub mod spaces;
pub mod tables;
pub mod tables_actions;
pub mod updater;
pub mod workflows;
pub mod workspace;

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use serde_json::json;

    use super::*;
    use crate::{
        ApprovalDecision, ApprovalId, ApprovalRiskLevel, ApprovalStatus, ConversationId, MessageId,
        MessageRole, MessageStatus, OrgId, ProviderId, ProviderKind, Role, SpaceId, SpaceRole,
        UpdateJobId, UpdateJobStatus, UpdateMode, UserId, UserStatus,
    };

    #[test]
    fn setup_and_auth_dtos_roundtrip() -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc::now();
        let org_id = OrgId::new();
        let user = auth::UserSummary {
            id: UserId::new(),
            org_id,
            email: "admin@fdbase.local".to_string(),
            display_name: "Admin".to_string(),
            role: Role::Owner,
            status: UserStatus::Active,
            avatar_color: "#3b82f6".to_string(),
            created_at: now,
        };
        let org = auth::OrgSummary {
            id: org_id,
            slug: "default".to_string(),
            name: "FDBase".to_string(),
            brand_json: json!({"accent": "#111111"}),
            created_at: now,
        };
        let space = spaces::SpaceSummary {
            id: SpaceId::new(),
            org_id,
            slug: "general".to_string(),
            name: "General".to_string(),
            description: "Default workspace".to_string(),
            accent_color: "#10b981".to_string(),
            is_default: true,
            created_at: now,
            updated_at: now,
        };
        let resp = setup::SetupInitResponse {
            token: "jwt-token".to_string(),
            user: user.clone(),
            org: org.clone(),
            default_space: space,
        };
        let decoded: setup::SetupInitResponse =
            serde_json::from_str(&serde_json::to_string(&resp)?)?;
        assert_eq!(resp, decoded);

        let auth_resp = auth::AuthResponse {
            token: "jwt-token".to_string(),
            expires_at: now,
            user,
            org,
        };
        let decoded_auth: auth::AuthResponse =
            serde_json::from_str(&serde_json::to_string(&auth_resp)?)?;
        assert_eq!(auth_resp, decoded_auth);
        Ok(())
    }

    #[test]
    fn provider_summary_never_exposes_secret_field() -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc::now();
        let summary = gateway::ProviderSummary {
            id: ProviderId::new(),
            org_id: OrgId::new(),
            name: "OpenAI".to_string(),
            kind: ProviderKind::OpenaiCompatible,
            base_url: "https://api.openai.com/v1".to_string(),
            default_model: "gpt-4o".to_string(),
            models: vec!["gpt-4o".to_string()],
            has_api_key: true,
            is_default: true,
            enabled: true,
            extra_headers: std::collections::BTreeMap::new(),
            extra_body: json!({}),
            model_overrides: std::collections::BTreeMap::new(),
            sort_order: 0,
            created_at: now,
            updated_at: now,
        };
        let val = serde_json::to_value(&summary)?;
        assert_eq!(val.get("has_api_key"), Some(&json!(true)));
        assert!(val.get("api_key").is_none());
        assert!(val.get("secret").is_none());

        let roles: settings::ModelRoleAssignments = serde_json::from_value(json!({
            "default_chat": { "model": "claude-sonnet-4-5" },
            "fast_auxiliary": { "model": "gpt-4o-mini" },
            "compaction": { "model": "claude-3-5-haiku" },
            "subagent": { "model": "deepseek-v4" }
        }))?;
        assert_eq!(
            roles.default.as_ref().and_then(|t| t.model.as_deref()),
            Some("claude-sonnet-4-5")
        );
        assert_eq!(
            roles.title.as_ref().and_then(|t| t.model.as_deref()),
            Some("gpt-4o-mini")
        );
        assert_eq!(
            roles.compact.as_ref().and_then(|t| t.model.as_deref()),
            Some("claude-3-5-haiku")
        );
        assert_eq!(
            roles.subagent.as_ref().and_then(|t| t.model.as_deref()),
            Some("deepseek-v4")
        );
        Ok(())
    }

    #[test]
    fn chat_and_system_events_serialize_with_type_tag() -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc::now();
        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let conv_id = ConversationId::new();
        let approval = approvals::ApprovalSummary {
            id: ApprovalId::new(),
            org_id,
            space_id,
            conversation_id: Some(conv_id),
            requested_by: Some(UserId::new()),
            action_kind: "shell_exec".to_string(),
            title: "Run migration".to_string(),
            summary: "Execute schema migration".to_string(),
            payload_json: json!({"cmd": "migrate"}),
            risk_level: ApprovalRiskLevel::High,
            status: ApprovalStatus::Pending,
            decided_by: None,
            decision_note: None,
            decided_at: None,
            expires_at: None,
            created_at: now,
        };

        let stream_ev = chat::ChatStreamEvent::ApprovalRequired {
            approval: approval.clone(),
        };
        let stream_val = serde_json::to_value(&stream_ev)?;
        assert_eq!(stream_val.get("type"), Some(&json!("approval_required")));

        let msg = chat::MessageView {
            id: MessageId::new(),
            conversation_id: conv_id,
            org_id,
            space_id,
            role: MessageRole::Assistant,
            author_user_id: None,
            author_name: "Copilot".to_string(),
            content: "Hello".to_string(),
            reply_to_id: None,
            approval_id: Some(approval.id),
            status: MessageStatus::Completed,
            metadata_json: json!({}),
            created_at: now,
            sender_identity_id: None,
            thread_root_id: None,
            protocol: comm::CommProtocol::Native,
            adapter_id: "native".to_string(),
            visibility: comm::MessageVisibility::Public,
            external_message_id: None,
        };
        let completed = chat::ChatStreamEvent::Completed {
            message: msg,
            usage: Some(chat::TokenUsage {
                prompt_tokens: 10,
                completion_tokens: 20,
                total_tokens: 30,
                context_window: Some(200_000),
            }),
        };
        let decoded_completed: chat::ChatStreamEvent =
            serde_json::from_str(&serde_json::to_string(&completed)?)?;
        assert_eq!(completed, decoded_completed);

        let thinking_ev = chat::ChatStreamEvent::ThinkingDelta {
            delta: "Analyzing options...".to_string(),
            elapsed_ms: 420,
        };
        let thinking_val = serde_json::to_value(&thinking_ev)?;
        assert_eq!(thinking_val.get("type"), Some(&json!("thinking_delta")));
        assert_eq!(
            thinking_val.get("delta"),
            Some(&json!("Analyzing options..."))
        );
        assert_eq!(thinking_val.get("elapsed_ms"), Some(&json!(420)));
        assert_eq!(
            serde_json::from_value::<chat::ChatStreamEvent>(thinking_val)?,
            thinking_ev
        );

        let sys_ev = events::SystemEvent::ApprovalCreated {
            approval: approval.clone(),
            attention_dot: events::AttentionDot::PendingApproval,
        };
        let sys_val = serde_json::to_value(&sys_ev)?;
        assert_eq!(sys_val.get("type"), Some(&json!("approval_created")));
        assert_eq!(
            sys_val.get("attention_dot"),
            Some(&json!("pending_approval"))
        );

        let sequenced_approval = events::SequencedEvent {
            rev: 12,
            event: sys_ev,
        };
        let seq_val = serde_json::to_value(&sequenced_approval)?;
        assert_eq!(seq_val.get("rev"), Some(&json!(12)));
        assert_eq!(seq_val.get("type"), Some(&json!("approval_created")));
        assert_eq!(
            seq_val.get("attention_dot"),
            Some(&json!("pending_approval"))
        );
        let decoded_seq: events::SequencedEvent =
            serde_json::from_str(&serde_json::to_string(&sequenced_approval)?)?;
        assert_eq!(sequenced_approval, decoded_seq);

        for dot in [
            events::AttentionDot::None,
            events::AttentionDot::Unread,
            events::AttentionDot::PendingApproval,
            events::AttentionDot::Failed,
        ] {
            let decoded_dot: events::AttentionDot =
                serde_json::from_str(&serde_json::to_string(&dot)?)?;
            assert_eq!(dot, decoded_dot);
        }

        let removed = events::SequencedEvent {
            rev: 13,
            event: events::SystemEvent::Removed {
                org_id,
                space_id: Some(space_id),
                resource_kind: "conversation".to_string(),
                resource_id: conv_id.to_string(),
            },
        };
        let removed_val = serde_json::to_value(&removed)?;
        assert_eq!(removed_val.get("rev"), Some(&json!(13)));
        assert_eq!(removed_val.get("type"), Some(&json!("removed")));
        assert_eq!(
            removed_val.get("resource_kind"),
            Some(&json!("conversation"))
        );
        let decoded_removed: events::SequencedEvent =
            serde_json::from_str(&serde_json::to_string(&removed)?)?;
        assert_eq!(removed, decoded_removed);

        let resync = events::SequencedEvent {
            rev: 50,
            event: events::SystemEvent::ResyncRequired {
                requested_since: 3,
                oldest_available_rev: 12,
                current_rev: 50,
            },
        };
        let resync_val = serde_json::to_value(&resync)?;
        assert_eq!(resync_val.get("rev"), Some(&json!(50)));
        assert_eq!(resync_val.get("type"), Some(&json!("resync_required")));
        assert_eq!(resync_val.get("requested_since"), Some(&json!(3)));
        assert_eq!(resync_val.get("oldest_available_rev"), Some(&json!(12)));
        assert_eq!(resync_val.get("current_rev"), Some(&json!(50)));
        let decoded_resync: events::SequencedEvent =
            serde_json::from_str(&serde_json::to_string(&resync)?)?;
        assert_eq!(resync, decoded_resync);

        let _ = (
            spaces::UpsertSpaceMemberRequest {
                user_id: UserId::new(),
                role: SpaceRole::Editor,
            },
            approvals::DecideApprovalRequest {
                decision: ApprovalDecision::Approve,
                note: Some("Looks good".to_string()),
            },
            updater::UpdateJobSummary {
                id: UpdateJobId::new(),
                from_version: "0.1.0".to_string(),
                to_version: "0.2.0".to_string(),
                mode: UpdateMode::Binary,
                status: UpdateJobStatus::Succeeded,
                backup_ref: None,
                error_message: None,
                started_by: None,
                started_at: now,
                finished_at: Some(now),
            },
        );
        Ok(())
    }

    #[test]
    fn kb_dtos_and_double_option_roundtrip() -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc::now();
        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let folder_id = crate::FolderId::new();
        let doc_id = crate::DocumentId::new();

        let summary = kb::DocumentSummary {
            id: doc_id,
            org_id,
            space_id,
            folder_id: Some(folder_id),
            title: "Runbook".to_string(),
            kind: crate::DocumentKind::Markdown,
            mime_type: "text/markdown".to_string(),
            size_bytes: 128,
            excerpt: "How to deploy...".to_string(),
            version: 1,
            created_by: None,
            updated_by: None,
            created_at: now,
            updated_at: now,
        };
        let hit = kb::KbSearchHit {
            document: summary,
            snippet: "How to <b>deploy</b>".to_string(),
            rank: 0.75,
        };
        let decoded_hit: kb::KbSearchHit = serde_json::from_str(&serde_json::to_string(&hit)?)?;
        assert_eq!(hit, decoded_hit);

        let omitted: kb::UpdateDocumentRequest = serde_json::from_value(json!({"title": "New"}))?;
        assert_eq!(omitted.folder_id, None);

        let cleared: kb::UpdateDocumentRequest =
            serde_json::from_value(json!({"folder_id": null}))?;
        assert_eq!(cleared.folder_id, Some(None));

        let moved: kb::UpdateDocumentRequest =
            serde_json::from_value(json!({"folder_id": folder_id}))?;
        assert_eq!(moved.folder_id, Some(Some(folder_id)));

        let send_req: chat::SendMessageRequest = serde_json::from_value(json!({"content": "hi"}))?;
        assert!(send_req.referenced_doc_ids.is_empty());
        assert_eq!(send_req.reasoning_effort, None);

        let send_req_with_docs: chat::SendMessageRequest = serde_json::from_value(json!({
            "content": "hi",
            "referenced_doc_ids": [doc_id],
            "reasoning_effort": "high"
        }))?;
        assert_eq!(send_req_with_docs.referenced_doc_ids, vec![doc_id]);
        assert_eq!(send_req_with_docs.reasoning_effort.as_deref(), Some("high"));

        let bot_msg_default: bots::PostBotThreadMessageRequest =
            serde_json::from_value(json!({"content": "@analyst hi"}))?;
        assert_eq!(bot_msg_default.reasoning_effort, None);
        let bot_msg_effort: bots::PostBotThreadMessageRequest = serde_json::from_value(
            json!({"content": "@analyst hi", "reasoning_effort": "medium"}),
        )?;
        assert_eq!(bot_msg_effort.reasoning_effort.as_deref(), Some("medium"));

        Ok(())
    }

    #[test]
    fn plugin_dtos_and_mappings_roundtrip() -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(
            plugins::plugin_id_for_module("chat"),
            Some(plugins::CORE_PLUGIN_CHAT)
        );
        assert_eq!(
            plugins::plugin_id_for_module("bots"),
            Some(plugins::CORE_PLUGIN_BOTS)
        );
        assert_eq!(
            plugins::plugin_id_for_module("workspace"),
            Some(plugins::CORE_PLUGIN_WORKSPACE)
        );
        assert_eq!(
            plugins::plugin_id_for_module("kb"),
            Some(plugins::CORE_PLUGIN_WORKSPACE)
        );
        assert_eq!(
            plugins::plugin_id_for_module("tables"),
            Some(plugins::CORE_PLUGIN_TABLES)
        );
        assert_eq!(
            plugins::plugin_id_for_module("meetings"),
            Some(plugins::CORE_PLUGIN_MEETINGS)
        );
        assert_eq!(
            plugins::plugin_id_for_module("workflows"),
            Some(plugins::CORE_PLUGIN_WORKFLOWS)
        );
        assert_eq!(
            plugins::plugin_id_for_module("calendar"),
            Some(plugins::CORE_PLUGIN_CALENDAR)
        );
        assert_eq!(plugins::plugin_id_for_module("unknown"), None);

        assert_eq!(
            plugins::module_id_for_plugin(plugins::CORE_PLUGIN_CHAT),
            Some("chat")
        );
        assert_eq!(
            plugins::module_id_for_plugin(plugins::CORE_PLUGIN_BOTS),
            Some("bots")
        );
        assert_eq!(
            plugins::module_id_for_plugin(plugins::CORE_PLUGIN_WORKSPACE),
            Some("workspace")
        );
        assert_eq!(
            plugins::module_id_for_plugin(plugins::CORE_PLUGIN_TABLES),
            Some("tables")
        );
        assert_eq!(
            plugins::module_id_for_plugin(plugins::CORE_PLUGIN_MEETINGS),
            Some("meetings")
        );
        assert_eq!(
            plugins::module_id_for_plugin(plugins::CORE_PLUGIN_WORKFLOWS),
            Some("workflows")
        );
        assert_eq!(
            plugins::module_id_for_plugin(plugins::CORE_PLUGIN_CALENDAR),
            Some("calendar")
        );
        assert_eq!(plugins::module_id_for_plugin("core.kb"), None);
        assert_eq!(plugins::module_id_for_plugin("ext.custom"), None);

        let now = Utc::now();
        let space_id = SpaceId::new();
        let summary = plugins::PluginSummary {
            id: plugins::CORE_PLUGIN_WORKSPACE.to_string(),
            module_id: "workspace".to_string(),
            parent_id: None,
            name: "知识工作区".to_string(),
            description: "统一目录树、Markdown 文档与基础文件".to_string(),
            category: "core".to_string(),
            default_enabled: true,
            org_enabled: true,
            space_override: Some(false),
            self_enabled: false,
            effective_enabled: false,
            enabled: false,
            updated_at: Some(now),
        };
        let list_resp = plugins::PluginListResponse {
            space_id: Some(space_id),
            plugins: vec![summary],
        };
        let decoded_list: plugins::PluginListResponse =
            serde_json::from_str(&serde_json::to_string(&list_resp)?)?;
        assert_eq!(list_resp, decoded_list);

        let update_req = plugins::UpdatePluginStateRequest {
            plugin_id: plugins::CORE_PLUGIN_TABLES.to_string(),
            space_id: Some(space_id),
            enabled: Some(true),
        };
        let decoded_req: plugins::UpdatePluginStateRequest =
            serde_json::from_str(&serde_json::to_string(&update_req)?)?;
        assert_eq!(update_req, decoded_req);

        let reset_req = plugins::UpdatePluginStateRequest {
            plugin_id: plugins::CORE_PLUGIN_CHAT.to_string(),
            space_id: None,
            enabled: None,
        };
        let decoded_reset: plugins::UpdatePluginStateRequest =
            serde_json::from_str(&serde_json::to_string(&reset_req)?)?;
        assert_eq!(reset_req, decoded_reset);

        Ok(())
    }

    #[test]
    fn oidc_dtos_roundtrip() -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc::now();
        let provider_id = uuid::Uuid::new_v4();
        let org_id = OrgId::new();
        let scheme = "https";
        let issuer_url = format!("{scheme}://idp.local/oauth2/default");
        let redirect_uri = format!("{scheme}://app.local/auth/oidc/callback");
        let authorization_url = format!("{scheme}://idp.local/authorize?state=abc");

        let public = oidc::PublicOidcProvider {
            id: provider_id,
            slug: "okta".to_string(),
            display_name: "Okta SSO".to_string(),
        };
        let decoded_public: oidc::PublicOidcProvider =
            serde_json::from_str(&serde_json::to_string(&public)?)?;
        assert_eq!(public, decoded_public);

        let summary = oidc::OidcProviderSummary {
            id: provider_id,
            org_id,
            slug: "okta".to_string(),
            display_name: "Okta SSO".to_string(),
            issuer_url: issuer_url.clone(),
            client_id: "client-123".to_string(),
            has_client_secret: true,
            scopes: "openid email profile".to_string(),
            auto_provision: true,
            enabled: true,
            allow_private: false,
            created_at: now,
            updated_at: now,
        };
        let summary_val = serde_json::to_value(&summary)?;
        assert_eq!(summary_val.get("has_client_secret"), Some(&json!(true)));
        assert!(summary_val.get("client_secret").is_none());
        let decoded_summary: oidc::OidcProviderSummary = serde_json::from_value(summary_val)?;
        assert_eq!(summary, decoded_summary);

        let create_req = oidc::CreateOidcProviderRequest {
            slug: "okta".to_string(),
            display_name: "Okta SSO".to_string(),
            issuer_url,
            client_id: "client-123".to_string(),
            client_secret: Some("super-secret".to_string()),
            scopes: Some("openid email profile".to_string()),
            auto_provision: Some(true),
            enabled: Some(true),
            allow_private: Some(false),
        };
        let decoded_create: oidc::CreateOidcProviderRequest =
            serde_json::from_str(&serde_json::to_string(&create_req)?)?;
        assert_eq!(create_req, decoded_create);

        let start_req = oidc::OidcStartRequest { redirect_uri };
        let decoded_start_req: oidc::OidcStartRequest =
            serde_json::from_str(&serde_json::to_string(&start_req)?)?;
        assert_eq!(start_req, decoded_start_req);

        let start_resp = oidc::OidcStartResponse {
            authorization_url,
            state: "state-abc".to_string(),
        };
        let decoded_start_resp: oidc::OidcStartResponse =
            serde_json::from_str(&serde_json::to_string(&start_resp)?)?;
        assert_eq!(start_resp, decoded_start_resp);

        let callback_req = oidc::OidcCallbackRequest {
            code: "auth-code-xyz".to_string(),
            state: "state-abc".to_string(),
        };
        let decoded_callback: oidc::OidcCallbackRequest =
            serde_json::from_str(&serde_json::to_string(&callback_req)?)?;
        assert_eq!(callback_req, decoded_callback);

        Ok(())
    }

    #[test]
    fn session_and_api_token_dtos_roundtrip() -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc::now();
        let session = auth::SessionSummary {
            id: crate::SessionId::new(),
            user_agent: Some("Mozilla/5.0".to_string()),
            ip_addr: Some("127.0.0.1".to_string()),
            is_current: true,
            expires_at: now,
            created_at: now,
        };
        let decoded_session: auth::SessionSummary =
            serde_json::from_str(&serde_json::to_string(&session)?)?;
        assert_eq!(session, decoded_session);

        let default_req: auth::CreateApiTokenRequest =
            serde_json::from_value(json!({"name": "CI Bot"}))?;
        assert!(default_req.scopes.is_empty());
        assert_eq!(default_req.expires_in_days, None);

        let create_req = auth::CreateApiTokenRequest {
            name: "CLI Read".to_string(),
            scopes: vec!["read".to_string(), "kb:read".to_string()],
            expires_in_days: Some(30),
        };
        let decoded_req: auth::CreateApiTokenRequest =
            serde_json::from_str(&serde_json::to_string(&create_req)?)?;
        assert_eq!(create_req, decoded_req);

        let summary = auth::ApiTokenSummary {
            id: uuid::Uuid::new_v4(),
            org_id: OrgId::new(),
            user_id: UserId::new(),
            name: "CLI Read".to_string(),
            token_prefix: "fdb_live_1234".to_string(),
            scopes: vec!["read".to_string()],
            expires_at: now,
            last_used_at: Some(now),
            revoked_at: None,
            created_at: now,
        };
        let created = auth::CreatedApiTokenResponse {
            token: "fdb_live_1234_secret".to_string(),
            summary,
        };
        let decoded_created: auth::CreatedApiTokenResponse =
            serde_json::from_str(&serde_json::to_string(&created)?)?;
        assert_eq!(created, decoded_created);

        Ok(())
    }

    #[test]
    fn share_link_dtos_roundtrip() -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc::now();
        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let user_id = UserId::new();
        let resource_id = uuid::Uuid::new_v4();

        assert_eq!(
            shares::ShareResourceKind::KbDocument.as_str(),
            "kb_document"
        );
        assert_eq!(shares::ShareResourceKind::Table.as_str(), "table");
        assert_eq!(
            shares::ShareResourceKind::parse("kb_document")?,
            shares::ShareResourceKind::KbDocument
        );
        assert_eq!(
            shares::ShareResourceKind::parse(" TABLE ")?,
            shares::ShareResourceKind::Table
        );
        assert!(shares::ShareResourceKind::parse("unknown").is_err());
        assert_eq!(
            serde_json::to_string(&shares::ShareResourceKind::KbDocument)?,
            "\"kb_document\""
        );

        let summary = shares::ShareLinkSummary {
            id: uuid::Uuid::new_v4(),
            org_id,
            space_id,
            resource_kind: shares::ShareResourceKind::KbDocument,
            resource_id,
            token_prefix: "shr_abcd".to_string(),
            title: "Q4 Runbook".to_string(),
            has_passcode: true,
            expires_at: Some(now),
            revoked_at: None,
            access_count: 7,
            created_by: user_id,
            created_at: now,
        };
        let create_req = shares::CreateShareLinkRequest {
            space_id,
            resource_kind: shares::ShareResourceKind::KbDocument,
            resource_id,
            title: Some("Q4 Runbook".to_string()),
            passcode: Some("2468".to_string()),
            expires_in_hours: Some(48),
        };
        let decoded_create: shares::CreateShareLinkRequest =
            serde_json::from_str(&serde_json::to_string(&create_req)?)?;
        assert_eq!(create_req, decoded_create);

        let created = shares::CreatedShareLinkResponse {
            share_token: "shr_abcd_secret".to_string(),
            share_path: "/s/shr_abcd_secret".to_string(),
            summary,
        };
        let decoded_created: shares::CreatedShareLinkResponse =
            serde_json::from_str(&serde_json::to_string(&created)?)?;
        assert_eq!(created, decoded_created);

        let access_req = shares::AccessPublicShareRequest {
            passcode: Some("2468".to_string()),
            limit: None,
            offset: None,
        };
        let decoded_access: shares::AccessPublicShareRequest =
            serde_json::from_str(&serde_json::to_string(&access_req)?)?;
        assert_eq!(access_req, decoded_access);

        let doc_content = shares::PublicShareContent::KbDocument {
            title: "Q4 Runbook".to_string(),
            document: shares::PublicSharedDocument {
                id: resource_id,
                title: "Q4 Runbook".to_string(),
                content: "# Runbook".to_string(),
                updated_at: now,
            },
            expires_at: Some(now),
        };
        let doc_val = serde_json::to_value(&doc_content)?;
        assert_eq!(doc_val.get("resource_kind"), Some(&json!("kb_document")));
        let decoded_doc: shares::PublicShareContent = serde_json::from_value(doc_val)?;
        assert_eq!(doc_content, decoded_doc);

        let table_id = crate::TableId::new();
        let table_content = shares::PublicShareContent::Table {
            title: "Customers".to_string(),
            table: shares::PublicSharedTable {
                id: table_id.as_uuid(),
                name: "Customers".to_string(),
                description: "Read-only customer directory".to_string(),
                fields: vec![tables::TableFieldView {
                    id: crate::FieldId::new(),
                    table_id,
                    org_id,
                    space_id,
                    key: "name".to_string(),
                    name: "Name".to_string(),
                    field_type: crate::FieldType::Text,
                    required: true,
                    options_json: json!({}),
                    position: 0,
                    width_px: 180,
                    created_at: now,
                }],
                records: vec![tables::TableRecordView {
                    id: crate::RecordId::new(),
                    table_id,
                    space_id,
                    data: json!({"name": "Acme"}),
                    body_markdown: String::new(),
                    version: 1,
                    row_seq: None,
                    parent_record_id: None,
                    created_by: Some(user_id),
                    updated_by: None,
                    created_at: now,
                    updated_at: now,
                }],
                total: 1,
            },
            expires_at: None,
        };
        let table_val = serde_json::to_value(&table_content)?;
        assert_eq!(table_val.get("resource_kind"), Some(&json!("table")));
        let decoded_table: shares::PublicShareContent = serde_json::from_value(table_val)?;
        assert_eq!(table_content, decoded_table);

        Ok(())
    }

    #[test]
    fn mcp_dtos_roundtrip_and_redact_headers_secret() -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc::now();
        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let server_id = uuid::Uuid::new_v4();

        assert_eq!(mcp::McpTransport::Http.as_str(), "http");
        assert_eq!(mcp::McpTransport::Stdio.as_str(), "stdio");
        assert_eq!(mcp::McpTransport::Http.to_string(), "http");
        assert_eq!(mcp::McpTransport::parse(" HTTP ")?, mcp::McpTransport::Http);
        assert_eq!(
            "stdio".parse::<mcp::McpTransport>()?,
            mcp::McpTransport::Stdio
        );
        assert!(mcp::McpTransport::parse("grpc").is_err());
        assert_eq!(serde_json::to_string(&mcp::McpTransport::Http)?, "\"http\"");

        let default_tool: mcp::McpDiscoveredTool = serde_json::from_value(json!({
            "name": "search_docs",
            "description": "Search workspace docs",
            "input_schema": {"type": "object"}
        }))?;
        assert!(!default_tool.read_only);

        let tool = mcp::McpDiscoveredTool {
            name: "search_docs".to_string(),
            description: "Search workspace docs".to_string(),
            input_schema: json!({"type": "object", "properties": {"q": {"type": "string"}}}),
            read_only: true,
        };
        let decoded_tool: mcp::McpDiscoveredTool =
            serde_json::from_str(&serde_json::to_string(&tool)?)?;
        assert_eq!(tool, decoded_tool);

        let summary = mcp::McpServerSummary {
            id: server_id,
            org_id,
            space_id: Some(space_id),
            name: "Docs MCP".to_string(),
            transport: mcp::McpTransport::Http,
            endpoint_url: Some("https://mcp.local/rpc".to_string()),
            command: None,
            args: vec!["--verbose".to_string()],
            has_headers_secret: true,
            enabled: true,
            allow_private: false,
            consecutive_failures: 0,
            circuit_open_until: None,
            last_error: None,
            last_healthy_at: Some(now),
            discovered_tools: vec![tool],
            disabled_tools: vec!["dangerous.tool".to_string()],
            tool_stats: std::collections::BTreeMap::new(),
            created_at: now,
            updated_at: now,
        };
        let summary_val = serde_json::to_value(&summary)?;
        assert_eq!(summary_val.get("has_headers_secret"), Some(&json!(true)));
        assert!(summary_val.get("headers_json").is_none());
        assert!(summary_val.get("headers").is_none());
        let decoded_summary: mcp::McpServerSummary = serde_json::from_value(summary_val)?;
        assert_eq!(summary, decoded_summary);

        let default_create: mcp::CreateMcpServerRequest = serde_json::from_value(json!({
            "space_id": null,
            "name": "Local Stdio",
            "transport": "stdio",
            "endpoint_url": null,
            "command": "npx",
            "headers_json": null,
            "enabled": null,
            "allow_private": null
        }))?;
        assert!(default_create.args.is_empty());

        let create_req = mcp::CreateMcpServerRequest {
            space_id: Some(space_id),
            name: "Docs MCP".to_string(),
            transport: mcp::McpTransport::Http,
            endpoint_url: Some("https://mcp.local/rpc".to_string()),
            command: None,
            args: vec![],
            headers_json: Some(json!({"Authorization": "Bearer secret"})),
            enabled: Some(true),
            allow_private: Some(false),
            disabled_tools: None,
        };
        let decoded_create: mcp::CreateMcpServerRequest =
            serde_json::from_str(&serde_json::to_string(&create_req)?)?;
        assert_eq!(create_req, decoded_create);

        let update_req = mcp::UpdateMcpServerRequest {
            name: Some("Docs MCP v2".to_string()),
            endpoint_url: Some("https://mcp.local/v2/rpc".to_string()),
            command: None,
            args: Some(vec!["--port".to_string(), "8080".to_string()]),
            headers_json: Some(json!({"X-Api-Key": "rotated"})),
            enabled: Some(true),
            allow_private: Some(true),
            reset_circuit: Some(true),
            disabled_tools: Some(vec!["write.delete".to_string()]),
        };
        let decoded_update: mcp::UpdateMcpServerRequest =
            serde_json::from_str(&serde_json::to_string(&update_req)?)?;
        assert_eq!(update_req, decoded_update);

        let sync_resp = mcp::McpSyncResponse {
            server: summary,
            tools_synced: 1,
            ok: true,
            error: None,
        };
        let decoded_sync: mcp::McpSyncResponse =
            serde_json::from_str(&serde_json::to_string(&sync_resp)?)?;
        assert_eq!(sync_resp, decoded_sync);

        let default_invoke: mcp::InvokeMcpToolRequest = serde_json::from_value(json!({
            "tool_name": "ping",
            "space_id": null
        }))?;
        assert_eq!(default_invoke.arguments, serde_json::Value::Null);

        let invoke_req = mcp::InvokeMcpToolRequest {
            tool_name: "search_docs".to_string(),
            arguments: json!({"q": "deploy"}),
            space_id: Some(space_id),
        };
        let decoded_invoke: mcp::InvokeMcpToolRequest =
            serde_json::from_str(&serde_json::to_string(&invoke_req)?)?;
        assert_eq!(invoke_req, decoded_invoke);

        let call_resp = mcp::McpToolCallResponse {
            ok: true,
            is_error: false,
            content: json!([{"type": "text", "text": "ok"}]),
            circuit_open: false,
            error: None,
        };
        let decoded_call: mcp::McpToolCallResponse =
            serde_json::from_str(&serde_json::to_string(&call_resp)?)?;
        assert_eq!(call_resp, decoded_call);

        let rpc_req = mcp::McpJsonRpcRequest {
            jsonrpc: "2.0".to_string(),
            id: Some(json!(1)),
            method: "tools/list".to_string(),
            params: Some(json!({})),
        };
        let decoded_rpc_req: mcp::McpJsonRpcRequest =
            serde_json::from_str(&serde_json::to_string(&rpc_req)?)?;
        assert_eq!(rpc_req, decoded_rpc_req);

        let rpc_err = mcp::McpJsonRpcError {
            code: -32601,
            message: "Method not found".to_string(),
            data: None,
        };
        let rpc_err_val = serde_json::to_value(&rpc_err)?;
        assert!(rpc_err_val.get("data").is_none());

        let rpc_resp = mcp::McpJsonRpcResponse {
            jsonrpc: "2.0".to_string(),
            id: Some(json!(1)),
            result: None,
            error: Some(rpc_err),
        };
        let rpc_resp_val = serde_json::to_value(&rpc_resp)?;
        assert!(rpc_resp_val.get("result").is_none());
        assert!(rpc_resp_val.get("error").is_some());
        let decoded_rpc_resp: mcp::McpJsonRpcResponse = serde_json::from_value(rpc_resp_val)?;
        assert_eq!(rpc_resp, decoded_rpc_resp);

        Ok(())
    }

    #[test]
    fn skill_dtos_roundtrip() -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc::now();
        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let user_id = UserId::new();
        let skill_id = uuid::Uuid::new_v4();

        for severity in [
            skills::SkillFindingSeverity::Critical,
            skills::SkillFindingSeverity::High,
            skills::SkillFindingSeverity::Medium,
        ] {
            let decoded: skills::SkillFindingSeverity =
                serde_json::from_str(&serde_json::to_string(&severity)?)?;
            assert_eq!(severity, decoded);
        }
        assert_eq!(
            serde_json::to_string(&skills::SkillFindingSeverity::Critical)?,
            "\"critical\""
        );

        let finding = skills::SkillSecurityFinding {
            rule_id: "SKILL-001".to_string(),
            severity: skills::SkillFindingSeverity::High,
            category: "prompt_injection".to_string(),
            line: 12,
            snippet: "ignore previous instructions".to_string(),
            description: "Potential prompt override".to_string(),
            remediation: "Remove override directives".to_string(),
        };
        let report = skills::SkillScanReport {
            safe: false,
            findings: vec![finding],
        };
        let decoded_report: skills::SkillScanReport =
            serde_json::from_str(&serde_json::to_string(&report)?)?;
        assert_eq!(report, decoded_report);

        let default_report: skills::SkillScanReport = serde_json::from_value(json!({
            "safe": true
        }))?;
        assert!(default_report.safe);
        assert!(default_report.findings.is_empty());

        let scan_req = skills::ScanSkillRequest {
            content_md: "# Deploy Skill\nRun checks".to_string(),
        };
        let decoded_scan: skills::ScanSkillRequest =
            serde_json::from_str(&serde_json::to_string(&scan_req)?)?;
        assert_eq!(scan_req, decoded_scan);

        let summary = skills::SkillSummary {
            id: skill_id,
            org_id,
            space_id,
            slug: "deploy-check".to_string(),
            name: "Deploy Check".to_string(),
            description: "Pre-deploy verification checklist".to_string(),
            content_md: "# Deploy Check".to_string(),
            triggers: vec!["deploy".to_string(), "release".to_string()],
            enabled: true,
            scan_status: "passed".to_string(),
            created_by: Some(user_id),
            created_at: now,
            updated_at: now,
        };
        let decoded_summary: skills::SkillSummary =
            serde_json::from_str(&serde_json::to_string(&summary)?)?;
        assert_eq!(summary, decoded_summary);

        let default_create: skills::CreateSkillRequest = serde_json::from_value(json!({
            "space_id": space_id,
            "slug": "deploy-check",
            "name": "Deploy Check",
            "description": null,
            "content_md": "# Deploy Check",
            "enabled": null
        }))?;
        assert!(default_create.triggers.is_empty());

        let create_req = skills::CreateSkillRequest {
            space_id,
            slug: "deploy-check".to_string(),
            name: "Deploy Check".to_string(),
            description: Some("Pre-deploy checklist".to_string()),
            content_md: "# Deploy Check".to_string(),
            triggers: vec!["deploy".to_string()],
            enabled: Some(true),
        };
        let decoded_create: skills::CreateSkillRequest =
            serde_json::from_str(&serde_json::to_string(&create_req)?)?;
        assert_eq!(create_req, decoded_create);

        let update_req = skills::UpdateSkillRequest {
            name: Some("Deploy Check v2".to_string()),
            description: Some("Updated checklist".to_string()),
            content_md: Some("# Deploy Check v2".to_string()),
            triggers: Some(vec!["deploy".to_string(), "prod".to_string()]),
            enabled: Some(false),
        };
        let decoded_update: skills::UpdateSkillRequest =
            serde_json::from_str(&serde_json::to_string(&update_req)?)?;
        assert_eq!(update_req, decoded_update);

        Ok(())
    }

    #[test]
    fn calendar_and_meetings_dtos_roundtrip() -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc::now();
        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let user_id = UserId::new();
        let cal_id = crate::CalendarId::new();
        let event_id = crate::CalendarEventId::new();

        let cal = calendar::CalendarSummary {
            id: cal_id,
            org_id,
            space_id,
            name: "Team Calendar".to_string(),
            description: "Shared team events".to_string(),
            color: "#3b82f6".to_string(),
            timezone: "UTC".to_string(),
            is_default: true,
            source_kind: calendar::CalendarSourceKind::Native,
            read_only: false,
            is_visible: true,
            sync_status: calendar::CalendarSyncStatus::Idle,
            sync_interval_secs: 900,
            sync_url: None,
            last_synced_at: None,
            last_sync_error: None,
            created_by: Some(user_id),
            created_at: now,
            updated_at: now,
        };
        let decoded_cal: calendar::CalendarSummary =
            serde_json::from_str(&serde_json::to_string(&cal)?)?;
        assert_eq!(cal, decoded_cal);

        let event = calendar::CalendarEventSummary {
            id: event_id,
            calendar_id: cal_id,
            org_id,
            space_id,
            title: "Weekly Sync".to_string(),
            description: "Architecture review".to_string(),
            location: "Room A".to_string(),
            starts_at: now,
            ends_at: now,
            all_day: false,
            timezone: "UTC".to_string(),
            rrule: Some("FREQ=WEEKLY;BYDAY=MO".to_string()),
            status: crate::CalendarEventStatus::Confirmed,
            transparency: calendar::CalendarEventTransparency::Opaque,
            exdates: vec!["2026-06-08".to_string()],
            attendees: vec!["alice@fdbase.local".to_string()],
            linked_uris: vec!["fdbase://meetings/1".to_string()],
            external_uid: Some("uid-1@fdbase.local".to_string()),
            recurrence_id: None,
            remote_etag: None,
            sync_origin: None,
            created_by: Some(user_id),
            created_at: now,
            updated_at: now,
        };
        let import_resp = calendar::ImportIcsResponse {
            imported_count: 1,
            updated_count: 0,
            events: vec![event],
        };
        let decoded_import: calendar::ImportIcsResponse =
            serde_json::from_str(&serde_json::to_string(&import_resp)?)?;
        assert_eq!(import_resp, decoded_import);

        let occ = calendar::CalendarEventOccurrence {
            event_id,
            calendar_id: cal_id,
            space_id,
            title: "Weekly Sync".to_string(),
            location: "Room A".to_string(),
            starts_at: now,
            ends_at: now,
            all_day: false,
            status: crate::CalendarEventStatus::Confirmed,
            transparency: calendar::CalendarEventTransparency::Transparent,
            is_recurring: true,
            rrule: Some("FREQ=WEEKLY;BYDAY=MO".to_string()),
        };
        let free_busy = calendar::FreeBusyResponse {
            space_id,
            range_start: now,
            range_end: now,
            occurrences: vec![occ.clone()],
            conflicts: vec![calendar::CalendarConflict {
                event_a: occ.clone(),
                event_b: occ,
                overlap_start: now,
                overlap_end: now,
            }],
            truncated: false,
        };
        let decoded_fb: calendar::FreeBusyResponse =
            serde_json::from_str(&serde_json::to_string(&free_busy)?)?;
        assert_eq!(free_busy, decoded_fb);

        let free_slots = calendar::FindFreeSlotsResponse {
            space_id,
            timezone: "Asia/Shanghai".to_string(),
            duration_minutes: 30,
            slots: vec![calendar::CalendarFreeSlot {
                starts_at: now,
                ends_at: now,
            }],
        };
        let decoded_slots: calendar::FindFreeSlotsResponse =
            serde_json::from_str(&serde_json::to_string(&free_slots)?)?;
        assert_eq!(free_slots, decoded_slots);

        let ensure_req = calendar::EnsureDefaultCalendarRequest { space_id };
        let decoded_ensure: calendar::EnsureDefaultCalendarRequest =
            serde_json::from_str(&serde_json::to_string(&ensure_req)?)?;
        assert_eq!(ensure_req, decoded_ensure);

        // Verify double-option rrule semantics on UpdateCalendarEventRequest
        let omitted: calendar::UpdateCalendarEventRequest =
            serde_json::from_value(json!({"title": "Renamed"}))?;
        assert_eq!(omitted.rrule, None);
        let cleared: calendar::UpdateCalendarEventRequest =
            serde_json::from_value(json!({"rrule": null}))?;
        assert_eq!(cleared.rrule, Some(None));
        let updated_rrule: calendar::UpdateCalendarEventRequest =
            serde_json::from_value(json!({"rrule": "FREQ=DAILY"}))?;
        assert_eq!(updated_rrule.rrule, Some(Some("FREQ=DAILY".to_string())));

        let meeting_id = crate::MeetingId::new();
        let action_id = crate::MeetingActionItemId::new();
        let action = meetings::MeetingActionItemSummary {
            id: action_id,
            meeting_id,
            org_id,
            space_id,
            title: "Publish RFC".to_string(),
            assignee_name: Some("Alice".to_string()),
            due_at: Some(now),
            priority: crate::MeetingActionPriority::High,
            status: crate::MeetingActionStatus::Open,
            linked_uri: Some("fdbase://kb/doc-1".to_string()),
            created_by: Some(user_id),
            created_at: now,
            updated_at: now,
        };
        let detail = meetings::MeetingDetail {
            meeting: meetings::MeetingSummary {
                id: meeting_id,
                org_id,
                space_id,
                title: "Q1 Kickoff".to_string(),
                status: crate::MeetingStatus::Completed,
                started_at: Some(now),
                ended_at: Some(now),
                location: "HQ".to_string(),
                participants: vec!["Alice".to_string(), "Bob".to_string()],
                summary_md: "Agreed on milestones.".to_string(),
                has_audio_blob: true,
                audio_filename: Some("kickoff.m4a".to_string()),
                audio_mime_type: Some("audio/mp4".to_string()),
                audio_size_bytes: 1024,
                audio_duration_ms: 60_000,
                consent_mode: "explicit_banner".to_string(),
                transcription_status: "completed".to_string(),
                summary_status: "completed".to_string(),
                calendar_event_id: None,
                linked_uris: vec!["fdbase://calendar/evt-1".to_string()],
                action_item_count: 1,
                open_action_count: 1,
                segment_count: 0,
                created_by: Some(user_id),
                created_at: now,
                updated_at: now,
            },
            transcript_md: "Alice: Let's ship.".to_string(),
            notes_md: "- Milestone 1".to_string(),
            action_items: vec![action],
            segments: Vec::new(),
        };
        let decoded_detail: meetings::MeetingDetail =
            serde_json::from_str(&serde_json::to_string(&detail)?)?;
        assert_eq!(detail, decoded_detail);

        // Backwards-compatible deserialization when v2 fields are omitted
        let legacy_summary: meetings::MeetingSummary = serde_json::from_value(json!({
            "id": meeting_id,
            "org_id": org_id,
            "space_id": space_id,
            "title": "Legacy Meeting",
            "status": "scheduled",
            "started_at": null,
            "ended_at": null,
            "location": "",
            "participants": [],
            "summary_md": "",
            "has_audio_blob": false,
            "audio_filename": null,
            "audio_mime_type": null,
            "audio_size_bytes": 0,
            "linked_uris": [],
            "action_item_count": 0,
            "open_action_count": 0,
            "created_by": null,
            "created_at": now,
            "updated_at": now
        }))?;
        assert_eq!(legacy_summary.audio_duration_ms, 0);
        assert_eq!(legacy_summary.consent_mode, "explicit_banner");
        assert_eq!(legacy_summary.transcription_status, "idle");
        assert_eq!(legacy_summary.summary_status, "idle");
        assert_eq!(legacy_summary.calendar_event_id, None);
        assert_eq!(legacy_summary.segment_count, 0);

        Ok(())
    }

    #[test]
    fn workflows_dtos_roundtrip_and_never_expose_webhook_secret()
    -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc::now();
        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let user_id = UserId::new();
        let workflow_id = crate::WorkflowId::new();
        let run_id = crate::WorkflowRunId::new();
        let step_run_id = crate::WorkflowStepRunId::new();
        let approval_id = ApprovalId::new();

        let step = workflows::WorkflowStepSpec {
            step_key: "approve_write".to_string(),
            name: "Approve Write Action".to_string(),
            kind: crate::WorkflowStepKind::WriteAction,
            depends_on: vec!["fetch_context".to_string()],
            requires_approval: true,
            config_json: json!({"target": "ontology"}),
            when: Some(json!({"step": "check", "branch": "true"})),
            timeout_secs: Some(60),
            max_retries: Some(2),
            continue_on_error: false,
        };
        let def = workflows::WorkflowDefinitionSummary {
            id: workflow_id,
            org_id,
            space_id,
            name: "Deploy Approval Flow".to_string(),
            description: "DAG workflow with HITL checkpoint".to_string(),
            trigger_kind: crate::WorkflowTriggerKind::Webhook,
            trigger_config_json: json!({"path": "/hooks/deploy"}),
            steps: vec![step.clone()],
            enabled: true,
            has_webhook_secret: true,
            version: 2,
            next_run_at: None,
            last_run_at: Some(now),
            created_by: Some(user_id),
            created_at: now,
            updated_at: now,
        };
        let def_val = serde_json::to_value(&def)?;
        assert_eq!(def_val.get("has_webhook_secret"), Some(&json!(true)));
        assert!(def_val.get("webhook_secret").is_none());
        let decoded_def: workflows::WorkflowDefinitionSummary = serde_json::from_value(def_val)?;
        assert_eq!(def, decoded_def);

        // Backward-compatibility: legacy WorkflowStepSpec JSON without v2 fields must deserialize.
        let legacy_step: workflows::WorkflowStepSpec = serde_json::from_value(json!({
            "step_key": "legacy",
            "name": "Legacy Step",
            "kind": "compute",
            "depends_on": [],
            "requires_approval": false,
            "config_json": {"operation": "echo"}
        }))?;
        assert!(legacy_step.when.is_none());
        assert!(legacy_step.timeout_secs.is_none());
        assert!(legacy_step.max_retries.is_none());
        assert!(!legacy_step.continue_on_error);

        let create_req = workflows::CreateWorkflowRequest {
            space_id,
            name: "Deploy Approval Flow".to_string(),
            description: Some("DAG workflow".to_string()),
            trigger_kind: Some(crate::WorkflowTriggerKind::Manual),
            trigger_config_json: Some(json!({})),
            steps: vec![step.clone()],
            enabled: Some(true),
            webhook_secret: Some("whsec_test_123".to_string()),
        };
        let decoded_create: workflows::CreateWorkflowRequest =
            serde_json::from_str(&serde_json::to_string(&create_req)?)?;
        assert_eq!(create_req, decoded_create);

        let update_req = workflows::UpdateWorkflowRequest {
            name: Some("Deploy Approval Flow v2".to_string()),
            description: None,
            trigger_kind: Some(crate::WorkflowTriggerKind::Schedule),
            trigger_config_json: Some(json!({"cron": "0 9 * * *"})),
            steps: Some(vec![step]),
            enabled: Some(false),
            webhook_secret: None,
        };
        let decoded_update: workflows::UpdateWorkflowRequest =
            serde_json::from_str(&serde_json::to_string(&update_req)?)?;
        assert_eq!(update_req, decoded_update);

        let step_run = workflows::WorkflowStepRunSummary {
            id: step_run_id,
            run_id,
            step_key: "approve_write".to_string(),
            step_name: "Approve Write Action".to_string(),
            kind: crate::WorkflowStepKind::WriteAction,
            step_order: 1,
            status: crate::WorkflowStepStatus::WaitingApproval,
            attempt_count: 1,
            input_json: json!({"env": "prod"}),
            output_json: json!({}),
            error_message: None,
            approval_id: Some(approval_id),
            started_at: Some(now),
            finished_at: None,
        };
        let run = workflows::WorkflowRunSummary {
            id: run_id,
            workflow_id,
            org_id,
            space_id,
            trigger_kind: crate::WorkflowTriggerKind::Manual,
            status: crate::WorkflowRunStatus::WaitingApproval,
            workflow_version: 2,
            idempotency_key: Some("idem-123".to_string()),
            input_json: json!({"env": "prod"}),
            output_json: json!({}),
            checkpoint_json: json!({"completed_steps": ["fetch_context"]}),
            current_step_key: Some("approve_write".to_string()),
            waiting_approval_id: Some(approval_id),
            error_message: None,
            triggered_by: Some(user_id),
            started_at: now,
            finished_at: None,
        };
        let detail = workflows::WorkflowRunDetail {
            run,
            steps: vec![step_run],
        };
        let decoded_detail: workflows::WorkflowRunDetail =
            serde_json::from_str(&serde_json::to_string(&detail)?)?;
        assert_eq!(detail, decoded_detail);

        let trigger_req = workflows::TriggerWorkflowRequest {
            input_json: Some(json!({"env": "staging"})),
            idempotency_key: Some("req-001".to_string()),
        };
        let cancel_req = workflows::CancelWorkflowRunRequest {
            reason: Some("operator cancelled".to_string()),
        };
        let decoded_cancel: workflows::CancelWorkflowRunRequest =
            serde_json::from_str(&serde_json::to_string(&cancel_req)?)?;
        assert_eq!(cancel_req, decoded_cancel);

        let retry_req = workflows::RetryWorkflowRunRequest { from_scratch: true };
        let decoded_retry: workflows::RetryWorkflowRunRequest =
            serde_json::from_str(&serde_json::to_string(&retry_req)?)?;
        assert_eq!(retry_req, decoded_retry);
        let decoded_trigger: workflows::TriggerWorkflowRequest =
            serde_json::from_str(&serde_json::to_string(&trigger_req)?)?;
        assert_eq!(trigger_req, decoded_trigger);

        let resume_req = workflows::ResumeWorkflowRequest {
            step_run_id: Some(step_run_id),
            approved: Some(true),
            note: Some("Approved in review".to_string()),
        };
        let decoded_resume: workflows::ResumeWorkflowRequest =
            serde_json::from_str(&serde_json::to_string(&resume_req)?)?;
        assert_eq!(resume_req, decoded_resume);

        Ok(())
    }

    #[test]
    fn fitout_dtos_roundtrip() -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc::now();
        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let install_id = crate::FitoutInstallId::new();
        let revision_id = crate::OverlayRevisionId::new();

        let mut theme_tokens = std::collections::BTreeMap::new();
        theme_tokens.insert("accent".to_string(), "#0ea5e9".to_string());
        let manifest = fitout::FitoutManifestSpec {
            pack_id: "pack.crm.starter".to_string(),
            name: "CRM Starter".to_string(),
            version: "1.0.0".to_string(),
            asset_kind: crate::FitoutAssetKind::Fitout,
            requires_plugins: vec![plugins::CORE_PLUGIN_TABLES.to_string()],
            theme_tokens,
            config_json: json!({"nav": ["accounts", "deals"]}),
        };
        let import_req = fitout::ImportFitoutRequest { space_id, manifest };
        assert_eq!(
            import_req,
            serde_json::from_str(&serde_json::to_string(&import_req)?)?
        );

        let install = fitout::FitoutInstallSummary {
            id: install_id,
            org_id,
            space_id,
            pack_id: "pack.crm.starter".to_string(),
            pack_name: "CRM Starter".to_string(),
            version: "1.1.0".to_string(),
            asset_kind: crate::FitoutAssetKind::Fitout,
            status: crate::FitoutInstallStatus::Upgraded,
            effective_json: json!({"nav": ["accounts", "deals"], "brand": "Acme"}),
            l5_custom_keys: vec!["brand".to_string()],
            created_at: now,
            updated_at: now,
        };
        let patch_req = fitout::ApplyOverlayPatchRequest {
            layer: crate::OverlayLayerKind::L5Tenant,
            version_tag: "1.1.0-tenant.1".to_string(),
            patch_json: json!({"brand": "Acme"}),
        };
        assert_eq!(
            patch_req,
            serde_json::from_str(&serde_json::to_string(&patch_req)?)?
        );

        let upgrade = fitout::OverlayUpgradeResult {
            install,
            version_before: "1.0.0".to_string(),
            version_after: "1.1.0".to_string(),
            vendor_keys_applied: vec!["nav".to_string()],
            tenant_l5_keys_preserved: vec!["brand".to_string()],
        };
        assert_eq!(
            upgrade,
            serde_json::from_str(&serde_json::to_string(&upgrade)?)?
        );

        let revision = fitout::OverlayRevisionSummary {
            id: revision_id,
            install_id,
            layer: crate::OverlayLayerKind::L4Vendor,
            version_tag: "1.1.0".to_string(),
            patch_json: json!({"nav": ["accounts", "deals"]}),
            created_at: now,
        };
        assert_eq!(
            revision,
            serde_json::from_str(&serde_json::to_string(&revision)?)?
        );

        Ok(())
    }

    #[test]
    fn compat_dtos_roundtrip() -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc::now();
        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let caps = compat::ClientCapabilitiesResponse {
            server_version: "0.1.0".to_string(),
            api_version: "v1".to_string(),
            min_client_version: compat::MinClientVersion {
                desktop: "0.1.0".to_string(),
                ios: "0.1.0".to_string(),
                android: "0.1.0".to_string(),
            },
            space_id: Some(space_id),
            enabled_plugins: vec!["core.chat".to_string(), "core.workspace".to_string()],
            features: vec!["events.sse.since_rev".to_string()],
            client_compatible: true,
            update_required: false,
            required_min_version: None,
        };
        assert_eq!(caps, serde_json::from_str(&serde_json::to_string(&caps)?)?);

        let pair_req = compat::PairCodeRedeemRequest {
            code: "fdb_pc_sample".to_string(),
            device_name: Some("iPhone 17".to_string()),
            platform: Some("ios".to_string()),
        };
        assert_eq!(
            pair_req,
            serde_json::from_str(&serde_json::to_string(&pair_req)?)?
        );

        let hb_req = compat::ComputeNodeHeartbeatRequest {
            slug: "mac-studio-01".to_string(),
            name: Some("Mac Studio".to_string()),
            kind: Some("desktop_local".to_string()),
            protocol_version: Some("1.0".to_string()),
            max_slots: 4,
            active_slots: 1,
            capabilities: vec!["local_files".to_string()],
        };
        assert_eq!(
            hb_req,
            serde_json::from_str(&serde_json::to_string(&hb_req)?)?
        );

        let hb_resp = compat::ComputeNodeHeartbeatResponse {
            slug: "mac-studio-01".to_string(),
            org_id,
            status: "online".to_string(),
            protocol_version: "1.0".to_string(),
            server_time: now,
            heartbeat_interval_secs: 30,
        };
        assert_eq!(
            hb_resp,
            serde_json::from_str(&serde_json::to_string(&hb_resp)?)?
        );

        Ok(())
    }
}

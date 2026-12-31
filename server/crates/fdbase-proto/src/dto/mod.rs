//! API Data Transfer Objects (DTOs) organized by functional domain.

pub mod approvals;
pub mod audit;
pub mod auth;
pub mod calendar;
pub mod channels;
pub mod chat;
pub mod collab;
pub mod compat;
pub mod connectors;
pub mod devstudio;
pub mod events;
pub mod ext;
pub mod fitout;
pub mod gateway;
pub mod gitkb;
pub mod kb;
pub mod mcp;
pub mod meetings;
pub mod oidc;
pub mod ontology;
pub mod plugins;
pub mod projects;
pub mod rag;
pub mod refinery;
pub mod settings;
pub mod setup;
pub mod shares;
pub mod skills;
pub mod spaces;
pub mod tables;
pub mod updater;
pub mod workflows;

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
            created_at: now,
            updated_at: now,
        };
        let val = serde_json::to_value(&summary)?;
        assert_eq!(val.get("has_api_key"), Some(&json!(true)));
        assert!(val.get("api_key").is_none());
        assert!(val.get("secret").is_none());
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
        };
        let completed = chat::ChatStreamEvent::Completed {
            message: msg,
            usage: Some(chat::TokenUsage {
                prompt_tokens: 10,
                completion_tokens: 20,
                total_tokens: 30,
            }),
        };
        let decoded_completed: chat::ChatStreamEvent =
            serde_json::from_str(&serde_json::to_string(&completed)?)?;
        assert_eq!(completed, decoded_completed);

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

        let send_req_with_docs: chat::SendMessageRequest =
            serde_json::from_value(json!({"content": "hi", "referenced_doc_ids": [doc_id]}))?;
        assert_eq!(send_req_with_docs.referenced_doc_ids, vec![doc_id]);

        Ok(())
    }

    #[test]
    fn plugin_dtos_and_mappings_roundtrip() -> Result<(), Box<dyn std::error::Error>> {
        assert_eq!(
            plugins::plugin_id_for_module("chat"),
            Some(plugins::CORE_PLUGIN_CHAT)
        );
        assert_eq!(
            plugins::plugin_id_for_module("kb"),
            Some(plugins::CORE_PLUGIN_KB)
        );
        assert_eq!(
            plugins::plugin_id_for_module("tables"),
            Some(plugins::CORE_PLUGIN_TABLES)
        );
        assert_eq!(
            plugins::plugin_id_for_module("calendar"),
            Some(plugins::CORE_PLUGIN_CALENDAR)
        );
        assert_eq!(
            plugins::plugin_id_for_module("meetings"),
            Some(plugins::CORE_PLUGIN_MEETINGS)
        );
        assert_eq!(
            plugins::plugin_id_for_module("projects"),
            Some(plugins::CORE_PLUGIN_PROJECTS)
        );
        assert_eq!(
            plugins::plugin_id_for_module("collab"),
            Some(plugins::CORE_PLUGIN_COLLAB)
        );
        assert_eq!(
            plugins::plugin_id_for_module("refinery"),
            Some(plugins::CORE_PLUGIN_REFINERY)
        );
        assert_eq!(
            plugins::plugin_id_for_module("rag"),
            Some(plugins::CORE_PLUGIN_RAG)
        );
        assert_eq!(
            plugins::plugin_id_for_module("gitkb"),
            Some(plugins::CORE_PLUGIN_GITKB)
        );
        assert_eq!(
            plugins::plugin_id_for_module("workflows"),
            Some(plugins::CORE_PLUGIN_WORKFLOWS)
        );
        assert_eq!(
            plugins::plugin_id_for_module("ontology"),
            Some(plugins::CORE_PLUGIN_ONTOLOGY)
        );
        assert_eq!(
            plugins::plugin_id_for_module("connectors"),
            Some(plugins::CORE_PLUGIN_CONNECTORS)
        );
        assert_eq!(
            plugins::plugin_id_for_module("channels"),
            Some(plugins::CORE_PLUGIN_CHANNELS)
        );
        assert_eq!(
            plugins::plugin_id_for_module("devstudio"),
            Some(plugins::CORE_PLUGIN_DEVSTUDIO)
        );
        assert_eq!(plugins::plugin_id_for_module("unknown"), None);

        assert_eq!(
            plugins::module_id_for_plugin(plugins::CORE_PLUGIN_CHAT),
            Some("chat")
        );
        assert_eq!(
            plugins::module_id_for_plugin(plugins::CORE_PLUGIN_KB),
            Some("kb")
        );
        assert_eq!(
            plugins::module_id_for_plugin(plugins::CORE_PLUGIN_TABLES),
            Some("tables")
        );
        assert_eq!(
            plugins::module_id_for_plugin(plugins::CORE_PLUGIN_CALENDAR),
            Some("calendar")
        );
        assert_eq!(
            plugins::module_id_for_plugin(plugins::CORE_PLUGIN_MEETINGS),
            Some("meetings")
        );
        assert_eq!(
            plugins::module_id_for_plugin(plugins::CORE_PLUGIN_PROJECTS),
            Some("projects")
        );
        assert_eq!(
            plugins::module_id_for_plugin(plugins::CORE_PLUGIN_COLLAB),
            Some("collab")
        );
        assert_eq!(
            plugins::module_id_for_plugin(plugins::CORE_PLUGIN_REFINERY),
            Some("refinery")
        );
        assert_eq!(
            plugins::module_id_for_plugin(plugins::CORE_PLUGIN_RAG),
            Some("rag")
        );
        assert_eq!(
            plugins::module_id_for_plugin(plugins::CORE_PLUGIN_GITKB),
            Some("gitkb")
        );
        assert_eq!(
            plugins::module_id_for_plugin(plugins::CORE_PLUGIN_WORKFLOWS),
            Some("workflows")
        );
        assert_eq!(
            plugins::module_id_for_plugin(plugins::CORE_PLUGIN_ONTOLOGY),
            Some("ontology")
        );
        assert_eq!(
            plugins::module_id_for_plugin(plugins::CORE_PLUGIN_CONNECTORS),
            Some("connectors")
        );
        assert_eq!(
            plugins::module_id_for_plugin(plugins::CORE_PLUGIN_CHANNELS),
            Some("channels")
        );
        assert_eq!(
            plugins::module_id_for_plugin(plugins::CORE_PLUGIN_DEVSTUDIO),
            Some("devstudio")
        );
        assert_eq!(plugins::module_id_for_plugin("ext.custom"), None);

        let now = Utc::now();
        let space_id = SpaceId::new();
        let summary = plugins::PluginSummary {
            id: plugins::CORE_PLUGIN_KB.to_string(),
            module_id: "kb".to_string(),
            name: "Knowledge Base".to_string(),
            description: "Workspace documents and semantic search".to_string(),
            category: "core".to_string(),
            default_enabled: true,
            org_enabled: true,
            space_override: Some(false),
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
                    created_by: Some(user_id),
                    updated_by: None,
                    created_at: now,
                    updated_at: now,
                }],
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
            attendees: vec!["alice@fdbase.local".to_string()],
            linked_uris: vec!["fdbase://meetings/1".to_string()],
            external_uid: Some("uid-1@fdbase.local".to_string()),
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
        };
        let decoded_fb: calendar::FreeBusyResponse =
            serde_json::from_str(&serde_json::to_string(&free_busy)?)?;
        assert_eq!(free_busy, decoded_fb);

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
                linked_uris: vec!["fdbase://calendar/evt-1".to_string()],
                action_item_count: 1,
                open_action_count: 1,
                created_by: Some(user_id),
                created_at: now,
                updated_at: now,
            },
            transcript_md: "Alice: Let's ship.".to_string(),
            notes_md: "- Milestone 1".to_string(),
            action_items: vec![action],
        };
        let decoded_detail: meetings::MeetingDetail =
            serde_json::from_str(&serde_json::to_string(&detail)?)?;
        assert_eq!(detail, decoded_detail);

        Ok(())
    }

    #[test]
    fn projects_dtos_and_double_option_roundtrip() -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc::now();
        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let user_id = UserId::new();
        let project_id = crate::ProjectId::new();
        let milestone_id = crate::MilestoneId::new();
        let task_id = crate::TaskId::new();

        let project = projects::ProjectSummary {
            id: project_id,
            org_id,
            space_id,
            key: "FDB".to_string(),
            name: "Core Platform".to_string(),
            description: "Microkernel roadmap".to_string(),
            status: crate::ProjectStatus::Active,
            lead_name: Some("Alice".to_string()),
            color: "#6366f1".to_string(),
            milestone_count: 1,
            task_count: 1,
            done_task_count: 0,
            created_by: Some(user_id),
            created_at: now,
            updated_at: now,
        };
        let milestone = projects::MilestoneSummary {
            id: milestone_id,
            project_id,
            org_id,
            space_id,
            title: "v0.3 Launch".to_string(),
            description: "Ship projects workbench".to_string(),
            status: crate::MilestoneStatus::Open,
            due_at: Some(now),
            task_count: 1,
            done_task_count: 0,
            position: 0,
            created_by: Some(user_id),
            created_at: now,
            updated_at: now,
        };
        let task = projects::TaskSummary {
            id: task_id,
            project_id,
            milestone_id: Some(milestone_id),
            org_id,
            space_id,
            sequence_no: 1,
            title: "Implement state machine".to_string(),
            description: "Guard illegal transitions".to_string(),
            status: crate::TaskStatus::InProgress,
            priority: crate::TaskPriority::Urgent,
            assignee_name: Some("Bob".to_string()),
            due_at: Some(now),
            labels: vec!["backend".to_string(), "t31".to_string()],
            linked_uris: vec!["fdb://kb/doc/1".to_string()],
            position: 10,
            created_by: Some(user_id),
            created_at: now,
            updated_at: now,
        };
        let detail = projects::ProjectDetail {
            project,
            milestones: vec![milestone],
            tasks: vec![task.clone()],
        };
        let decoded_detail: projects::ProjectDetail =
            serde_json::from_str(&serde_json::to_string(&detail)?)?;
        assert_eq!(detail, decoded_detail);

        let batch_req = projects::BatchTransitionTasksRequest {
            task_ids: vec![task_id],
            status: crate::TaskStatus::InReview,
            note: Some("Ready for QA".to_string()),
        };
        let decoded_batch_req: projects::BatchTransitionTasksRequest =
            serde_json::from_str(&serde_json::to_string(&batch_req)?)?;
        assert_eq!(batch_req, decoded_batch_req);

        let batch_resp = projects::BatchTransitionTasksResponse {
            updated_count: 1,
            tasks: vec![task],
        };
        let decoded_batch_resp: projects::BatchTransitionTasksResponse =
            serde_json::from_str(&serde_json::to_string(&batch_resp)?)?;
        assert_eq!(batch_resp, decoded_batch_resp);

        let transition_req = projects::TransitionTaskRequest {
            status: crate::TaskStatus::Done,
            note: None,
        };
        let decoded_transition: projects::TransitionTaskRequest =
            serde_json::from_str(&serde_json::to_string(&transition_req)?)?;
        assert_eq!(transition_req, decoded_transition);

        // Verify double-option semantics on UpdateMilestoneRequest
        let ms_omitted: projects::UpdateMilestoneRequest =
            serde_json::from_value(json!({"title": "Renamed"}))?;
        assert_eq!(ms_omitted.due_at, None);
        let ms_cleared: projects::UpdateMilestoneRequest =
            serde_json::from_value(json!({"due_at": null}))?;
        assert_eq!(ms_cleared.due_at, Some(None));
        let ms_set: projects::UpdateMilestoneRequest =
            serde_json::from_value(json!({"due_at": now}))?;
        assert_eq!(ms_set.due_at, Some(Some(now)));

        // Verify double-option semantics on UpdateTaskRequest
        let task_omitted: projects::UpdateTaskRequest =
            serde_json::from_value(json!({"title": "Renamed"}))?;
        assert_eq!(task_omitted.milestone_id, None);
        assert_eq!(task_omitted.assignee_name, None);
        assert_eq!(task_omitted.due_at, None);

        let task_cleared: projects::UpdateTaskRequest = serde_json::from_value(json!({
            "milestone_id": null,
            "assignee_name": null,
            "due_at": null
        }))?;
        assert_eq!(task_cleared.milestone_id, Some(None));
        assert_eq!(task_cleared.assignee_name, Some(None));
        assert_eq!(task_cleared.due_at, Some(None));

        let task_set: projects::UpdateTaskRequest = serde_json::from_value(json!({
            "milestone_id": milestone_id,
            "assignee_name": "Carol",
            "due_at": now
        }))?;
        assert_eq!(task_set.milestone_id, Some(Some(milestone_id)));
        assert_eq!(task_set.assignee_name, Some(Some("Carol".to_string())));
        assert_eq!(task_set.due_at, Some(Some(now)));

        Ok(())
    }

    #[test]
    fn collab_and_refinery_dtos_and_events_roundtrip() -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc::now();
        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let user_id = UserId::new();
        let thread_id = crate::CollabThreadId::new();
        let comment_id = crate::CollabCommentId::new();

        let anchor = collab::CollabAnchor {
            quote: Some("Zero-drift contract".to_string()),
            section_path: Some("Architecture > L0".to_string()),
            page_no: Some(2),
            start_offset: Some(120),
            end_offset: Some(139),
            bbox_json: Some(json!({"x": 0.1, "y": 0.2, "w": 0.5, "h": 0.05})),
        };
        let comment = collab::CollabCommentView {
            id: comment_id,
            thread_id,
            org_id,
            space_id,
            author_user_id: user_id,
            author_name: "Alice".to_string(),
            body: "Looks great @bob".to_string(),
            mentions: vec!["bob".to_string()],
            created_at: now,
            updated_at: now,
        };
        let thread = collab::CollabThreadSummary {
            id: thread_id,
            org_id,
            space_id,
            target_uri: "fdb://kb/doc/42".to_string(),
            status: crate::CollabThreadStatus::Open,
            anchor: anchor.clone(),
            created_by: user_id,
            created_by_name: "Alice".to_string(),
            resolved_by: None,
            resolved_at: None,
            comment_count: 1,
            comments: vec![comment],
            created_at: now,
            updated_at: now,
        };
        let decoded_thread: collab::CollabThreadSummary =
            serde_json::from_str(&serde_json::to_string(&thread)?)?;
        assert_eq!(thread, decoded_thread);

        let create_thread = collab::CreateCollabThreadRequest {
            space_id,
            target_uri: "fdb://kb/doc/42".to_string(),
            anchor: Some(anchor),
            body: "Initial note".to_string(),
        };
        let decoded_create_thread: collab::CreateCollabThreadRequest =
            serde_json::from_str(&serde_json::to_string(&create_thread)?)?;
        assert_eq!(create_thread, decoded_create_thread);

        let create_comment = collab::CreateCollabCommentRequest {
            body: "Follow-up".to_string(),
        };
        let decoded_create_comment: collab::CreateCollabCommentRequest =
            serde_json::from_str(&serde_json::to_string(&create_comment)?)?;
        assert_eq!(create_comment, decoded_create_comment);

        let status_req = collab::UpdateCollabThreadStatusRequest {
            status: crate::CollabThreadStatus::Resolved,
        };
        let decoded_status_req: collab::UpdateCollabThreadStatusRequest =
            serde_json::from_str(&serde_json::to_string(&status_req)?)?;
        assert_eq!(status_req, decoded_status_req);

        let heartbeat = collab::CollabPresenceHeartbeatRequest {
            space_id,
            target_uri: "fdb://kb/doc/42".to_string(),
            cursor_label: Some("Section 2".to_string()),
        };
        let decoded_heartbeat: collab::CollabPresenceHeartbeatRequest =
            serde_json::from_str(&serde_json::to_string(&heartbeat)?)?;
        assert_eq!(heartbeat, decoded_heartbeat);

        let member = collab::CollabPresenceMember {
            user_id,
            display_name: "Alice".to_string(),
            target_uri: "fdb://kb/doc/42".to_string(),
            cursor_label: Some("Section 2".to_string()),
            last_seen_at: now,
        };
        let decoded_member: collab::CollabPresenceMember =
            serde_json::from_str(&serde_json::to_string(&member)?)?;
        assert_eq!(member, decoded_member);

        let collab_ev = events::SequencedEvent {
            rev: 99,
            event: events::SystemEvent::CollabActivity {
                org_id,
                space_id,
                target_uri: "fdb://kb/doc/42".to_string(),
                thread_id,
                action: "comment_created".to_string(),
                actor_name: "Alice".to_string(),
                mentions: vec!["bob".to_string()],
                attention_dot: events::AttentionDot::Unread,
            },
        };
        let collab_ev_val = serde_json::to_value(&collab_ev)?;
        assert_eq!(collab_ev_val.get("type"), Some(&json!("collab_activity")));
        assert_eq!(collab_ev_val.get("action"), Some(&json!("comment_created")));
        let decoded_collab_ev: events::SequencedEvent = serde_json::from_value(collab_ev_val)?;
        assert_eq!(collab_ev, decoded_collab_ev);

        let refinery_doc_id = crate::RefineryDocumentId::new();
        let chunk_id = crate::RefineryChunkId::new();
        let doc = refinery::RefineryDocumentSummary {
            id: refinery_doc_id,
            org_id,
            space_id,
            source_uri: "fdb://kb/doc/42".to_string(),
            title: "Design Spec".to_string(),
            filename: "spec.md".to_string(),
            mime_type: "text/markdown".to_string(),
            size_bytes: 2048,
            content_sha256: "a".repeat(64),
            parser_kind: crate::RefineryParserKind::Builtin,
            status: crate::RefineryJobStatus::Ready,
            job_id: Some(uuid::Uuid::new_v4()),
            chunk_count: 1,
            page_count: 3,
            error_message: None,
            created_by: Some(user_id),
            created_at: now,
            updated_at: now,
        };
        let chunk = refinery::RefineryChunkView {
            id: chunk_id,
            refinery_doc_id,
            org_id,
            space_id,
            source_uri: "fdb://kb/doc/42".to_string(),
            chunk_index: 0,
            heading_path: vec!["Intro".to_string(), "Scope".to_string()],
            page_no: 1,
            start_offset: 0,
            end_offset: 180,
            bbox: Some(refinery::ChunkBbox {
                page: 1,
                x: 0.05,
                y: 0.1,
                w: 0.9,
                h: 0.25,
            }),
            content: "Refined text chunk".to_string(),
            token_estimate: 42,
            created_at: now,
        };
        let detail = refinery::RefineryDocumentDetail {
            document: doc,
            chunks: vec![chunk.clone()],
        };
        let decoded_detail: refinery::RefineryDocumentDetail =
            serde_json::from_str(&serde_json::to_string(&detail)?)?;
        assert_eq!(detail, decoded_detail);

        let submit_req = refinery::SubmitRefineryTextRequest {
            space_id,
            source_uri: "fdb://kb/doc/42".to_string(),
            title: "Design Spec".to_string(),
            filename: Some("spec.md".to_string()),
            mime_type: Some("text/markdown".to_string()),
            content: "# Intro\nRefined text chunk".to_string(),
            parser_kind: Some(crate::RefineryParserKind::Builtin),
        };
        let decoded_submit: refinery::SubmitRefineryTextRequest =
            serde_json::from_str(&serde_json::to_string(&submit_req)?)?;
        assert_eq!(submit_req, decoded_submit);

        let hit = refinery::RefinerySearchHit {
            chunk,
            document_title: "Design Spec".to_string(),
            snippet: "<b>Refined</b> text chunk".to_string(),
            rank: 0.92,
        };
        let decoded_hit: refinery::RefinerySearchHit =
            serde_json::from_str(&serde_json::to_string(&hit)?)?;
        assert_eq!(hit, decoded_hit);

        Ok(())
    }

    #[test]
    fn rag_dtos_roundtrip() -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc::now();
        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let user_id = UserId::new();
        let rag_doc_id = crate::RagDocumentId::new();
        let rag_chunk_id = crate::RagChunkId::new();

        let status = rag::RagStatusResponse {
            mode: crate::RagBackendMode::PurePgFallback,
            pgvector_available: false,
            pgvector_installed: false,
            embedding_dim: 1536,
            document_count: 3,
            chunk_count: 18,
        };
        let decoded_status: rag::RagStatusResponse =
            serde_json::from_str(&serde_json::to_string(&status)?)?;
        assert_eq!(status, decoded_status);

        let doc = rag::RagDocumentSummary {
            id: rag_doc_id,
            org_id,
            space_id,
            source_uri: "fdb://kb/doc/99".to_string(),
            title: "RAG Architecture".to_string(),
            content_sha256: "b".repeat(64),
            status: crate::RagIndexStatus::Ready,
            embedding_model: "hash-local-v1".to_string(),
            embedding_dim: 256,
            chunk_count: 4,
            job_id: Some(uuid::Uuid::new_v4()),
            error_message: None,
            created_by: Some(user_id),
            created_at: now,
            updated_at: now,
        };
        let decoded_doc: rag::RagDocumentSummary =
            serde_json::from_str(&serde_json::to_string(&doc)?)?;
        assert_eq!(doc, decoded_doc);

        let index_req = rag::IndexRagDocumentRequest {
            space_id,
            source_uri: "fdb://kb/doc/99".to_string(),
            title: "RAG Architecture".to_string(),
            content: Some("# RAG\nHybrid retrieval".to_string()),
            chunks: Some(vec![rag::RagChunkInput {
                chunk_index: 0,
                heading_path: vec!["RAG".to_string()],
                page_no: Some(1),
                content: "Hybrid retrieval".to_string(),
                embedding: Some(vec![0.25, 0.5, 0.75]),
            }]),
            embedding_model: Some("hash-local-v1".to_string()),
        };
        let decoded_index_req: rag::IndexRagDocumentRequest =
            serde_json::from_str(&serde_json::to_string(&index_req)?)?;
        assert_eq!(index_req, decoded_index_req);

        let search_req = rag::RagSearchRequest {
            space_id: Some(space_id),
            query: "hybrid retrieval".to_string(),
            query_vector: Some(vec![0.25, 0.5, 0.75]),
            limit: Some(10),
            strategy: Some(crate::RagSearchStrategy::Hybrid),
        };
        let decoded_search_req: rag::RagSearchRequest =
            serde_json::from_str(&serde_json::to_string(&search_req)?)?;
        assert_eq!(search_req, decoded_search_req);

        let search_resp = rag::RagSearchResponse {
            mode: crate::RagBackendMode::PgVector,
            strategy: crate::RagSearchStrategy::Hybrid,
            query: "hybrid retrieval".to_string(),
            hits: vec![rag::RagSearchHit {
                chunk_id: rag_chunk_id,
                rag_doc_id,
                org_id,
                space_id,
                source_uri: "fdb://kb/doc/99".to_string(),
                document_title: "RAG Architecture".to_string(),
                chunk_index: 0,
                heading_path: vec!["RAG".to_string()],
                page_no: 1,
                snippet: "<b>Hybrid</b> retrieval".to_string(),
                content: "Hybrid retrieval".to_string(),
                lexical_score: 0.85,
                vector_score: 0.91,
                rrf_score: 0.032,
            }],
        };
        let decoded_search_resp: rag::RagSearchResponse =
            serde_json::from_str(&serde_json::to_string(&search_resp)?)?;
        assert_eq!(search_resp, decoded_search_resp);

        Ok(())
    }

    #[test]
    fn gitkb_dtos_roundtrip_and_never_expose_secret() -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc::now();
        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let user_id = UserId::new();
        let repo_id = crate::GitKbRepoId::new();
        let run_id = crate::GitKbSyncRunId::new();
        let approval_id = ApprovalId::new();
        let doc_id = crate::DocumentId::new();
        let scheme = "https";
        let remote_url = format!("{scheme}://git.local/org/kb.git");

        let config = gitkb::GitKbRepoConfigSummary {
            id: repo_id,
            org_id,
            space_id,
            remote_url: remote_url.clone(),
            branch: "main".to_string(),
            path_prefix: "docs".to_string(),
            auth_kind: crate::GitKbAuthKind::Pat,
            has_credential: true,
            credential_fingerprint: Some("sha256:abcd1234".to_string()),
            allow_ssh: false,
            require_push_approval: true,
            auto_rag_sync: true,
            last_synced_commit: Some("0123456789abcdef".to_string()),
            last_sync_status: crate::GitKbSyncStatus::Succeeded,
            last_sync_error: None,
            last_synced_at: Some(now),
            created_at: now,
            updated_at: now,
        };
        let config_val = serde_json::to_value(&config)?;
        assert_eq!(config_val.get("has_credential"), Some(&json!(true)));
        assert!(config_val.get("credential_secret").is_none());
        assert!(config_val.get("secret").is_none());
        assert!(config_val.get("pat").is_none());
        assert!(config_val.get("ssh_key").is_none());
        let decoded_config: gitkb::GitKbRepoConfigSummary = serde_json::from_value(config_val)?;
        assert_eq!(config, decoded_config);

        let upsert_req = gitkb::UpsertGitKbRepoRequest {
            space_id,
            remote_url: remote_url.clone(),
            branch: Some("main".to_string()),
            path_prefix: Some("docs".to_string()),
            auth_kind: Some(crate::GitKbAuthKind::Pat),
            credential_secret: Some("ghp_example_secret".to_string()),
            clear_credential: Some(false),
            allow_ssh: Some(false),
            require_push_approval: Some(true),
            auto_rag_sync: Some(true),
        };
        let decoded_upsert: gitkb::UpsertGitKbRepoRequest =
            serde_json::from_str(&serde_json::to_string(&upsert_req)?)?;
        assert_eq!(upsert_req, decoded_upsert);

        let run = gitkb::GitKbSyncRunSummary {
            id: run_id,
            repo_id,
            space_id,
            direction: crate::GitKbSyncDirection::Push,
            status: crate::GitKbSyncStatus::PendingApproval,
            commit_before: Some("0123456789abcdef".to_string()),
            commit_after: None,
            files_added: 1,
            files_updated: 2,
            files_deleted: 0,
            conflict_paths: vec![],
            message: Some("Awaiting HITL push approval".to_string()),
            approval_id: Some(approval_id),
            triggered_by: Some(user_id),
            created_at: now,
            finished_at: None,
        };
        let sync_result = gitkb::GitKbSyncResult {
            run,
            config,
            approval_id: Some(approval_id),
            requires_approval: true,
            conflict_detected: false,
        };
        let decoded_result: gitkb::GitKbSyncResult =
            serde_json::from_str(&serde_json::to_string(&sync_result)?)?;
        assert_eq!(sync_result, decoded_result);

        let pull_req = gitkb::GitKbPullRequest {
            space_id,
            dry_run: Some(true),
        };
        let decoded_pull: gitkb::GitKbPullRequest =
            serde_json::from_str(&serde_json::to_string(&pull_req)?)?;
        assert_eq!(pull_req, decoded_pull);

        let push_req = gitkb::GitKbPushRequest {
            space_id,
            commit_message: Some("sync: update docs".to_string()),
            dry_run: Some(false),
        };
        let decoded_push: gitkb::GitKbPushRequest =
            serde_json::from_str(&serde_json::to_string(&push_req)?)?;
        assert_eq!(push_req, decoded_push);

        let check_req = gitkb::GitKbRemoteCheckRequest { space_id };
        let decoded_check_req: gitkb::GitKbRemoteCheckRequest =
            serde_json::from_str(&serde_json::to_string(&check_req)?)?;
        assert_eq!(check_req, decoded_check_req);

        let check_resp = gitkb::GitKbRemoteCheckResponse {
            ok: true,
            remote_url,
            branch: "main".to_string(),
            remote_head: Some("fedcba9876543210".to_string()),
            last_synced_commit: Some("0123456789abcdef".to_string()),
            diverged: true,
            message: "Remote has newer commits".to_string(),
        };
        let decoded_check_resp: gitkb::GitKbRemoteCheckResponse =
            serde_json::from_str(&serde_json::to_string(&check_resp)?)?;
        assert_eq!(check_resp, decoded_check_resp);

        let snapshot = gitkb::GitKbFileSnapshot {
            rel_path: "docs/architecture.md".to_string(),
            title: "Architecture".to_string(),
            content_md: "# Architecture\nL0..L4".to_string(),
            kb_doc_id: Some(doc_id),
            content_sha256: "c".repeat(64),
        };
        let decoded_snapshot: gitkb::GitKbFileSnapshot =
            serde_json::from_str(&serde_json::to_string(&snapshot)?)?;
        assert_eq!(snapshot, decoded_snapshot);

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
            created_by: Some(user_id),
            created_at: now,
            updated_at: now,
        };
        let def_val = serde_json::to_value(&def)?;
        assert_eq!(def_val.get("has_webhook_secret"), Some(&json!(true)));
        assert!(def_val.get("webhook_secret").is_none());
        let decoded_def: workflows::WorkflowDefinitionSummary = serde_json::from_value(def_val)?;
        assert_eq!(def, decoded_def);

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
            input_json: json!({"env": "prod"}),
            output_json: json!({}),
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
        };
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
    fn ontology_dtos_roundtrip() -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc::now();
        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let user_id = UserId::new();
        let obj_type_id = crate::OntologyObjectTypeId::new();
        let target_type_id = crate::OntologyObjectTypeId::new();
        let link_type_id = crate::OntologyLinkTypeId::new();
        let action_type_id = crate::OntologyActionTypeId::new();
        let obj_id = crate::OntologyObjectId::new();
        let target_obj_id = crate::OntologyObjectId::new();
        let link_id = crate::OntologyLinkId::new();
        let action_run_id = crate::OntologyActionRunId::new();
        let approval_id = ApprovalId::new();

        let prop = ontology::OntologyPropertySpec {
            key: "ssn".to_string(),
            name: "SSN".to_string(),
            prop_type: "string".to_string(),
            required: true,
            psp: Some(ontology::OntologyPspRule {
                allowed_roles: vec!["owner".to_string(), "admin".to_string()],
                mask_kind: crate::OntologyPspMaskKind::Partial,
                mask_replacement: Some("***-**-****".to_string()),
            }),
        };
        let osp = ontology::OntologyOspRule {
            allowed_roles: vec![
                "owner".to_string(),
                "admin".to_string(),
                "member".to_string(),
            ],
            restrict_to_owner_for_roles: vec!["member".to_string()],
            owner_field: Some("owner_user_id".to_string()),
        };
        let obj_type = ontology::OntologyObjectTypeSummary {
            id: obj_type_id,
            org_id,
            space_id,
            api_name: "customer".to_string(),
            display_name: "Customer".to_string(),
            description: "Customer account entity".to_string(),
            primary_key_field: "customer_code".to_string(),
            properties: vec![prop.clone()],
            osp_policy: osp.clone(),
            created_at: now,
            updated_at: now,
        };
        let decoded_obj_type: ontology::OntologyObjectTypeSummary =
            serde_json::from_str(&serde_json::to_string(&obj_type)?)?;
        assert_eq!(obj_type, decoded_obj_type);

        let create_type = ontology::CreateOntologyObjectTypeRequest {
            space_id,
            api_name: "customer".to_string(),
            display_name: "Customer".to_string(),
            description: Some("Customer account entity".to_string()),
            primary_key_field: Some("customer_code".to_string()),
            properties: vec![prop.clone()],
            osp_policy: Some(osp.clone()),
        };
        let decoded_create_type: ontology::CreateOntologyObjectTypeRequest =
            serde_json::from_str(&serde_json::to_string(&create_type)?)?;
        assert_eq!(create_type, decoded_create_type);

        let update_type = ontology::UpdateOntologyObjectTypeRequest {
            display_name: Some("Enterprise Customer".to_string()),
            description: None,
            properties: Some(vec![prop]),
            osp_policy: Some(osp),
        };
        let decoded_update_type: ontology::UpdateOntologyObjectTypeRequest =
            serde_json::from_str(&serde_json::to_string(&update_type)?)?;
        assert_eq!(update_type, decoded_update_type);

        let link_type = ontology::OntologyLinkTypeSummary {
            id: link_type_id,
            org_id,
            space_id,
            api_name: "owns_order".to_string(),
            display_name: "Owns Order".to_string(),
            source_type_id: obj_type_id,
            target_type_id,
            cardinality: "one_to_many".to_string(),
            created_at: now,
        };
        let decoded_link_type: ontology::OntologyLinkTypeSummary =
            serde_json::from_str(&serde_json::to_string(&link_type)?)?;
        assert_eq!(link_type, decoded_link_type);

        let create_link_type = ontology::CreateOntologyLinkTypeRequest {
            space_id,
            api_name: "owns_order".to_string(),
            display_name: "Owns Order".to_string(),
            source_type_id: obj_type_id,
            target_type_id,
            cardinality: Some("one_to_many".to_string()),
        };
        let decoded_create_link_type: ontology::CreateOntologyLinkTypeRequest =
            serde_json::from_str(&serde_json::to_string(&create_link_type)?)?;
        assert_eq!(create_link_type, decoded_create_link_type);

        let action_type = ontology::OntologyActionTypeSummary {
            id: action_type_id,
            org_id,
            space_id,
            api_name: "freeze_account".to_string(),
            display_name: "Freeze Account".to_string(),
            description: "Freeze high-risk customer account".to_string(),
            target_type_id: obj_type_id,
            requires_approval: true,
            risk_level: ApprovalRiskLevel::High,
            allowed_roles: vec!["owner".to_string(), "admin".to_string()],
            allowed_patch_fields: vec!["status".to_string()],
            created_at: now,
        };
        let decoded_action_type: ontology::OntologyActionTypeSummary =
            serde_json::from_str(&serde_json::to_string(&action_type)?)?;
        assert_eq!(action_type, decoded_action_type);

        let create_action_type = ontology::CreateOntologyActionTypeRequest {
            space_id,
            api_name: "freeze_account".to_string(),
            display_name: "Freeze Account".to_string(),
            description: Some("Freeze high-risk customer account".to_string()),
            target_type_id: obj_type_id,
            requires_approval: Some(true),
            risk_level: Some(ApprovalRiskLevel::High),
            allowed_roles: Some(vec!["owner".to_string()]),
            allowed_patch_fields: Some(vec!["status".to_string()]),
        };
        let decoded_create_action_type: ontology::CreateOntologyActionTypeRequest =
            serde_json::from_str(&serde_json::to_string(&create_action_type)?)?;
        assert_eq!(create_action_type, decoded_create_action_type);

        let obj = ontology::OntologyObjectSummary {
            id: obj_id,
            org_id,
            space_id,
            object_type_id: obj_type_id,
            object_type_api_name: "customer".to_string(),
            external_key: "CUST-001".to_string(),
            title: "Acme Corp".to_string(),
            owner_user_id: Some(user_id),
            properties: json!({"ssn": "***-**-6789", "tier": "enterprise"}),
            masked_fields: vec!["ssn".to_string()],
            hidden_fields: vec![],
            created_at: now,
            updated_at: now,
        };
        let query_resp = ontology::QueryOntologyObjectsResponse {
            objects: vec![obj],
            total: 1,
            policy_applied: true,
        };
        let decoded_query_resp: ontology::QueryOntologyObjectsResponse =
            serde_json::from_str(&serde_json::to_string(&query_resp)?)?;
        assert_eq!(query_resp, decoded_query_resp);

        let create_obj = ontology::CreateOntologyObjectRequest {
            space_id,
            object_type_id: obj_type_id,
            external_key: Some("CUST-001".to_string()),
            title: "Acme Corp".to_string(),
            owner_user_id: Some(user_id),
            properties: json!({"tier": "enterprise"}),
        };
        let decoded_create_obj: ontology::CreateOntologyObjectRequest =
            serde_json::from_str(&serde_json::to_string(&create_obj)?)?;
        assert_eq!(create_obj, decoded_create_obj);

        let update_obj = ontology::UpdateOntologyObjectRequest {
            title: Some("Acme Global".to_string()),
            owner_user_id: None,
            properties: Some(json!({"tier": "strategic"})),
        };
        let decoded_update_obj: ontology::UpdateOntologyObjectRequest =
            serde_json::from_str(&serde_json::to_string(&update_obj)?)?;
        assert_eq!(update_obj, decoded_update_obj);

        let query_req = ontology::QueryOntologyObjectsRequest {
            space_id,
            object_type_id: Some(obj_type_id),
            object_type_api_name: Some("customer".to_string()),
            q: Some("Acme".to_string()),
            limit: Some(25),
        };
        let decoded_query_req: ontology::QueryOntologyObjectsRequest =
            serde_json::from_str(&serde_json::to_string(&query_req)?)?;
        assert_eq!(query_req, decoded_query_req);

        let link = ontology::OntologyLinkSummary {
            id: link_id,
            org_id,
            space_id,
            link_type_id,
            source_object_id: obj_id,
            target_object_id: target_obj_id,
            metadata_json: json!({"since": "2026-01-01"}),
            created_at: now,
        };
        let decoded_link: ontology::OntologyLinkSummary =
            serde_json::from_str(&serde_json::to_string(&link)?)?;
        assert_eq!(link, decoded_link);

        let create_link = ontology::CreateOntologyLinkRequest {
            space_id,
            link_type_id,
            source_object_id: obj_id,
            target_object_id: target_obj_id,
            metadata_json: Some(json!({"weight": 1})),
        };
        let decoded_create_link: ontology::CreateOntologyLinkRequest =
            serde_json::from_str(&serde_json::to_string(&create_link)?)?;
        assert_eq!(create_link, decoded_create_link);

        let exec_req = ontology::ExecuteOntologyActionRequest {
            target_object_id: obj_id,
            params_json: json!({"status": "frozen"}),
            note: Some("Risk alert triggered".to_string()),
        };
        let decoded_exec: ontology::ExecuteOntologyActionRequest =
            serde_json::from_str(&serde_json::to_string(&exec_req)?)?;
        assert_eq!(exec_req, decoded_exec);

        let action_run = ontology::OntologyActionRunSummary {
            id: action_run_id,
            org_id,
            space_id,
            action_type_id,
            target_object_id: obj_id,
            status: crate::OntologyActionStatus::PendingApproval,
            params_json: json!({"status": "frozen"}),
            result_json: json!({}),
            approval_id: Some(approval_id),
            requested_by: user_id,
            error_message: None,
            created_at: now,
            executed_at: None,
        };
        let decoded_action_run: ontology::OntologyActionRunSummary =
            serde_json::from_str(&serde_json::to_string(&action_run)?)?;
        assert_eq!(action_run, decoded_action_run);

        Ok(())
    }

    #[test]
    fn connectors_channels_devstudio_and_fitout_dtos_roundtrip()
    -> Result<(), Box<dyn std::error::Error>> {
        let now = Utc::now();
        let org_id = OrgId::new();
        let space_id = SpaceId::new();
        let user_id = UserId::new();
        let conv_id = ConversationId::new();
        let approval_id = ApprovalId::new();
        let connector_id = crate::ConnectorId::new();
        let sync_run_id = crate::ConnectorSyncRunId::new();
        let binding_id = crate::ChannelBindingId::new();
        let card_id = crate::ChannelCardId::new();
        let probe_id = crate::DevStudioProbeId::new();
        let install_id = crate::FitoutInstallId::new();
        let revision_id = crate::OverlayRevisionId::new();

        let connector = connectors::ConnectorSummary {
            id: connector_id,
            org_id,
            space_id,
            name: "Linear Sync".to_string(),
            connector_kind: "linear".to_string(),
            plugin_id: plugins::CORE_PLUGIN_CONNECTORS.to_string(),
            status: crate::ConnectorStatus::Active,
            rate_limit_rpm: 60,
            require_writeback_approval: true,
            cursor_json: json!({"offset": 42}),
            last_sync_status: Some(crate::ConnectorSyncStatus::Succeeded),
            last_synced_at: Some(now),
            created_at: now,
            updated_at: now,
        };
        let conn_val = serde_json::to_value(&connector)?;
        assert!(conn_val.get("secret").is_none());
        let decoded_conn: connectors::ConnectorSummary = serde_json::from_value(conn_val)?;
        assert_eq!(connector, decoded_conn);

        let create_conn = connectors::CreateConnectorRequest {
            space_id,
            name: "Linear Sync".to_string(),
            connector_kind: "linear".to_string(),
            plugin_id: plugins::CORE_PLUGIN_CONNECTORS.to_string(),
            rate_limit_rpm: Some(60),
            require_writeback_approval: Some(true),
            config_json: Some(json!({"team": "ENG"})),
        };
        assert_eq!(
            create_conn,
            serde_json::from_str(&serde_json::to_string(&create_conn)?)?
        );

        let update_conn = connectors::UpdateConnectorRequest {
            name: Some("Linear v2".to_string()),
            status: Some(crate::ConnectorStatus::Paused),
            rate_limit_rpm: Some(30),
            require_writeback_approval: Some(false),
            cursor_json: Some(json!({"offset": 100})),
        };
        assert_eq!(
            update_conn,
            serde_json::from_str(&serde_json::to_string(&update_conn)?)?
        );

        let inbound_req = connectors::ConnectorInboundSyncRequest {
            idempotency_key: "in-001".to_string(),
            origin_echo: Some("echo-token-1".to_string()),
            next_cursor_json: Some(json!({"offset": 50})),
            records_json: vec![json!({"id": "EXT-1"})],
        };
        assert_eq!(
            inbound_req,
            serde_json::from_str(&serde_json::to_string(&inbound_req)?)?
        );

        let writeback_req = connectors::ConnectorWritebackRequest {
            idempotency_key: "wb-001".to_string(),
            target_external_id: "EXT-1".to_string(),
            payload_json: json!({"state": "done"}),
            note: Some("Synced from FDBase".to_string()),
        };
        assert_eq!(
            writeback_req,
            serde_json::from_str(&serde_json::to_string(&writeback_req)?)?
        );

        let sync_run = connectors::ConnectorSyncRunSummary {
            id: sync_run_id,
            connector_id,
            space_id,
            direction: crate::ConnectorDirection::Outbound,
            status: crate::ConnectorSyncStatus::PendingApproval,
            idempotency_key: "wb-001".to_string(),
            origin_echo: None,
            records_processed: 1,
            cursor_after_json: json!({"offset": 50}),
            approval_id: Some(approval_id),
            message: Some("Awaiting writeback approval".to_string()),
            created_at: now,
        };
        let sync_result = connectors::ConnectorSyncResult {
            run: sync_run,
            connector,
            antiloop_blocked: false,
            rate_limited: false,
            requires_approval: true,
            approval_id: Some(approval_id),
            outbound_echo_token: Some("echo-out-1".to_string()),
        };
        assert_eq!(
            sync_result,
            serde_json::from_str(&serde_json::to_string(&sync_result)?)?
        );

        let binding = channels::ChannelBindingSummary {
            id: binding_id,
            org_id,
            space_id,
            provider_kind: crate::ChannelProviderKind::Feishu,
            display_name: "Ops Alerts".to_string(),
            external_chat_id: "oc_12345".to_string(),
            conversation_id: Some(conv_id),
            enabled: true,
            has_signing_secret: true,
            created_at: now,
            updated_at: now,
        };
        let binding_val = serde_json::to_value(&binding)?;
        assert_eq!(binding_val.get("has_signing_secret"), Some(&json!(true)));
        assert!(binding_val.get("signing_secret").is_none());
        let decoded_binding: channels::ChannelBindingSummary = serde_json::from_value(binding_val)?;
        assert_eq!(binding, decoded_binding);

        let create_binding = channels::CreateChannelBindingRequest {
            space_id,
            provider_kind: crate::ChannelProviderKind::Wecom,
            display_name: "Approval Group".to_string(),
            external_chat_id: "wr_999".to_string(),
            conversation_id: None,
            signing_secret: Some("chsec_123".to_string()),
        };
        assert_eq!(
            create_binding,
            serde_json::from_str(&serde_json::to_string(&create_binding)?)?
        );

        let card = channels::ChannelImCardSummary {
            id: card_id,
            binding_id,
            space_id,
            approval_id,
            callback_token: "cb_tok_abc".to_string(),
            title: "Approve Writeback".to_string(),
            summary: "Confirm external sync".to_string(),
            status: crate::ChannelCardStatus::Sent,
            expires_at: now,
            created_at: now,
            resolved_at: None,
        };
        let send_card = channels::SendChannelImCardRequest {
            binding_id,
            approval_id,
            title: "Approve Writeback".to_string(),
            summary: "Confirm external sync".to_string(),
            ttl_secs: Some(900),
        };
        assert_eq!(
            send_card,
            serde_json::from_str(&serde_json::to_string(&send_card)?)?
        );

        let cb_req = channels::ChannelImCardCallbackRequest {
            callback_token: "cb_tok_abc".to_string(),
            decision: ApprovalDecision::Approve,
            timestamp: 1_767_000_000,
            nonce: "nonce-1".to_string(),
            signature: "sig-hex".to_string(),
            actor_external_id: "ou_reviewer".to_string(),
            note: Some("LGTM".to_string()),
        };
        assert_eq!(
            cb_req,
            serde_json::from_str(&serde_json::to_string(&cb_req)?)?
        );

        let cb_resp = channels::ChannelImCardCallbackResponse {
            card,
            approval_id,
            decision: ApprovalDecision::Approve,
            verified: true,
        };
        assert_eq!(
            cb_resp,
            serde_json::from_str(&serde_json::to_string(&cb_resp)?)?
        );

        let probe = devstudio::DevStudioProbeSummary {
            id: probe_id,
            org_id,
            space_id,
            probe_kind: "webhook_hmac".to_string(),
            ok: true,
            summary: "Signature verified".to_string(),
            diagnostics: vec!["hmac-sha256 match".to_string()],
            created_by: Some(user_id),
            created_at: now,
        };
        let probe_val = serde_json::to_value(&probe)?;
        assert!(probe_val.get("test_secret").is_none());
        let decoded_probe: devstudio::DevStudioProbeSummary = serde_json::from_value(probe_val)?;
        assert_eq!(probe, decoded_probe);

        let run_probe = devstudio::RunDevStudioProbeRequest {
            space_id,
            probe_kind: "webhook_hmac".to_string(),
            payload_json: json!({"event": "ping"}),
            signature_header: Some("sha256=deadbeef".to_string()),
            test_secret: Some("probe_secret".to_string()),
        };
        assert_eq!(
            run_probe,
            serde_json::from_str(&serde_json::to_string(&run_probe)?)?
        );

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
            enabled_plugins: vec!["core.chat".to_string(), "core.kb".to_string()],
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

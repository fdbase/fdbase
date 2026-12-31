//! L3 Collaboration module (`fdbase-mod-collab`): anchored annotation threads, comments,
//! `@mention` notifications, and space-scoped presence over `fdb://` resources.
//!
//! `fdbase-mod-collab` depends strictly on `fdbase-proto` and `fdbase-platform` — never on
//! other `fdbase-mod-*` crates or `fdbase-core`.

pub mod domain;
mod repo;
pub mod service;

pub use domain::{
    MAX_ANCHOR_QUOTE_CHARS, MAX_COMMENT_BODY_CHARS, MAX_CURSOR_LABEL_CHARS, MAX_MENTIONS,
    MAX_SECTION_PATH_CHARS, MAX_TARGET_URI_CHARS, PRESENCE_TTL_SECS, extract_mentions,
    sanitize_cursor_label, validate_anchor, validate_comment_body, validate_target_uri,
};
pub use fdbase_proto::dto::collab::{
    CollabAnchor, CollabCommentView, CollabPresenceHeartbeatRequest, CollabPresenceMember,
    CollabThreadSummary, CreateCollabCommentRequest, CreateCollabThreadRequest,
    UpdateCollabThreadStatusRequest,
};
pub use service::CollabService;

use fdbase_proto::{FdbModule, ModuleMeta};

/// Lifecycle registration handle for the Collaboration module.
#[derive(Debug, Default, Clone, Copy)]
pub struct CollabModule;

impl CollabModule {
    pub const MODULE_ID: &'static str = "collab";

    #[must_use]
    pub const fn new() -> Self {
        Self
    }
}

impl FdbModule for CollabModule {
    fn meta(&self) -> ModuleMeta {
        ModuleMeta {
            id: Self::MODULE_ID,
            name: "Collab",
            version: env!("CARGO_PKG_VERSION"),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use fdbase_platform::db::DbPool;
    use fdbase_proto::{
        AppError, CollabThreadStatus, OrgId, Principal, Role, SessionId, SpaceId, UserId,
    };
    use serde_json::json;
    use uuid::Uuid;

    use super::*;

    fn make_principal(org_id: OrgId, user_id: UserId, role: Role, name: &str) -> Principal {
        Principal {
            user_id,
            org_id,
            role,
            email: format!("user-{user_id}@fdbase.local"),
            display_name: name.to_string(),
            session_id: SessionId::new(),
        }
    }

    #[test]
    fn module_metadata_matches_collab_contract() {
        let module = CollabModule::new();
        let meta = module.meta();
        assert_eq!(meta.id, "collab");
        assert_eq!(meta.name, "Collab");
    }

    async fn seed_org_with_spaces(
        db: &DbPool,
        suffix: &str,
    ) -> Result<(Principal, Principal, SpaceId, SpaceId), Box<dyn std::error::Error>> {
        let org_id = OrgId::new();
        let owner_id = UserId::new();
        let member_id = UserId::new();
        let space_a = SpaceId::new();
        let space_b = SpaceId::new();

        sqlx::query("INSERT INTO orgs (id, slug, name) VALUES ($1, $2, $3)")
            .bind(org_id.as_uuid())
            .bind(format!("collab-org-{suffix}"))
            .bind(format!("Collab Org {suffix}"))
            .execute(db.pool())
            .await?;

        sqlx::query(
            "INSERT INTO users (id, org_id, email, display_name, password_hash, role)
             VALUES ($1, $2, $3, $4, $5, 'owner')",
        )
        .bind(owner_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("collab-owner-{suffix}@fdbase.local"))
        .bind("Alice Owner")
        .bind("argon2-placeholder")
        .execute(db.pool())
        .await?;

        sqlx::query(
            "INSERT INTO users (id, org_id, email, display_name, password_hash, role)
             VALUES ($1, $2, $3, $4, $5, 'member')",
        )
        .bind(member_id.as_uuid())
        .bind(org_id.as_uuid())
        .bind(format!("collab-member-{suffix}@fdbase.local"))
        .bind("Bob Member")
        .bind("argon2-placeholder")
        .execute(db.pool())
        .await?;

        for (space_id, slug, name) in [
            (space_a, format!("space-a-{suffix}"), "Space A"),
            (space_b, format!("space-b-{suffix}"), "Space B"),
        ] {
            sqlx::query(
                "INSERT INTO spaces (id, org_id, slug, name, created_by)
                 VALUES ($1, $2, $3, $4, $5)",
            )
            .bind(space_id.as_uuid())
            .bind(org_id.as_uuid())
            .bind(slug)
            .bind(name)
            .bind(owner_id.as_uuid())
            .execute(db.pool())
            .await?;
        }

        // Grant member access only to space_a.
        sqlx::query(
            "INSERT INTO space_members (space_id, user_id, role) VALUES ($1, $2, 'editor')",
        )
        .bind(space_a.as_uuid())
        .bind(member_id.as_uuid())
        .execute(db.pool())
        .await?;

        Ok((
            make_principal(org_id, owner_id, Role::Owner, "Alice Owner"),
            make_principal(org_id, member_id, Role::Member, "Bob Member"),
            space_a,
            space_b,
        ))
    }

    #[tokio::test]
    async fn pg17_collab_service_end_to_end_when_database_url_set()
    -> Result<(), Box<dyn std::error::Error>> {
        let Some(database_url) = fdbase_platform::db::resolve_test_database_url() else {
            return Ok(());
        };

        let db = DbPool::connect(&database_url, 4).await?;
        let migrations_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../migrations");
        let _ = db.run_migrations(&migrations_dir, "0.1.0").await?;

        let suffix = Uuid::new_v4().simple().to_string();
        let service = CollabService::new(db.clone());

        let (owner, member, space_a, space_b) = seed_org_with_spaces(&db, &suffix).await?;
        let (other_org_owner, _, _other_space, _) =
            seed_org_with_spaces(&db, &format!("other-{suffix}")).await?;

        let doc_uri = "fdb://kb/doc/42";
        let task_uri = "fdb://projects/task/7";

        // 1. Create anchored thread with opening comment & @mentions
        let (thread, open_mentions) = service
            .create_thread(
                &owner,
                CreateCollabThreadRequest {
                    space_id: space_a,
                    target_uri: doc_uri.to_string(),
                    anchor: Some(CollabAnchor {
                        quote: Some("Zero-drift contract".to_string()),
                        section_path: Some("Architecture > L3".to_string()),
                        page_no: Some(2),
                        start_offset: Some(10),
                        end_offset: Some(29),
                        bbox_json: Some(json!({"x": 0.1, "y": 0.2, "w": 0.4, "h": 0.05})),
                    }),
                    body: "Please review @bob and @张三 (cc qa@corp.io)".to_string(),
                },
            )
            .await?;

        assert_eq!(thread.status, CollabThreadStatus::Open);
        assert_eq!(thread.target_uri, doc_uri);
        assert_eq!(thread.comment_count, 1);
        assert_eq!(thread.comments.len(), 1);
        assert_eq!(open_mentions, vec!["bob", "张三"]);
        assert_eq!(thread.comments[0].mentions, vec!["bob", "张三"]);

        // 2. Append reply comment & verify ordering + mentions
        let (reply, reply_uri, reply_mentions) = service
            .add_comment(
                &member,
                thread.id,
                CreateCollabCommentRequest {
                    body: "Looks solid @alice, ready to merge!".to_string(),
                },
            )
            .await?;
        assert_eq!(reply_uri, doc_uri);
        assert_eq!(reply_mentions, vec!["alice"]);
        assert_eq!(reply.author_user_id, member.user_id);

        let fetched = service.get_thread(&owner, thread.id).await?;
        assert_eq!(fetched.comment_count, 2);
        assert_eq!(fetched.comments.len(), 2);
        assert_eq!(fetched.comments[0].id, thread.comments[0].id);
        assert_eq!(fetched.comments[1].id, reply.id);

        // 3. Resolve & reopen thread status
        let resolved = service
            .update_thread_status(
                &owner,
                thread.id,
                UpdateCollabThreadStatusRequest {
                    status: CollabThreadStatus::Resolved,
                },
            )
            .await?;
        assert_eq!(resolved.status, CollabThreadStatus::Resolved);
        assert_eq!(resolved.resolved_by, Some(owner.user_id));
        assert!(resolved.resolved_at.is_some());

        let resolved_list = service
            .list_threads(
                &member,
                space_a,
                Some(doc_uri),
                Some(CollabThreadStatus::Resolved),
            )
            .await?;
        assert_eq!(resolved_list.len(), 1);
        assert_eq!(resolved_list[0].id, thread.id);
        assert_eq!(resolved_list[0].comments.len(), 2);

        let reopened = service
            .update_thread_status(
                &member,
                thread.id,
                UpdateCollabThreadStatusRequest {
                    status: CollabThreadStatus::Open,
                },
            )
            .await?;
        assert_eq!(reopened.status, CollabThreadStatus::Open);
        assert_eq!(reopened.resolved_by, None);
        assert_eq!(reopened.resolved_at, None);

        // 4. Presence heartbeat & active listing
        let active_after_owner = service
            .heartbeat_presence(
                &owner,
                CollabPresenceHeartbeatRequest {
                    space_id: space_a,
                    target_uri: doc_uri.to_string(),
                    cursor_label: Some("Section 2".to_string()),
                },
            )
            .await?;
        assert_eq!(active_after_owner.len(), 1);
        assert_eq!(active_after_owner[0].user_id, owner.user_id);

        let active_after_member = service
            .heartbeat_presence(
                &member,
                CollabPresenceHeartbeatRequest {
                    space_id: space_a,
                    target_uri: doc_uri.to_string(),
                    cursor_label: Some("Paragraph 4".to_string()),
                },
            )
            .await?;
        assert_eq!(active_after_member.len(), 2);

        let listed_presence = service
            .list_presence(&owner, space_a, Some(doc_uri))
            .await?;
        assert_eq!(listed_presence.len(), 2);

        // 5. Cross-space and cross-org isolation
        let (space_b_thread, _) = service
            .create_thread(
                &owner,
                CreateCollabThreadRequest {
                    space_id: space_b,
                    target_uri: task_uri.to_string(),
                    anchor: None,
                    body: "Private space B note".to_string(),
                },
            )
            .await?;

        let _ = service
            .heartbeat_presence(
                &owner,
                CollabPresenceHeartbeatRequest {
                    space_id: space_b,
                    target_uri: task_uri.to_string(),
                    cursor_label: None,
                },
            )
            .await?;

        // Member has no access to space_b
        assert!(matches!(
            service.get_thread(&member, space_b_thread.id).await,
            Err(AppError::NotFound(_))
        ));
        assert!(matches!(
            service.list_threads(&member, space_b, None, None).await,
            Err(AppError::NotFound(_))
        ));
        assert!(matches!(
            service.list_presence(&member, space_b, None).await,
            Err(AppError::NotFound(_))
        ));

        // Other org cannot see space_a thread or presence
        assert!(matches!(
            service.get_thread(&other_org_owner, thread.id).await,
            Err(AppError::NotFound(_))
        ));
        assert!(matches!(
            service
                .list_threads(&other_org_owner, space_a, None, None)
                .await,
            Err(AppError::NotFound(_))
        ));
        assert!(matches!(
            service
                .list_presence(&other_org_owner, space_a, Some(doc_uri))
                .await,
            Err(AppError::NotFound(_))
        ));

        // 6. Delete thread & delete_space_collab clean teardown
        let (deleted_space, deleted_uri) = service.delete_thread(&owner, thread.id).await?;
        assert_eq!(deleted_space, space_a);
        assert_eq!(deleted_uri, doc_uri);
        assert!(matches!(
            service.get_thread(&owner, thread.id).await,
            Err(AppError::NotFound(_))
        ));

        // Clean up space_b via SpaceDeleteHook helper (1 thread + 1 presence row = 2)
        let cleaned_b = service.delete_space_collab(owner.org_id, space_b).await?;
        assert_eq!(cleaned_b, 2);
        assert!(
            service
                .list_threads(&owner, space_b, None, None)
                .await?
                .is_empty()
        );
        assert!(
            service
                .list_presence(&owner, space_b, None)
                .await?
                .is_empty()
        );

        let cleaned_a = service.delete_space_collab(owner.org_id, space_a).await?;
        assert_eq!(cleaned_a, 2);

        // Clean up seeded orgs
        for oid in [owner.org_id, other_org_owner.org_id] {
            sqlx::query("DELETE FROM orgs WHERE id = $1")
                .bind(oid.as_uuid())
                .execute(db.pool())
                .await?;
        }

        Ok(())
    }
}

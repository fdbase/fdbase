//! PostgreSQL 17 backed Collaboration service: anchored annotation threads, comments,
//! deterministic `@mention` extraction, and space-scoped presence heartbeats.

use fdbase_platform::db::DbPool;
use fdbase_proto::dto::collab::{
    CollabAnchor, CollabCommentView, CollabPresenceHeartbeatRequest, CollabPresenceMember,
    CollabThreadSummary, CreateCollabCommentRequest, CreateCollabThreadRequest,
    UpdateCollabThreadStatusRequest,
};
use fdbase_proto::{
    AppError, CollabThreadId, CollabThreadStatus, OrgId, Principal, Role, SpaceId, UserId,
};

use crate::domain::{
    extract_mentions, sanitize_cursor_label, validate_anchor, validate_comment_body,
    validate_target_uri,
};
use crate::repo::CollabRepo;

#[derive(Debug, Clone, Copy)]
pub(crate) struct AccessScope {
    pub(crate) org_id: OrgId,
    pub(crate) user_id: UserId,
    pub(crate) is_org_admin: bool,
}

#[derive(Debug, Clone)]
pub(crate) struct InsertThreadParams {
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) target_uri: String,
    pub(crate) anchor: CollabAnchor,
    pub(crate) created_by: UserId,
    pub(crate) created_by_name: String,
    pub(crate) body: String,
    pub(crate) mentions: Vec<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct AddCommentParams {
    pub(crate) scope: AccessScope,
    pub(crate) thread_id: CollabThreadId,
    pub(crate) author_name: String,
    pub(crate) body: String,
    pub(crate) mentions: Vec<String>,
}

#[derive(Debug, Clone)]
pub(crate) struct UpsertPresenceParams {
    pub(crate) org_id: OrgId,
    pub(crate) space_id: SpaceId,
    pub(crate) user_id: UserId,
    pub(crate) display_name: String,
    pub(crate) target_uri: String,
    pub(crate) cursor_label: Option<String>,
}

/// PostgreSQL 17 Collaboration service enforcing strict `org_id` and space membership isolation.
#[derive(Debug, Clone)]
pub struct CollabService {
    repo: CollabRepo,
}

impl CollabService {
    /// Creates a new `CollabService` backed by PostgreSQL 17.
    #[must_use]
    pub const fn new(db: DbPool) -> Self {
        Self {
            repo: CollabRepo::new(db),
        }
    }

    /// Returns a reference to the underlying database pool.
    #[must_use]
    pub const fn db(&self) -> &DbPool {
        self.repo.db()
    }

    fn access_scope(principal: &Principal) -> AccessScope {
        AccessScope {
            org_id: principal.org_id,
            user_id: principal.user_id,
            is_org_admin: matches!(principal.role, Role::Owner | Role::Admin),
        }
    }

    /// Lists anchored collaboration threads in `space_id` (bounded `LIMIT 200`) along with
    /// their comments ordered ascending by `created_at`.
    pub async fn list_threads(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        target_uri: Option<&str>,
        status: Option<CollabThreadStatus>,
    ) -> Result<Vec<CollabThreadSummary>, AppError> {
        let scope = Self::access_scope(principal);
        self.repo.ensure_space_access(scope, space_id).await?;

        let validated_uri = match target_uri {
            Some(uri) => Some(validate_target_uri(uri)?),
            None => None,
        };

        self.repo
            .list_threads(principal.org_id, space_id, validated_uri.as_deref(), status)
            .await
    }

    /// Fetches a single collaboration thread with its comments, enforcing org and space access.
    pub async fn get_thread(
        &self,
        principal: &Principal,
        thread_id: CollabThreadId,
    ) -> Result<CollabThreadSummary, AppError> {
        self.repo
            .get_thread(Self::access_scope(principal), thread_id)
            .await
    }

    /// Creates a new anchored collaboration thread and its opening comment atomically inside
    /// a PostgreSQL transaction, returning `(thread, mentions)`.
    pub async fn create_thread(
        &self,
        principal: &Principal,
        req: CreateCollabThreadRequest,
    ) -> Result<(CollabThreadSummary, Vec<String>), AppError> {
        let scope = Self::access_scope(principal);
        let target_uri = validate_target_uri(&req.target_uri)?;
        let anchor = validate_anchor(req.anchor)?;
        let body = validate_comment_body(&req.body)?;
        let mentions = extract_mentions(&body);

        self.repo.ensure_space_access(scope, req.space_id).await?;

        let thread = self
            .repo
            .insert_thread_with_opening_comment(InsertThreadParams {
                org_id: principal.org_id,
                space_id: req.space_id,
                target_uri,
                anchor,
                created_by: principal.user_id,
                created_by_name: principal.display_name.clone(),
                body,
                mentions: mentions.clone(),
            })
            .await?;

        Ok((thread, mentions))
    }

    /// Appends a reply comment to `thread_id`, bumping `collab_threads.updated_at`, and
    /// returns `(comment, target_uri, mentions)`.
    pub async fn add_comment(
        &self,
        principal: &Principal,
        thread_id: CollabThreadId,
        req: CreateCollabCommentRequest,
    ) -> Result<(CollabCommentView, String, Vec<String>), AppError> {
        let body = validate_comment_body(&req.body)?;
        let mentions = extract_mentions(&body);

        let (comment, target_uri) = self
            .repo
            .add_comment(AddCommentParams {
                scope: Self::access_scope(principal),
                thread_id,
                author_name: principal.display_name.clone(),
                body,
                mentions: mentions.clone(),
            })
            .await?;

        Ok((comment, target_uri, mentions))
    }

    /// Updates a thread's lifecycle status (`open` or `resolved`), recording or clearing
    /// `resolved_by` and `resolved_at`.
    pub async fn update_thread_status(
        &self,
        principal: &Principal,
        thread_id: CollabThreadId,
        req: UpdateCollabThreadStatusRequest,
    ) -> Result<CollabThreadSummary, AppError> {
        self.repo
            .update_thread_status(Self::access_scope(principal), thread_id, req.status)
            .await
    }

    /// Deletes a collaboration thread and returns its owning `(SpaceId, target_uri)`.
    pub async fn delete_thread(
        &self,
        principal: &Principal,
        thread_id: CollabThreadId,
    ) -> Result<(SpaceId, String), AppError> {
        self.repo
            .delete_thread(Self::access_scope(principal), thread_id)
            .await
    }

    /// Upserts caller presence for `req.target_uri`, opportunistically prunes stale rows
    /// older than `PRESENCE_TTL_SECS * 4`, and returns currently active members within
    /// `PRESENCE_TTL_SECS`.
    pub async fn heartbeat_presence(
        &self,
        principal: &Principal,
        req: CollabPresenceHeartbeatRequest,
    ) -> Result<Vec<CollabPresenceMember>, AppError> {
        let scope = Self::access_scope(principal);
        let target_uri = validate_target_uri(&req.target_uri)?;
        let cursor_label = sanitize_cursor_label(req.cursor_label)?;

        self.repo.ensure_space_access(scope, req.space_id).await?;

        self.repo
            .heartbeat_presence(UpsertPresenceParams {
                org_id: principal.org_id,
                space_id: req.space_id,
                user_id: principal.user_id,
                display_name: principal.display_name.clone(),
                target_uri,
                cursor_label,
            })
            .await
    }

    /// Lists active presence members in `space_id` (optionally filtered by `target_uri`)
    /// within `PRESENCE_TTL_SECS`, bounded `LIMIT 100`.
    pub async fn list_presence(
        &self,
        principal: &Principal,
        space_id: SpaceId,
        target_uri: Option<&str>,
    ) -> Result<Vec<CollabPresenceMember>, AppError> {
        let scope = Self::access_scope(principal);
        self.repo.ensure_space_access(scope, space_id).await?;

        let validated_uri = match target_uri {
            Some(uri) => Some(validate_target_uri(uri)?),
            None => None,
        };

        self.repo
            .list_presence(principal.org_id, space_id, validated_uri.as_deref())
            .await
    }

    /// Explicit cleanup helper for `SpaceDeleteHook`, removing all collaboration threads
    /// (cascading comments) and presence rows in `(org_id, space_id)`.
    pub async fn delete_space_collab(
        &self,
        org_id: OrgId,
        space_id: SpaceId,
    ) -> Result<u64, AppError> {
        self.repo.delete_space_collab(org_id, space_id).await
    }
}

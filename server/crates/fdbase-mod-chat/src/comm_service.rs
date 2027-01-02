//! Unified Communication Hub PG17 service methods on `ChatService` (ADR-0012).

use std::sync::Arc;

use chrono::{DateTime, Utc};
use fdbase_proto::dto::chat::{ConversationSummary, MessageView};
use fdbase_proto::dto::comm::*;
use fdbase_proto::dto::events::{AttentionDot, SystemEvent};
use fdbase_proto::{
    AppError, ConversationId, MessageId, MessageRole, MessageStatus, OrgId, Principal, SpaceId,
    SpaceRole,
};
use serde::de::DeserializeOwned;
use serde_json::Value;
use uuid::Uuid;

use crate::bridge::ChatEventBridge;
use crate::comm;
use crate::domain::{
    clamp_message_limit, make_preview, normalize_optional_str, validate_message_content,
};
use crate::repo_row::row_to_message_view;
use crate::service::ChatService;

pub(crate) const ID_JSON: &str = "to_jsonb(i) || jsonb_build_object('channel_bindings', COALESCE((SELECT jsonb_agg(to_jsonb(b) ORDER BY b.is_primary DESC, b.created_at ASC) FROM comm_channel_bindings b WHERE b.identity_id = i.id), '[]'::jsonb))";
const PART_PROJ: &str = "to_jsonb(p) || jsonb_build_object('display_name',i.display_name,'identity_kind',i.kind,'avatar_url',i.avatar_url,'user_id',i.user_id,'bot_id',i.bot_id,'plugin_id',i.plugin_id)";
pub(crate) const MSG_COLS: &str = "id, conversation_id, org_id, space_id, role, author_user_id, author_name, content, reply_to_id, approval_id, status, metadata_json, created_at, sender_identity_id, thread_root_id, protocol, adapter_id, visibility, external_message_id, NULL::TEXT AS reply_author_name, NULL::TEXT AS reply_role, NULL::TEXT AS reply_content";

pub(crate) fn map_comm_pg_err(ctx: &str, err: sqlx::Error) -> AppError {
    if let sqlx::Error::Database(ref db) = err
        && db.code().as_deref() == Some("23505")
    {
        return AppError::Conflict(format!("{ctx}: duplicate unique value"));
    }
    AppError::Internal(format!("{ctx}: {err}"))
}

fn dec<T: DeserializeOwned>(ctx: &str, val: Value) -> Result<T, AppError> {
    serde_json::from_value(val).map_err(|e| AppError::Internal(format!("decode {ctx}: {e}")))
}

pub(crate) fn dec_all<T: DeserializeOwned>(
    ctx: &str,
    vals: Vec<Value>,
) -> Result<Vec<T>, AppError> {
    vals.into_iter().map(|v| dec(ctx, v)).collect()
}

async fn ins_binding_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    o: Uuid,
    s: Uuid,
    iid: Uuid,
    req: &UpsertChannelBindingRequest,
) -> Result<CommChannelBindingView, AppError> {
    let (ad, handle, label, prim, meta) = comm::normalize_channel_binding(req)?;
    if prim {
        sqlx::query("UPDATE comm_channel_bindings SET is_primary=FALSE WHERE org_id=$1 AND space_id=$2 AND identity_id=$3 AND protocol=$4")
            .bind(o).bind(s).bind(iid).bind(req.protocol.as_str()).execute(&mut **tx).await.map_err(|e| map_comm_pg_err("clear primary", e))?;
    }
    let v: Value = sqlx::query_scalar("INSERT INTO comm_channel_bindings (org_id, space_id, identity_id, protocol, adapter_id, external_handle, display_label, is_primary, metadata_json) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING to_jsonb(comm_channel_bindings.*)")
        .bind(o).bind(s).bind(iid).bind(req.protocol.as_str()).bind(&ad).bind(&handle).bind(&label).bind(prim).bind(&meta)
        .fetch_one(&mut **tx).await.map_err(|e| map_comm_pg_err("insert binding", e))?;
    dec("comm_channel_binding", v)
}

fn check_found(rows: u64, what: &str) -> Result<(), AppError> {
    if rows == 0 {
        return Err(AppError::NotFound(format!("{what} not found")));
    }
    Ok(())
}

fn check_bio(raw: Option<&str>) -> Result<Option<&str>, AppError> {
    let bio = raw.map(str::trim);
    if bio.is_some_and(|b| b.chars().count() > 1_000) {
        return Err(AppError::BadRequest("bio exceeds 1000 chars".into()));
    }
    Ok(bio)
}

pub(crate) async fn commit_tx(tx: sqlx::Transaction<'_, sqlx::Postgres>) -> Result<(), AppError> {
    tx.commit().await.map_err(|e| map_comm_pg_err("commit", e))
}

impl ChatService {
    pub(crate) async fn begin_tx(&self) -> Result<sqlx::Transaction<'_, sqlx::Postgres>, AppError> {
        let p = self.db().pool();
        p.begin().await.map_err(|e| map_comm_pg_err("tx", e))
    }

    pub(crate) async fn fetch_id(
        &self,
        o: OrgId,
        s: SpaceId,
        id: Uuid,
    ) -> Result<CommIdentityView, AppError> {
        let q = format!(
            "SELECT {ID_JSON} FROM comm_identities i WHERE i.id=$1 AND i.org_id=$2 AND i.space_id=$3"
        );
        let v: Value = sqlx::query_scalar(&q)
            .bind(id)
            .bind(o.as_uuid())
            .bind(s.as_uuid())
            .fetch_optional(self.db().pool())
            .await
            .map_err(|e| map_comm_pg_err("get identity", e))?
            .ok_or_else(|| AppError::NotFound(format!("comm identity '{id}' not found")))?;
        dec("comm_identity", v)
    }

    pub(crate) async fn caller_id(
        &self,
        p: &Principal,
        s: SpaceId,
    ) -> Result<CommIdentityView, AppError> {
        let q = "WITH ins AS (INSERT INTO comm_identities (org_id, space_id, kind, display_name, user_id) VALUES ($1,$2,'internal',$3,$4) ON CONFLICT (space_id, user_id) WHERE user_id IS NOT NULL DO NOTHING RETURNING id) SELECT id FROM ins UNION ALL SELECT id FROM comm_identities WHERE org_id=$1 AND space_id=$2 AND user_id=$4 LIMIT 1";
        let id: Uuid = sqlx::query_scalar(q)
            .bind(p.org_id.as_uuid())
            .bind(s.as_uuid())
            .bind(&p.display_name)
            .bind(p.user_id.as_uuid())
            .fetch_one(self.db().pool())
            .await
            .map_err(|e| map_comm_pg_err("ensure caller", e))?;
        self.fetch_id(p.org_id, s, id).await
    }

    pub(crate) async fn opt_kind(
        &self,
        o: OrgId,
        s: SpaceId,
        id: Option<Uuid>,
        strict: bool,
    ) -> Result<Option<CommIdentityKind>, AppError> {
        match (id, strict) {
            (Some(u), true) => Ok(Some(self.fetch_id(o, s, u).await?.kind)),
            (Some(u), false) => Ok(self.fetch_id(o, s, u).await.ok().map(|i| i.kind)),
            (None, _) => Ok(None),
        }
    }

    pub(crate) async fn load_thread_root(
        &self,
        o: OrgId,
        id: ConversationId,
        root_id: MessageId,
    ) -> Result<MessageView, AppError> {
        let root = self
            .repo
            .get_message_in_conversation(o, id, root_id)
            .await?;
        if root.thread_root_id.is_some() {
            return Err(AppError::BadRequest(
                "message is already a thread reply".into(),
            ));
        }
        Ok(root)
    }

    pub async fn list_comm_identities(
        &self,
        p: &Principal,
        s: SpaceId,
        kind: Option<CommIdentityKind>,
        q: Option<&str>,
    ) -> Result<Vec<CommIdentityView>, AppError> {
        self.repo.ensure_space_in_org(p.org_id, s).await?;
        let like =
            normalize_optional_str(q).map(|k| format!("%{}%", crate::p02::escape_like_pattern(k)));
        let sql = format!(
            "SELECT {ID_JSON} FROM comm_identities i WHERE i.org_id=$1 AND i.space_id=$2 AND ($3::TEXT IS NULL OR i.kind=$3) AND ($4::TEXT IS NULL OR i.display_name ILIKE $4 ESCAPE '\\' OR i.bio ILIKE $4 ESCAPE '\\' OR EXISTS (SELECT 1 FROM comm_channel_bindings b WHERE b.identity_id=i.id AND (b.external_handle ILIKE $4 ESCAPE '\\' OR b.display_label ILIKE $4 ESCAPE '\\'))) ORDER BY CASE i.kind WHEN 'agent' THEN 0 WHEN 'internal' THEN 1 ELSE 2 END, i.display_name ASC LIMIT 500"
        );
        let vals: Vec<Value> = sqlx::query_scalar(&sql)
            .bind(p.org_id.as_uuid())
            .bind(s.as_uuid())
            .bind(kind.map(CommIdentityKind::as_str))
            .bind(like.as_deref())
            .fetch_all(self.db().pool())
            .await
            .map_err(|e| map_comm_pg_err("list identities", e))?;
        dec_all("comm_identity", vals)
    }

    pub async fn create_comm_identity(
        &self,
        p: &Principal,
        s: SpaceId,
        req: CreateCommIdentityRequest,
    ) -> Result<CommIdentityView, AppError> {
        self.repo.ensure_space_in_org(p.org_id, s).await?;
        let bio = check_bio(req.bio.as_deref())?.unwrap_or_default();
        let name = comm::normalize_display_name(&req.display_name)?;
        let prof = comm::validate_json_object(req.ai_profile_json, "ai_profile_json")?;
        let (o, su) = (p.org_id.as_uuid(), s.as_uuid());
        let mut tx = self.begin_tx().await?;
        let q = "INSERT INTO comm_identities (org_id, space_id, kind, display_name, avatar_url, bio, user_id, bot_id, plugin_id, ai_profile_json) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id";
        let id: Uuid = sqlx::query_scalar(q)
            .bind(o)
            .bind(su)
            .bind(req.kind.as_str())
            .bind(&name)
            .bind(normalize_optional_str(req.avatar_url.as_deref()))
            .bind(bio)
            .bind(req.user_id.map(|u| u.as_uuid()))
            .bind(req.bot_id)
            .bind(normalize_optional_str(req.plugin_id.as_deref()))
            .bind(&prof)
            .fetch_one(&mut *tx)
            .await
            .map_err(|e| map_comm_pg_err("create identity", e))?;
        for b in &req.channel_bindings {
            let _ = ins_binding_tx(&mut tx, o, su, id, b).await?;
        }
        commit_tx(tx).await?;
        self.fetch_id(p.org_id, s, id).await
    }

    pub async fn update_comm_identity(
        &self,
        p: &Principal,
        s: SpaceId,
        id: Uuid,
        req: UpdateCommIdentityRequest,
    ) -> Result<CommIdentityView, AppError> {
        self.repo.ensure_space_in_org(p.org_id, s).await?;
        let name = req
            .display_name
            .map(|r| comm::normalize_display_name(&r))
            .transpose()?;
        let bio = check_bio(req.bio.as_deref())?;
        let prof = req
            .ai_profile_json
            .map(|v| comm::validate_json_object(Some(v), "ai_profile_json"))
            .transpose()?;
        let q = "UPDATE comm_identities SET display_name=COALESCE($1,display_name), avatar_url=COALESCE($2,avatar_url), bio=COALESCE($3,bio), bot_id=COALESCE($4,bot_id), plugin_id=COALESCE($5,plugin_id), ai_profile_json=COALESCE($6,ai_profile_json), updated_at=now() WHERE id=$7 AND org_id=$8 AND space_id=$9";
        let res = sqlx::query(q)
            .bind(name.as_deref())
            .bind(req.avatar_url.as_deref().map(str::trim))
            .bind(bio)
            .bind(req.bot_id)
            .bind(req.plugin_id.as_deref().map(str::trim))
            .bind(prof.as_ref())
            .bind(id)
            .bind(p.org_id.as_uuid())
            .bind(s.as_uuid())
            .execute(self.db().pool())
            .await
            .map_err(|e| map_comm_pg_err("update identity", e))?;
        check_found(res.rows_affected(), &format!("comm identity '{id}'"))?;
        self.fetch_id(p.org_id, s, id).await
    }

    pub async fn merge_comm_identities(
        &self,
        p: &Principal,
        s: SpaceId,
        tgt: Uuid,
        src: Uuid,
    ) -> Result<CommIdentityView, AppError> {
        if tgt == src {
            return Err(AppError::BadRequest(
                "cannot merge an identity into itself".into(),
            ));
        }
        self.repo.ensure_space_in_org(p.org_id, s).await?;
        let (o, su) = (p.org_id.as_uuid(), s.as_uuid());
        let mut tx = self.begin_tx().await?;
        let cnt: i64 = sqlx::query_scalar("SELECT COUNT(*)::BIGINT FROM comm_identities WHERE org_id=$1 AND space_id=$2 AND id=ANY($3)").bind(o).bind(su).bind(&[tgt, src][..]).fetch_one(&mut *tx).await.map_err(|e| map_comm_pg_err("check merge", e))?;
        if cnt != 2 {
            return Err(AppError::NotFound(
                "merge target or source identity not found".into(),
            ));
        }
        for sql in [
            "UPDATE comm_channel_bindings SET identity_id=$1 WHERE identity_id=$2 AND org_id=$3 AND space_id=$4",
            "INSERT INTO conversation_participants (conversation_id, identity_id, org_id, space_id, member_role, joined_at, last_read_at) SELECT conversation_id,$1,org_id,space_id,member_role,joined_at,last_read_at FROM conversation_participants WHERE identity_id=$2 AND org_id=$3 AND space_id=$4 ON CONFLICT (conversation_id, identity_id) DO NOTHING",
            "UPDATE messages SET sender_identity_id=$1 WHERE sender_identity_id=$2 AND org_id=$3 AND space_id=$4",
            "UPDATE comm_identities t SET ai_profile_json = s.ai_profile_json || t.ai_profile_json, bio = COALESCE(NULLIF(btrim(t.bio),''), s.bio), avatar_url = COALESCE(t.avatar_url, s.avatar_url), updated_at=now() FROM comm_identities s WHERE t.id=$1 AND s.id=$2 AND t.org_id=$3 AND t.space_id=$4",
            "DELETE FROM comm_identities WHERE id=$2 AND $1 IS NOT NULL AND org_id=$3 AND space_id=$4",
        ] {
            sqlx::query(sql)
                .bind(tgt)
                .bind(src)
                .bind(o)
                .bind(su)
                .execute(&mut *tx)
                .await
                .map_err(|e| map_comm_pg_err("merge", e))?;
        }
        commit_tx(tx).await?;
        self.fetch_id(p.org_id, s, tgt).await
    }

    pub async fn add_channel_binding(
        &self,
        p: &Principal,
        s: SpaceId,
        id: Uuid,
        req: UpsertChannelBindingRequest,
    ) -> Result<CommChannelBindingView, AppError> {
        self.repo.ensure_space_in_org(p.org_id, s).await?;
        let _ = self.fetch_id(p.org_id, s, id).await?;
        let mut tx = self.begin_tx().await?;
        let v = ins_binding_tx(&mut tx, p.org_id.as_uuid(), s.as_uuid(), id, &req).await?;
        commit_tx(tx).await?;
        Ok(v)
    }

    pub async fn delete_channel_binding(
        &self,
        p: &Principal,
        s: SpaceId,
        id: Uuid,
        bid: Uuid,
    ) -> Result<(), AppError> {
        self.repo.ensure_space_in_org(p.org_id, s).await?;
        let res = sqlx::query("DELETE FROM comm_channel_bindings WHERE id=$1 AND identity_id=$2 AND org_id=$3 AND space_id=$4").bind(bid).bind(id).bind(p.org_id.as_uuid()).bind(s.as_uuid()).execute(self.db().pool()).await.map_err(|e| map_comm_pg_err("delete binding", e))?;
        check_found(res.rows_affected(), &format!("channel binding '{bid}'"))
    }

    pub async fn list_participants(
        &self,
        p: &Principal,
        id: ConversationId,
    ) -> Result<Vec<ConversationParticipantView>, AppError> {
        let _ = self.get_conversation(p, id).await?;
        let q = format!(
            "SELECT {PART_PROJ} FROM conversation_participants p INNER JOIN comm_identities i ON i.id=p.identity_id AND i.org_id=p.org_id WHERE p.conversation_id=$1 AND p.org_id=$2 ORDER BY CASE p.member_role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'agent' THEN 2 ELSE 3 END, p.joined_at ASC"
        );
        let vals: Vec<Value> = sqlx::query_scalar(&q)
            .bind(id.as_uuid())
            .bind(p.org_id.as_uuid())
            .fetch_all(self.db().pool())
            .await
            .map_err(|e| map_comm_pg_err("list participants", e))?;
        dec_all("conversation_participant", vals)
    }

    pub(crate) async fn upsert_part(
        &self,
        c: &ConversationSummary,
        iid: Uuid,
        role: Option<ParticipantRole>,
        read_at: Option<DateTime<Utc>>,
    ) -> Result<ConversationParticipantView, AppError> {
        let q = format!(
            "WITH p AS (INSERT INTO conversation_participants (conversation_id, identity_id, org_id, space_id, member_role, last_read_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (conversation_id, identity_id) DO UPDATE SET member_role=CASE WHEN $7 THEN EXCLUDED.member_role ELSE conversation_participants.member_role END, last_read_at=GREATEST(COALESCE(conversation_participants.last_read_at,$6),$6) RETURNING *) SELECT {PART_PROJ} FROM p INNER JOIN comm_identities i ON i.id=p.identity_id"
        );
        let r = role.unwrap_or(ParticipantRole::Member).as_str();
        let v: Value = sqlx::query_scalar(&q)
            .bind(c.id.as_uuid())
            .bind(iid)
            .bind(c.org_id.as_uuid())
            .bind(c.space_id.as_uuid())
            .bind(r)
            .bind(read_at)
            .bind(role.is_some())
            .fetch_one(self.db().pool())
            .await
            .map_err(|e| map_comm_pg_err("upsert participant", e))?;
        dec("conversation_participant", v)
    }

    pub async fn add_participant(
        &self,
        p: &Principal,
        id: ConversationId,
        req: AddParticipantRequest,
    ) -> Result<ConversationParticipantView, AppError> {
        let conv = self.get_conversation(p, id).await?;
        let ident = self
            .fetch_id(p.org_id, conv.space_id, req.identity_id)
            .await?;
        let def = if ident.kind == CommIdentityKind::Agent {
            ParticipantRole::Agent
        } else {
            ParticipantRole::Member
        };
        let r = req.member_role.unwrap_or(def);
        self.upsert_part(&conv, ident.id, Some(r), None).await
    }

    pub async fn remove_participant(
        &self,
        p: &Principal,
        id: ConversationId,
        iid: Uuid,
    ) -> Result<(), AppError> {
        let _ = self.get_conversation(p, id).await?;
        let res = sqlx::query("DELETE FROM conversation_participants WHERE conversation_id=$1 AND identity_id=$2 AND org_id=$3").bind(id.as_uuid()).bind(iid).bind(p.org_id.as_uuid()).execute(self.db().pool()).await.map_err(|e| map_comm_pg_err("remove participant", e))?;
        check_found(res.rows_affected(), &format!("participant '{iid}'"))
    }

    pub async fn mark_conversation_read(
        &self,
        p: &Principal,
        id: ConversationId,
        req: MarkConversationReadRequest,
    ) -> Result<ConversationParticipantView, AppError> {
        let conv = self.get_conversation(p, id).await?;
        let iid = match req.identity_id {
            Some(v) => self.fetch_id(p.org_id, conv.space_id, v).await?.id,
            None => self.caller_id(p, conv.space_id).await?.id,
        };
        let ts = Some(req.read_at.unwrap_or_else(Utc::now));
        self.upsert_part(&conv, iid, None, ts).await
    }

    pub async fn list_messages_for_viewer(
        &self,
        p: &Principal,
        id: ConversationId,
        limit: i64,
        before: Option<DateTime<Utc>>,
        viewer_id: Option<Uuid>,
    ) -> Result<Vec<MessageView>, AppError> {
        let conv = self.get_conversation(p, id).await?;
        let vk = self
            .opt_kind(p.org_id, conv.space_id, viewer_id, true)
            .await?;
        self.repo
            .list_messages_filtered(
                p.org_id,
                id,
                clamp_message_limit(limit),
                before,
                comm::viewer_can_see_internal(vk),
            )
            .await
    }

    pub async fn get_thread(
        &self,
        p: &Principal,
        id: ConversationId,
        root_id: MessageId,
        role: SpaceRole,
        viewer_id: Option<Uuid>,
        limit: i64,
    ) -> Result<ThreadViewResponse, AppError> {
        let conv = self.get_conversation(p, id).await?;
        let vk = self
            .opt_kind(p.org_id, conv.space_id, viewer_id, true)
            .await?;
        let inc = comm::viewer_can_see_internal(vk);
        let root = self.load_thread_root(p.org_id, id, root_id).await?;
        if !inc && root.visibility == MessageVisibility::InternalOnly {
            return Err(AppError::NotFound("thread root not found".into()));
        }
        let q = format!(
            "SELECT {MSG_COLS} FROM messages WHERE conversation_id=$1 AND org_id=$2 AND thread_root_id=$3 AND rewound_at IS NULL AND ($4::BOOLEAN OR visibility='public') ORDER BY created_at ASC, id ASC LIMIT $5"
        );
        let rows = sqlx::query(&q)
            .bind(id.as_uuid())
            .bind(p.org_id.as_uuid())
            .bind(root_id.as_uuid())
            .bind(inc)
            .bind(clamp_message_limit(limit))
            .fetch_all(self.db().pool())
            .await
            .map_err(|e| map_comm_pg_err("list thread replies", e))?;
        let replies: Vec<MessageView> = rows
            .iter()
            .map(row_to_message_view)
            .collect::<Result<_, _>>()?;
        let rk = self
            .opt_kind(p.org_id, conv.space_id, root.sender_identity_id, false)
            .await?;
        let eval = comm::evaluate_comm_trust_ceiling(root.protocol, rk.or(vk), role, None);
        Ok(ThreadViewResponse {
            conversation_id: id,
            reply_count: replies.len(),
            root_message: root,
            replies,
            effective_ceiling: eval.effective_ceiling,
        })
    }

    pub async fn post_comm_message(
        &self,
        p: &Principal,
        id: ConversationId,
        root_id: Option<MessageId>,
        role: SpaceRole,
        req: PostCommMessageRequest,
        events: Option<Arc<dyn ChatEventBridge>>,
    ) -> Result<CommMessageResponse, AppError> {
        validate_message_content(&req.content)?;
        let conv = self.get_conversation(p, id).await?;
        let root = if let Some(rid) = root_id {
            Some(self.load_thread_root(p.org_id, id, rid).await?)
        } else {
            if let Some(rt) = req.reply_to_id {
                self.repo
                    .ensure_message_in_conversation(p.org_id, id, rt)
                    .await?;
            }
            None
        };
        let sender = match req.sender_identity_id {
            Some(sid) => self.fetch_id(p.org_id, conv.space_id, sid).await?,
            None => self.caller_id(p, conv.space_id).await?,
        };
        let proto = req.protocol.unwrap_or(CommProtocol::Native);
        let root_vis = root.as_ref().map(|r| r.visibility);
        let vis = req
            .visibility
            .or(root_vis)
            .unwrap_or(MessageVisibility::Public);
        comm::validate_post_visibility(vis, proto, Some(sender.kind), root_vis)?;
        let up = if let Some(r) = &root {
            let rk = self
                .opt_kind(p.org_id, conv.space_id, r.sender_identity_id, false)
                .await?;
            Some(comm::evaluate_comm_trust_ceiling(r.protocol, rk, role, None).effective_ceiling)
        } else {
            None
        };
        let eval = comm::evaluate_comm_trust_ceiling(proto, Some(sender.kind), role, up);
        let mut meta = comm::validate_json_object(req.metadata_json, "metadata_json")?;
        comm::attach_trust_ceiling_metadata(&mut meta, eval);
        let ad = normalize_optional_str(req.adapter_id.as_deref())
            .unwrap_or(proto.as_str())
            .to_ascii_lowercase();
        let mrole = if sender.kind == CommIdentityKind::Agent {
            MessageRole::Assistant
        } else {
            MessageRole::User
        };
        let uid = sender
            .user_id
            .or((sender.kind == CommIdentityKind::Internal).then_some(p.user_id));
        let ins = format!(
            "INSERT INTO messages (conversation_id, org_id, space_id, role, author_user_id, author_name, content, reply_to_id, approval_id, status, metadata_json, sender_identity_id, thread_root_id, protocol, adapter_id, visibility, external_message_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NULL,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING {MSG_COLS}"
        );
        let row = sqlx::query(&ins)
            .bind(id.as_uuid())
            .bind(p.org_id.as_uuid())
            .bind(conv.space_id.as_uuid())
            .bind(mrole.as_str())
            .bind(uid.map(|u| u.as_uuid()))
            .bind(&sender.display_name)
            .bind(&req.content)
            .bind(root_id.or(req.reply_to_id).map(|m| m.as_uuid()))
            .bind(MessageStatus::Completed.as_str())
            .bind(&meta)
            .bind(sender.id)
            .bind(root_id.map(|m| m.as_uuid()))
            .bind(proto.as_str())
            .bind(&ad)
            .bind(vis.as_str())
            .bind(normalize_optional_str(req.external_message_id.as_deref()))
            .fetch_one(self.db().pool())
            .await
            .map_err(|e| map_comm_pg_err("insert comm message", e))?;
        let msg = row_to_message_view(&row)?;
        if root_id.is_none() && vis == MessageVisibility::Public {
            self.repo
                .touch_conversation_preview(
                    id,
                    p.org_id,
                    &make_preview(&msg.content),
                    msg.created_at,
                )
                .await?;
        }
        if let Some(b) = events {
            let conversation = self.get_conversation(p, id).await?;
            b.emit(SystemEvent::ConversationUpdated {
                conversation,
                attention_dot: AttentionDot::Unread,
            });
        }
        Ok(CommMessageResponse {
            message: msg,
            effective_ceiling: eval.effective_ceiling,
            allow_always_stripped: eval.allow_always_stripped,
        })
    }
}

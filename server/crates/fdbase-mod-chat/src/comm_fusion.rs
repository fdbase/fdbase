//! ADR-0012 Wave 2 P2/P3 service methods on `ChatService`:
//! RFC 5322 email & `ChannelAdapter` ingest, agent sync, forward, contact profiles, internal AI drafts.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use chrono::Utc;
use fdbase_comm_sync::{
    ChannelProtocol as SyncP, InboundMessage, MailCleanConfig, MessageVisibility as SyncVis,
    ParticipantRef as SyncPart, SourceCeiling, clean_email,
};
use fdbase_proto::dto::approvals::{TrustCeiling, TrustCeilingEvaluation};
use fdbase_proto::dto::chat::{ConversationSummary, MessageView};
use fdbase_proto::dto::comm::*;
use fdbase_proto::dto::events::{AttentionDot, SystemEvent};
use fdbase_proto::{
    AppError, ConversationId, MessageId, MessageRole, MessageStatus, OrgId, Principal, SpaceId,
    SpaceRole, UserId,
};
use serde_json::{Value, json};
use uuid::Uuid;

use crate::bridge::ChatEventBridge;
use crate::comm::{self, AgentProjectionSpec, ContactAiProfileContext};
use crate::domain::{make_preview, normalize_optional_str, validate_message_content};
use crate::repo_row::row_to_message_view;
use crate::service::ChatService;
use crate::service::comm_service::{ID_JSON, MSG_COLS, commit_tx, dec_all, map_comm_pg_err};

macro_rules! pg_opt { ($ex:expr, $c:expr, $sql:expr; $($b:expr),* $(,)?) => { sqlx::query_scalar($sql)$(.bind($b))*.fetch_optional($ex).await.map_err(|e| map_comm_pg_err($c, e)) }; }
macro_rules! pg_one { ($ex:expr, $c:expr, $sql:expr; $($b:expr),* $(,)?) => { sqlx::query_scalar($sql)$(.bind($b))*.fetch_one($ex).await.map_err(|e| map_comm_pg_err($c, e)) }; }
macro_rules! pg_all { ($ex:expr, $c:expr, $sql:expr; $($b:expr),* $(,)?) => { sqlx::query_scalar($sql)$(.bind($b))*.fetch_all($ex).await.map_err(|e| map_comm_pg_err($c, e)) }; }
macro_rules! pg_exec { ($ex:expr, $c:expr, $sql:expr; $($b:expr),* $(,)?) => { sqlx::query($sql)$(.bind($b))*.execute($ex).await.map_err(|e| map_comm_pg_err($c, e)) }; }
macro_rules! pg_row { ($ex:expr, $c:expr, $sql:expr; $($b:expr),* $(,)?) => { sqlx::query($sql)$(.bind($b))*.fetch_one($ex).await.map_err(|e| map_comm_pg_err($c, e)) }; }
macro_rules! pg_row_opt { ($ex:expr, $c:expr, $sql:expr; $($b:expr),* $(,)?) => { sqlx::query($sql)$(.bind($b))*.fetch_optional($ex).await.map_err(|e| map_comm_pg_err($c, e)) }; }

const Q_LOOKUP_BIND: &str = "SELECT identity_id FROM comm_channel_bindings WHERE org_id=$1 AND space_id=$2 AND external_handle=$3 AND (adapter_id=$4 OR ($5 AND protocol='email')) ORDER BY (adapter_id=$4) DESC LIMIT 1";
const Q_INS_EXT: &str = "INSERT INTO comm_identities (org_id, space_id, kind, display_name, bio, ai_profile_json) VALUES ($1,$2,'external',$3,'','{}'::jsonb) RETURNING id";
const Q_INS_BIND: &str = "INSERT INTO comm_channel_bindings (org_id, space_id, identity_id, protocol, adapter_id, external_handle, display_label, is_primary, metadata_json) VALUES ($1,$2,$3,$4,$5,$6,$7,TRUE,'{}'::jsonb) ON CONFLICT (space_id, adapter_id, external_handle) DO NOTHING";
const Q_ROUTE: &str = "SELECT COALESCE((SELECT conversation_id FROM messages WHERE org_id=$1 AND space_id=$2 AND adapter_id=$3 AND $4::TEXT IS NOT NULL AND (external_message_id=$4 OR metadata_json->>'thread_root_external_id'=$4) AND rewound_at IS NULL ORDER BY created_at ASC LIMIT 1), (SELECT id FROM conversations WHERE org_id=$1 AND space_id=$2 AND $4::TEXT IS NOT NULL AND metadata_json->>'comm_thread_root_external_id'=$4 ORDER BY created_at ASC LIMIT 1), (SELECT id FROM conversations WHERE org_id=$1 AND space_id=$2 AND metadata_json->>'comm_conversation_key'=$5 ORDER BY created_at ASC LIMIT 1))";
const Q_INS_CONV: &str = "INSERT INTO conversations (org_id, space_id, title, agent_name, agent_color, created_by, space_kind, muted_folded, metadata_json) VALUES ($1,$2,$3,'FDBase Copilot','#6366f1',$4,$5,$6,$7) RETURNING id";
const Q_ATTACH_PART: &str = "INSERT INTO conversation_participants (conversation_id, identity_id, org_id, space_id, member_role) VALUES ($1,$2,$3,$4,'member') ON CONFLICT (conversation_id, identity_id) DO NOTHING";
const Q_UPGRADE_GRP: &str = "UPDATE conversations SET space_kind='group', updated_at=now() WHERE id=$1 AND org_id=$2 AND space_kind='direct'";
const Q_UPD_AGENT: &str = "UPDATE comm_identities SET display_name=$1, bio=$2, avatar_url=COALESCE($3,avatar_url), ai_profile_json=$4, updated_at=now() WHERE id=$5 AND org_id=$6 AND space_id=$7";
const Q_INS_AGENT: &str = "INSERT INTO comm_identities (org_id, space_id, kind, display_name, avatar_url, bio, bot_id, plugin_id, ai_profile_json) VALUES ($1,$2,'agent',$3,$4,$5,$6,$7,$8) RETURNING id";
const Q_DEACT_AGENT: &str = "UPDATE comm_identities SET ai_profile_json = ai_profile_json || '{\"active\":false,\"archived\":true}'::jsonb, updated_at=now() WHERE id=$1 AND org_id=$2 AND space_id=$3";
const Q_FIND_DIRECT: &str = "SELECT c.id FROM conversations c WHERE c.org_id=$1 AND c.space_id=$2 AND c.space_kind='direct' AND EXISTS (SELECT 1 FROM conversation_participants p1 WHERE p1.conversation_id=c.id AND p1.identity_id=$3) AND EXISTS (SELECT 1 FROM conversation_participants p2 WHERE p2.conversation_id=c.id AND p2.identity_id=$4) AND (SELECT COUNT(*) FROM conversation_participants p3 WHERE p3.conversation_id=c.id)<=2 ORDER BY COALESCE(c.last_message_at,c.created_at) DESC LIMIT 1";
const Q_INS_DIRECT: &str = "INSERT INTO conversations (org_id, space_id, title, agent_name, agent_color, created_by, space_kind, metadata_json) VALUES ($1,$2,$3,$4,'#6366f1',$5,'direct',$6) RETURNING id";
const Q_PROFILES: &str = "SELECT DISTINCT i.id, i.display_name, i.kind, i.bio, i.ai_profile_json FROM comm_identities i WHERE i.org_id=$1 AND (EXISTS (SELECT 1 FROM conversation_participants p WHERE p.conversation_id=$2 AND p.org_id=$1 AND p.identity_id=i.id) OR EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id=$2 AND m.org_id=$1 AND m.sender_identity_id=i.id AND m.rewound_at IS NULL)) AND (i.ai_profile_json <> '{}'::jsonb OR btrim(i.bio) <> '') ORDER BY i.kind ASC, i.display_name ASC, i.id ASC LIMIT 16";

fn norm_ad(raw: Option<&str>, def: &str) -> Result<String, AppError> {
    let v = raw.map(str::trim).filter(|s| !s.is_empty()).unwrap_or(def);
    if v.len() > 64 || v.bytes().any(|b| matches!(b, 0 | b'\r' | b'\n')) {
        return Err(AppError::BadRequest("invalid adapter_id".into()));
    }
    Ok(v.to_ascii_lowercase())
}

async fn resolve_contact_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    o: Uuid,
    s: Uuid,
    proto: CommProtocol,
    ad: &str,
    part: &SyncPart,
) -> Result<Uuid, AppError> {
    let t = part.handle.trim();
    if t.is_empty() || t.chars().count() > 255 {
        return Err(AppError::BadRequest("invalid external_handle".into()));
    }
    let is_mail = proto == CommProtocol::Email;
    let h = if is_mail {
        t.to_ascii_lowercase()
    } else {
        t.to_string()
    };
    if let Some(id) = pg_opt!(&mut **tx, "lookup", Q_LOOKUP_BIND; o, s, &h, ad, is_mail)? {
        return Ok(id);
    }
    let dn = part
        .display_name
        .as_deref()
        .map(str::trim)
        .filter(|n| !n.is_empty());
    let name: String = dn.unwrap_or(&h).chars().take(120).collect();
    let iid: Uuid = pg_one!(&mut **tx, "create contact", Q_INS_EXT; o, s, &name)?;
    let lbl = if is_mail { "Email" } else { ad };
    pg_exec!(&mut **tx, "ins binding", Q_INS_BIND; o, s, iid, proto.as_str(), ad, &h, lbl)?;
    Ok(pg_opt!(&mut **tx, "reread", Q_LOOKUP_BIND; o, s, &h, ad, false)?.unwrap_or(iid))
}

// reason: compact internal tuple parameters for shared PG17 comm message insertion
#[allow(clippy::type_complexity)]
async fn insert_comm_msg<'e, E: sqlx::PgExecutor<'e>>(
    exec: E,
    h: (
        ConversationId,
        OrgId,
        SpaceId,
        MessageRole,
        Option<UserId>,
        &str,
        &str,
    ),
    c: (
        Option<MessageId>,
        &Value,
        Option<Uuid>,
        Option<MessageId>,
        CommProtocol,
        &str,
        MessageVisibility,
        Option<&str>,
    ),
) -> Result<MessageView, AppError> {
    let sql = format!(
        "INSERT INTO messages (conversation_id, org_id, space_id, role, author_user_id, author_name, content, reply_to_id, approval_id, status, metadata_json, sender_identity_id, thread_root_id, protocol, adapter_id, visibility, external_message_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NULL,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING {MSG_COLS}"
    );
    let row = pg_row!(exec, "insert comm message", &sql; h.0.as_uuid(), h.1.as_uuid(), h.2.as_uuid(), h.3.as_str(), h.4.map(|u| u.as_uuid()), h.5, h.6, c.0.map(|m| m.as_uuid()), MessageStatus::Completed.as_str(), c.1, c.2, c.3.map(|m| m.as_uuid()), c.4.as_str(), c.5, c.6.as_str(), c.7)?;
    row_to_message_view(&row)
}

impl ChatService {
    async fn find_ext_msg(
        &self,
        o: OrgId,
        s: SpaceId,
        ad: &str,
        ext: &str,
    ) -> Result<Option<MessageView>, AppError> {
        let sql = format!(
            "SELECT {MSG_COLS} FROM messages WHERE org_id=$1 AND space_id=$2 AND adapter_id=$3 AND external_message_id=$4 AND rewound_at IS NULL LIMIT 1"
        );
        let row = pg_row_opt!(self.db().pool(), "dedup", &sql; o.as_uuid(), s.as_uuid(), ad, ext)?;
        row.as_ref().map(row_to_message_view).transpose()
    }

    async fn build_ingest_resp(
        &self,
        p: &Principal,
        s: SpaceId,
        msg: MessageView,
        ev: TrustCeilingEvaluation,
        deduplicated: bool,
    ) -> Result<CommIngestResponse, AppError> {
        let conv = self.get_conversation(p, msg.conversation_id).await?;
        let pids: Vec<Uuid> = self
            .list_participants(p, conv.id)
            .await?
            .into_iter()
            .map(|x| x.identity_id)
            .collect();
        let sender_identity = match msg.sender_identity_id {
            Some(sid) => self.fetch_id(p.org_id, s, sid).await?,
            None => self.caller_id(p, s).await?,
        };
        let sql = format!(
            "SELECT {ID_JSON} FROM comm_identities i WHERE i.org_id=$1 AND i.space_id=$2 AND i.id=ANY($3) ORDER BY i.display_name ASC"
        );
        let vals: Vec<Value> = if pids.is_empty() {
            Vec::new()
        } else {
            pg_all!(self.db().pool(), "load ids", &sql; p.org_id.as_uuid(), s.as_uuid(), &pids)?
        };
        Ok(CommIngestResponse {
            conversation: conv,
            message: msg,
            sender_identity,
            participant_identities: dec_all("comm_identity", vals)?,
            deduplicated,
            effective_ceiling: ev.effective_ceiling,
            allow_always_stripped: ev.allow_always_stripped,
        })
    }

    pub async fn ingest_email(
        &self,
        p: &Principal,
        s: SpaceId,
        role: SpaceRole,
        req: IngestEmailRequest,
        ev: Option<Arc<dyn ChatEventBridge>>,
    ) -> Result<CommIngestResponse, AppError> {
        if req.raw_email.trim().is_empty() {
            return Err(AppError::BadRequest("raw_email must not be empty".into()));
        }
        let ad = norm_ad(req.adapter_id.as_deref(), "email")?;
        let ceil = SourceCeiling::clamp(req.source_ceiling.unwrap_or(TrustCeiling::Ask));
        let msg = clean_email(req.raw_email.as_bytes(), &MailCleanConfig::default())?
            .into_inbound_message(ad, ceil)?;
        self.ingest_inbound_message(p, s, role, msg, req.conversation_id, None, ev)
            .await
    }

    pub async fn ingest_channel_message(
        &self,
        p: &Principal,
        s: SpaceId,
        role: SpaceRole,
        req: IngestChannelMessageRequest,
        ev: Option<Arc<dyn ChatEventBridge>>,
    ) -> Result<CommIngestResponse, AppError> {
        let proto = req.protocol.unwrap_or(CommProtocol::PluginChannel);
        if proto == CommProtocol::Native {
            return Err(AppError::BadRequest(
                "external ingest requires email or plugin_channel".into(),
            ));
        }
        let val = json!({
            "adapter_id": norm_ad(Some(&req.adapter_id), "plugin_channel")?, "protocol": proto,
            "external_message_id": req.external_message_id, "conversation_key": req.conversation_key,
            "thread_root_external_id": req.thread_root_external_id,
            "sender": {"handle": req.sender.handle, "display_name": req.sender.display_name, "role": "sender"},
            "participants": req.participants.into_iter().map(|x| json!({"handle": x.handle, "display_name": x.display_name, "role": x.role.unwrap_or_else(|| "member".into())})).collect::<Vec<_>>(),
            "subject": req.subject, "text_body": req.text_body, "html_summary": req.html_summary,
            "is_folded_bulk": req.is_folded_bulk, "attachments": req.attachments,
            "sent_at": req.sent_at.unwrap_or_else(Utc::now), "visibility": "public",
            "source_ceiling": SourceCeiling::clamp(req.source_ceiling.unwrap_or(TrustCeiling::Ask)),
            "metadata": comm::validate_json_object(req.metadata_json, "metadata_json")?,
        });
        let msg: InboundMessage = serde_json::from_value(val)
            .map_err(|e| AppError::BadRequest(format!("invalid inbound payload: {e}")))?;
        self.ingest_inbound_message(p, s, role, msg, None, req.space_kind, ev)
            .await
    }

    // reason: shared inbound ingestion pipeline bridging email and generic ChannelAdapter endpoints
    #[allow(clippy::too_many_arguments)]
    pub async fn ingest_inbound_message(
        &self,
        p: &Principal,
        s: SpaceId,
        role: SpaceRole,
        mut msg: InboundMessage,
        exp_cid: Option<ConversationId>,
        exp_kind: Option<CommSpaceKind>,
        events: Option<Arc<dyn ChatEventBridge>>,
    ) -> Result<CommIngestResponse, AppError> {
        self.repo.ensure_space_in_org(p.org_id, s).await?;
        msg.visibility = SyncVis::Public;
        msg.source_ceiling = SourceCeiling::clamp(msg.source_ceiling.as_trust_ceiling());
        msg.validate()?;
        let proto = match msg.protocol {
            SyncP::Native => CommProtocol::Native,
            SyncP::Email => CommProtocol::Email,
            SyncP::PluginChannel => CommProtocol::PluginChannel,
        };
        let (ad, ext) = (
            norm_ad(Some(&msg.adapter_id), proto.as_str())?,
            msg.external_message_id.trim().to_string(),
        );
        let eval = TrustCeilingEvaluation::evaluate(
            msg.source_ceiling.as_trust_ceiling(),
            TrustCeiling::from_space_role(role),
            None,
        );
        if let Some(ex) = self.find_ext_msg(p.org_id, s, &ad, &ext).await? {
            return self.build_ingest_resp(p, s, ex, eval, true).await;
        }
        if let Some(cid) = exp_cid
            && self.get_conversation(p, cid).await?.space_id != s
        {
            return Err(AppError::NotFound(format!(
                "conversation '{cid}' not found"
            )));
        }

        let (o, su) = (p.org_id.as_uuid(), s.as_uuid());
        let mut tx = self.begin_tx().await?;
        let sid = resolve_contact_tx(&mut tx, o, su, proto, &ad, &msg.sender).await?;
        let (mut pids, mut seen) = (vec![sid], HashSet::from([sid]));
        for part in msg
            .participants
            .iter()
            .filter(|x| !x.handle.trim().is_empty())
        {
            let pid = resolve_contact_tx(&mut tx, o, su, proto, &ad, part).await?;
            if seen.insert(pid) {
                pids.push(pid);
            }
        }
        let mk = msg
            .metadata
            .get("space_kind")
            .and_then(Value::as_str)
            .and_then(|v| v.parse().ok());
        let tkind = exp_kind.or(mk).unwrap_or(if pids.len() > 2 {
            CommSpaceKind::Group
        } else {
            CommSpaceKind::Direct
        });
        let routed: Option<Uuid> = match exp_cid {
            Some(c) => Some(c.as_uuid()),
            None => {
                pg_one!(&mut *tx, "route", Q_ROUTE; o, su, &ad, msg.thread_root_external_id.as_deref(), &msg.conversation_key)?
            }
        };
        let conv_uuid = match routed {
            Some(id) => {
                if tkind == CommSpaceKind::Group {
                    pg_exec!(&mut *tx, "upgrade group", Q_UPGRADE_GRP; id, o)?;
                }
                id
            }
            None => {
                let rt = msg
                    .subject
                    .as_deref()
                    .map(str::trim)
                    .filter(|t| !t.is_empty());
                let title: String = rt
                    .or(msg.sender.display_name.as_deref())
                    .unwrap_or(&msg.sender.handle)
                    .chars()
                    .take(120)
                    .collect();
                let cmeta = json!({"comm_conversation_key": msg.conversation_key, "comm_protocol": proto.as_str(), "comm_adapter_id": ad, "comm_thread_root_external_id": msg.thread_root_external_id});
                pg_one!(&mut *tx, "create conv", Q_INS_CONV; o, su, &title, p.user_id.as_uuid(), tkind.as_str(), msg.is_folded_bulk, &cmeta)?
            }
        };
        for &pid in &pids {
            pg_exec!(&mut *tx, "attach part", Q_ATTACH_PART; conv_uuid, pid, o, su)?;
        }
        let (sname, skind, suid): (String, String, Option<Uuid>) = sqlx::query_as(
            "SELECT display_name, kind, user_id FROM comm_identities WHERE id=$1 AND org_id=$2",
        )
        .bind(sid)
        .bind(o)
        .fetch_one(&mut *tx)
        .await
        .map_err(|e| map_comm_pg_err("sender", e))?;
        let content = if !msg.text_body.trim().is_empty() {
            msg.text_body.clone()
        } else if let Some(att) = msg.attachments.first() {
            format!("[Attachment: {}]", att.filename)
        } else {
            msg.subject
                .clone()
                .unwrap_or_else(|| "(empty message)".into())
        };
        let mut meta = if msg.metadata.is_object() {
            msg.metadata
        } else {
            json!({})
        };
        if let Some(obj) = meta.as_object_mut() {
            obj.insert("is_folded_bulk".into(), json!(msg.is_folded_bulk));
            obj.insert("conversation_key".into(), json!(msg.conversation_key));
            obj.insert("sent_at".into(), json!(msg.sent_at));
            if let Some(v) = msg.subject {
                obj.insert("subject".into(), json!(v));
            }
            if let Some(v) = msg.html_summary {
                obj.insert("html_summary".into(), json!(v));
            }
            if let Some(v) = msg.thread_root_external_id {
                obj.insert("thread_root_external_id".into(), json!(v));
            }
            if !msg.attachments.is_empty() {
                obj.insert("attachments".into(), json!(msg.attachments));
            }
        }
        comm::attach_trust_ceiling_metadata(&mut meta, eval);

        let cid = ConversationId::from_uuid(conv_uuid);
        let mrole = if skind == "agent" {
            MessageRole::Assistant
        } else {
            MessageRole::User
        };
        let saved = match insert_comm_msg(
            &mut *tx,
            (
                cid,
                p.org_id,
                s,
                mrole,
                suid.map(UserId::from_uuid),
                &sname,
                &content,
            ),
            (
                None,
                &meta,
                Some(sid),
                None,
                proto,
                &ad,
                MessageVisibility::Public,
                Some(&ext),
            ),
        )
        .await
        {
            Ok(v) => v,
            Err(AppError::Conflict(_)) => {
                drop(tx);
                if let Some(ex) = self.find_ext_msg(p.org_id, s, &ad, &ext).await? {
                    return self.build_ingest_resp(p, s, ex, eval, true).await;
                }
                return Err(AppError::Conflict("duplicate external_message_id".into()));
            }
            Err(err) => return Err(err),
        };
        commit_tx(tx).await?;
        self.repo
            .touch_conversation_preview(
                cid,
                p.org_id,
                &make_preview(&saved.content),
                saved.created_at,
            )
            .await?;
        let resp = self.build_ingest_resp(p, s, saved, eval, false).await?;
        if let Some(b) = events {
            b.emit(SystemEvent::ConversationUpdated {
                conversation: resp.conversation.clone(),
                attention_dot: AttentionDot::Unread,
            });
        }
        Ok(resp)
    }

    pub async fn sync_agent_identities(
        &self,
        p: &Principal,
        s: SpaceId,
        specs: Vec<AgentProjectionSpec>,
    ) -> Result<SyncAgentIdentitiesResponse, AppError> {
        self.repo.ensure_space_in_org(p.org_id, s).await?;
        let (o, su) = (p.org_id.as_uuid(), s.as_uuid());
        let mut tx = self.begin_tx().await?;
        let q = format!(
            "SELECT {ID_JSON} FROM comm_identities i WHERE i.org_id=$1 AND i.space_id=$2 AND i.kind='agent'"
        );
        let existing: Vec<CommIdentityView> = dec_all(
            "comm_identity",
            pg_all!(&mut *tx, "list agents", &q; o, su)?,
        )?;
        let (mut by_bot, mut by_plug) = (HashMap::new(), HashMap::new());
        for it in &existing {
            if let Some(bid) = it.bot_id {
                by_bot.insert(bid, it);
            } else if let Some(ref pid) = it.plugin_id {
                by_plug.insert(pid.clone(), it);
            }
        }
        let (mut seen, mut created, mut updated) = (HashSet::new(), 0usize, 0usize);
        for sp in specs {
            let name = comm::normalize_display_name(&sp.display_name)?;
            let bio: String = sp.bio.trim().chars().take(1_000).collect();
            let patch = comm::validate_json_object(Some(sp.ai_profile_patch), "ai_profile_patch")?;
            let matched = match (sp.bot_id, sp.plugin_id.as_deref()) {
                (Some(b), _) => by_bot.get(&b).copied(),
                (None, Some(k)) => by_plug.get(k).copied(),
                _ => None,
            };
            if let Some(cur) = matched {
                seen.insert(cur.id);
                let mut merged = cur.ai_profile_json.clone();
                if let (Some(d), Some(src)) = (merged.as_object_mut(), patch.as_object()) {
                    for (k, v) in src {
                        d.insert(k.clone(), v.clone());
                    }
                }
                if cur.display_name != name
                    || cur.bio != bio
                    || cur.ai_profile_json != merged
                    || (sp.avatar_url.is_some() && cur.avatar_url != sp.avatar_url)
                {
                    pg_exec!(&mut *tx, "update agent", Q_UPD_AGENT; &name, &bio, sp.avatar_url.as_deref(), &merged, cur.id, o, su)?;
                    updated += 1;
                }
            } else {
                let id: Uuid = pg_one!(&mut *tx, "create agent", Q_INS_AGENT; o, su, &name, sp.avatar_url.as_deref(), &bio, sp.bot_id, sp.plugin_id.as_deref(), &patch)?;
                seen.insert(id);
                created += 1;
            }
        }
        let mut deactivated = 0usize;
        for it in existing.iter().filter(|it| !seen.contains(&it.id)) {
            let managed = it.bot_id.is_some()
                || matches!(
                    it.ai_profile_json
                        .get("agent_source")
                        .and_then(Value::as_str),
                    Some("bot" | "plugin")
                );
            if managed && it.ai_profile_json.get("active").and_then(Value::as_bool) != Some(false) {
                pg_exec!(&mut *tx, "deactivate agent", Q_DEACT_AGENT; it.id, o, su)?;
                deactivated += 1;
            }
        }
        commit_tx(tx).await?;
        Ok(SyncAgentIdentitiesResponse {
            identities: self
                .list_comm_identities(p, s, Some(CommIdentityKind::Agent), None)
                .await?,
            created_count: created,
            updated_count: updated,
            deactivated_count: deactivated,
        })
    }

    async fn find_or_create_direct_conv(
        &self,
        p: &Principal,
        s: SpaceId,
        caller: &CommIdentityView,
        target: &CommIdentityView,
    ) -> Result<ConversationSummary, AppError> {
        let (o, su) = (p.org_id.as_uuid(), s.as_uuid());
        if let Some(cid) =
            pg_opt!(self.db().pool(), "find direct", Q_FIND_DIRECT; o, su, caller.id, target.id)?
        {
            return self
                .get_conversation(p, ConversationId::from_uuid(cid))
                .await;
        }
        let agent = if target.kind == CommIdentityKind::Agent {
            target.display_name.as_str()
        } else {
            "FDBase Copilot"
        };
        let cid: Uuid = pg_one!(self.db().pool(), "create direct", Q_INS_DIRECT; o, su, &target.display_name, agent, p.user_id.as_uuid(), json!({"comm_direct_identity_id": target.id}))?;
        let conv = self
            .get_conversation(p, ConversationId::from_uuid(cid))
            .await?;
        let _ = self
            .upsert_part(&conv, caller.id, Some(ParticipantRole::Owner), None)
            .await?;
        if target.id != caller.id {
            let role = if target.kind == CommIdentityKind::Agent {
                ParticipantRole::Agent
            } else {
                ParticipantRole::Member
            };
            let _ = self.upsert_part(&conv, target.id, Some(role), None).await?;
        }
        Ok(conv)
    }

    // reason: coordinates source lookup, target resolution, visibility guard, trust ceiling, and event broadcast
    #[allow(clippy::too_many_arguments)]
    pub async fn forward_message(
        &self,
        p: &Principal,
        src_cid: ConversationId,
        src_mid: MessageId,
        role: SpaceRole,
        req: ForwardMessageRequest,
        ev: Option<Arc<dyn ChatEventBridge>>,
    ) -> Result<ForwardMessageResponse, AppError> {
        let src_conv = self.get_conversation(p, src_cid).await?;
        let src_msg = self
            .repo
            .get_message_in_conversation(p.org_id, src_cid, src_mid)
            .await?;
        let caller = self.caller_id(p, src_conv.space_id).await?;
        let tconv = match (req.target_conversation_id, req.target_identity_id) {
            (Some(cid), _) => self.get_conversation(p, cid).await?,
            (None, Some(tid)) => {
                let t = self.fetch_id(p.org_id, src_conv.space_id, tid).await?;
                self.find_or_create_direct_conv(p, src_conv.space_id, &caller, &t)
                    .await?
            }
            (None, None) => {
                return Err(AppError::BadRequest(
                    "target_conversation_id or target_identity_id required".into(),
                ));
            }
        };
        let has_ext = self
            .list_participants(p, tconv.id)
            .await?
            .iter()
            .any(|x| x.identity_kind == CommIdentityKind::External);
        let vis = req.visibility.unwrap_or(src_msg.visibility);
        if src_msg.visibility == MessageVisibility::InternalOnly
            && vis == MessageVisibility::Public
            && has_ext
        {
            return Err(AppError::Forbidden(
                "cannot forward internal_only message as public into an external conversation"
                    .into(),
            ));
        }
        let skind = self
            .opt_kind(
                p.org_id,
                src_conv.space_id,
                src_msg.sender_identity_id,
                false,
            )
            .await?;
        let mc = comm::extract_held_ceiling_from_metadata(&src_msg.metadata_json);
        let sev = comm::evaluate_comm_trust_ceiling(src_msg.protocol, skind, role, mc);
        let up = (sev.held || sev.effective_ceiling <= TrustCeiling::Ask)
            .then_some(sev.effective_ceiling)
            .or(mc);
        let eval =
            comm::evaluate_comm_trust_ceiling(CommProtocol::Native, Some(caller.kind), role, up);

        let content = comm::format_forwarded_message_content(req.comment.as_deref(), &src_msg);
        validate_message_content(&content)?;
        let mut meta = json!({"forwarded_from": {"conversation_id": src_cid, "message_id": src_mid, "author_name": src_msg.author_name, "sender_identity_id": src_msg.sender_identity_id, "protocol": src_msg.protocol, "adapter_id": src_msg.adapter_id, "external_message_id": src_msg.external_message_id, "visibility": src_msg.visibility, "subject": src_msg.metadata_json.get("subject").cloned(), "created_at": src_msg.created_at}});
        comm::attach_trust_ceiling_metadata(&mut meta, eval);

        let forwarded_message = insert_comm_msg(
            self.db().pool(),
            (
                tconv.id,
                p.org_id,
                tconv.space_id,
                MessageRole::User,
                Some(p.user_id),
                &caller.display_name,
                &content,
            ),
            (
                None,
                &meta,
                Some(caller.id),
                None,
                CommProtocol::Native,
                "native",
                vis,
                None,
            ),
        )
        .await?;
        if vis == MessageVisibility::Public {
            self.repo
                .touch_conversation_preview(
                    tconv.id,
                    p.org_id,
                    &make_preview(&forwarded_message.content),
                    forwarded_message.created_at,
                )
                .await?;
        }
        let target_conversation = self.get_conversation(p, tconv.id).await?;
        if let Some(b) = ev {
            b.emit(SystemEvent::ConversationUpdated {
                conversation: target_conversation.clone(),
                attention_dot: AttentionDot::Unread,
            });
        }
        Ok(ForwardMessageResponse {
            target_conversation,
            forwarded_message,
            source_conversation_id: src_cid,
            source_message_id: src_mid,
            effective_ceiling: eval.effective_ceiling,
            allow_always_stripped: eval.allow_always_stripped,
        })
    }

    pub async fn load_conversation_contact_profiles(
        &self,
        org_id: OrgId,
        cid: ConversationId,
    ) -> Result<Vec<ContactAiProfileContext>, AppError> {
        let rows: Vec<(Uuid, String, String, String, Value)> = sqlx::query_as(Q_PROFILES)
            .bind(org_id.as_uuid())
            .bind(cid.as_uuid())
            .fetch_all(self.db().pool())
            .await
            .map_err(|e| map_comm_pg_err("load profiles", e))?;
        rows.into_iter()
            .map(|(identity_id, display_name, kind, bio, ai_profile_json)| {
                Ok(ContactAiProfileContext {
                    identity_id,
                    display_name,
                    kind: kind.parse()?,
                    bio,
                    ai_profile_json,
                })
            })
            .collect()
    }

    pub async fn resolve_draft_agent_identity(
        &self,
        p: &Principal,
        s: SpaceId,
        cid: ConversationId,
        req: Option<Uuid>,
    ) -> Result<Option<CommIdentityView>, AppError> {
        if let Some(aid) = req {
            let id = self.fetch_id(p.org_id, s, aid).await?;
            return (id.kind == CommIdentityKind::Agent)
                .then_some(Some(id))
                .ok_or_else(|| {
                    AppError::BadRequest("agent_identity_id must have kind='agent'".into())
                });
        }
        let pid = self
            .list_participants(p, cid)
            .await?
            .into_iter()
            .find(|x| x.identity_kind == CommIdentityKind::Agent)
            .map(|x| x.identity_id);
        if let Some(id) = pid
            && let Ok(v) = self.fetch_id(p.org_id, s, id).await
        {
            return Ok(Some(v));
        }
        let agents = self
            .list_comm_identities(p, s, Some(CommIdentityKind::Agent), None)
            .await?;
        Ok(agents.into_iter().find(|a| {
            a.ai_profile_json
                .get("active")
                .and_then(Value::as_bool)
                .unwrap_or(true)
        }))
    }

    // reason: persists internal_only AI thread draft with explicit provenance, ceiling, and agent author
    #[allow(clippy::too_many_arguments)]
    pub async fn persist_internal_thread_ai_draft(
        &self,
        p: &Principal,
        cid: ConversationId,
        root_id: MessageId,
        role: SpaceRole,
        agent: Option<&CommIdentityView>,
        draft: &str,
        mode: &str,
        extra: Value,
    ) -> Result<DraftThreadReplyResponse, AppError> {
        validate_message_content(draft)?;
        let conv = self.get_conversation(p, cid).await?;
        let root = self.load_thread_root(p.org_id, cid, root_id).await?;
        let rk = self
            .opt_kind(p.org_id, conv.space_id, root.sender_identity_id, false)
            .await?;
        let eval =
            comm::evaluate_comm_trust_ceiling(root.protocol, rk, role, Some(TrustCeiling::Ask));
        let mut meta = comm::validate_json_object(Some(extra), "metadata_json")?;
        if let Some(obj) = meta.as_object_mut() {
            obj.insert("ai_draft".into(), json!(true));
            obj.insert("generation_mode".into(), json!(mode));
        }
        comm::attach_trust_ceiling_metadata(&mut meta, eval);
        let author = agent.map_or("FDBase Copilot", |a| a.display_name.as_str());
        let message = insert_comm_msg(
            self.db().pool(),
            (
                cid,
                p.org_id,
                conv.space_id,
                MessageRole::Assistant,
                None,
                author,
                draft,
            ),
            (
                Some(root_id),
                &meta,
                agent.map(|a| a.id),
                Some(root_id),
                CommProtocol::Native,
                "native",
                MessageVisibility::InternalOnly,
                None,
            ),
        )
        .await?;
        Ok(DraftThreadReplyResponse {
            message,
            effective_ceiling: eval.effective_ceiling,
            allow_always_stripped: eval.allow_always_stripped,
            generation_mode: normalize_optional_str(Some(mode))
                .unwrap_or("heuristic")
                .to_string(),
        })
    }
}

//! Global cross-module search providers wired in `fdbase-server` implementing
//! `fdbase_ext::GlobalSearchProvider` and producing canonical `fdb://` URIs.

use std::sync::Arc;

use fdbase_core::CoreServices;
use fdbase_ext::{BoxFuture, FdbUri, GlobalSearchProvider, MemoryHub, SearchHub};
use fdbase_mod_calendar::CalendarService;
use fdbase_mod_chat::ChatService;
use fdbase_mod_kb::KbService;
use fdbase_mod_meetings::MeetingsService;
use fdbase_mod_ontology::OntologyService;
use fdbase_mod_projects::ProjectsService;
use fdbase_mod_refinery::RefineryService;
use fdbase_mod_tables::TablesService;
use fdbase_proto::dto::memory::{MemoryRecallHit, MemoryRecallRequest};
use fdbase_proto::{AppError, GlobalSearchHit, Principal, SpaceId, SpaceRole};

const MAX_MEMORY_SNIPPET_CHARS: usize = 200;

/// Builds the default [`SearchHub`] wired to Conversations, KB Documents, Data Tables,
/// Team Calendar Events, Meeting Records, Project Tasks, Refined Document Chunks,
/// Ontology Objects, and Space-scoped MemoryHub entries.
// reason: wires all L3 module search providers and MemoryHub into the single global SearchHub
#[allow(clippy::too_many_arguments)]
pub fn build_default_search_hub(
    core: Arc<CoreServices>,
    chat: Arc<ChatService>,
    kb: Arc<KbService>,
    tables: Arc<TablesService>,
    calendar: Arc<CalendarService>,
    meetings: Arc<MeetingsService>,
    projects: Arc<ProjectsService>,
    refinery: Arc<RefineryService>,
    ontology: Arc<OntologyService>,
    memory: Arc<MemoryHub>,
) -> Result<Arc<SearchHub>, AppError> {
    let hub = SearchHub::new();
    hub.register(Arc::new(ChatSearchProvider { chat }))?;
    hub.register(Arc::new(KbSearchProvider { kb }))?;
    hub.register(Arc::new(TablesSearchProvider { tables }))?;
    hub.register(Arc::new(CalendarSearchProvider { calendar }))?;
    hub.register(Arc::new(MeetingsSearchProvider { meetings }))?;
    hub.register(Arc::new(ProjectsSearchProvider { projects }))?;
    hub.register(Arc::new(RefinerySearchProvider { refinery }))?;
    hub.register(Arc::new(OntologySearchProvider { ontology }))?;
    hub.register(Arc::new(MemorySearchProvider { core, memory }))?;
    Ok(Arc::new(hub))
}

struct ChatSearchProvider {
    chat: Arc<ChatService>,
}

impl GlobalSearchProvider for ChatSearchProvider {
    fn module_id(&self) -> &'static str {
        "chat"
    }

    fn search<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: Option<SpaceId>,
        query: &'a str,
        limit: i64,
    ) -> BoxFuture<'a, Result<Vec<GlobalSearchHit>, AppError>> {
        let chat = Arc::clone(&self.chat);
        let q = query.to_string();
        Box::pin(async move {
            let convs = chat
                .list_conversations(principal, space_id, Some(&q))
                .await?;
            let max_len = usize::try_from(limit.max(0)).unwrap_or(0);
            let mut hits = Vec::with_capacity(convs.len().min(max_len));
            for conv in convs.into_iter().take(max_len) {
                let id_str = conv.id.to_string();
                let uri =
                    FdbUri::new(conv.space_id, "chat", "conversation", &id_str, None)?.to_string();
                let snippet = if conv.last_message_preview.is_empty() {
                    conv.agent_name
                } else {
                    conv.last_message_preview
                };
                hits.push(GlobalSearchHit {
                    uri,
                    module_id: "chat".to_string(),
                    kind: "conversation".to_string(),
                    id: id_str,
                    space_id: conv.space_id,
                    title: conv.title,
                    snippet,
                });
            }
            Ok(hits)
        })
    }
}

struct KbSearchProvider {
    kb: Arc<KbService>,
}

impl GlobalSearchProvider for KbSearchProvider {
    fn module_id(&self) -> &'static str {
        "kb"
    }

    fn search<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: Option<SpaceId>,
        query: &'a str,
        limit: i64,
    ) -> BoxFuture<'a, Result<Vec<GlobalSearchHit>, AppError>> {
        let kb = Arc::clone(&self.kb);
        let q = query.to_string();
        Box::pin(async move {
            let kb_hits = kb.search(principal, space_id, &q, limit).await?;
            let mut hits = Vec::with_capacity(kb_hits.len());
            for item in kb_hits {
                let id_str = item.document.id.to_string();
                let uri =
                    FdbUri::new(item.document.space_id, "kb", "doc", &id_str, None)?.to_string();
                hits.push(GlobalSearchHit {
                    uri,
                    module_id: "kb".to_string(),
                    kind: "doc".to_string(),
                    id: id_str,
                    space_id: item.document.space_id,
                    title: item.document.title,
                    snippet: item.snippet,
                });
            }
            Ok(hits)
        })
    }
}

struct TablesSearchProvider {
    tables: Arc<TablesService>,
}

impl GlobalSearchProvider for TablesSearchProvider {
    fn module_id(&self) -> &'static str {
        "tables"
    }

    fn search<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: Option<SpaceId>,
        query: &'a str,
        limit: i64,
    ) -> BoxFuture<'a, Result<Vec<GlobalSearchHit>, AppError>> {
        let tables = Arc::clone(&self.tables);
        let needle = query.trim().to_lowercase();
        Box::pin(async move {
            let list = tables.list_tables(principal, space_id).await?;
            let max_len = usize::try_from(limit.max(0)).unwrap_or(0);
            let mut hits = Vec::new();
            for tbl in list {
                if hits.len() >= max_len {
                    break;
                }
                let matches = tbl.name.to_lowercase().contains(&needle)
                    || tbl.description.to_lowercase().contains(&needle)
                    || tbl.slug.to_lowercase().contains(&needle);
                if !matches {
                    continue;
                }
                let id_str = tbl.id.to_string();
                let uri = FdbUri::new(tbl.space_id, "tables", "table", &id_str, None)?.to_string();
                let snippet = if tbl.description.is_empty() {
                    format!(
                        "{} record(s), {} field(s)",
                        tbl.record_count, tbl.field_count
                    )
                } else {
                    tbl.description
                };
                hits.push(GlobalSearchHit {
                    uri,
                    module_id: "tables".to_string(),
                    kind: "table".to_string(),
                    id: id_str,
                    space_id: tbl.space_id,
                    title: tbl.name,
                    snippet,
                });
            }
            Ok(hits)
        })
    }
}

struct CalendarSearchProvider {
    calendar: Arc<CalendarService>,
}

impl GlobalSearchProvider for CalendarSearchProvider {
    fn module_id(&self) -> &'static str {
        "calendar"
    }

    fn search<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: Option<SpaceId>,
        query: &'a str,
        limit: i64,
    ) -> BoxFuture<'a, Result<Vec<GlobalSearchHit>, AppError>> {
        let calendar = Arc::clone(&self.calendar);
        let q = query.to_string();
        Box::pin(async move {
            let events = calendar
                .search_events(principal, space_id, &q, limit)
                .await?;
            let mut hits = Vec::with_capacity(events.len());
            for ev in events {
                let id_str = ev.id.to_string();
                let uri = FdbUri::new(ev.space_id, "calendar", "event", &id_str, None)?.to_string();
                let snippet = if !ev.location.is_empty() {
                    format!("{} @ {}", ev.starts_at.to_rfc3339(), ev.location)
                } else if !ev.description.is_empty() {
                    ev.description
                } else {
                    format!(
                        "{} -> {}",
                        ev.starts_at.to_rfc3339(),
                        ev.ends_at.to_rfc3339()
                    )
                };
                hits.push(GlobalSearchHit {
                    uri,
                    module_id: "calendar".to_string(),
                    kind: "event".to_string(),
                    id: id_str,
                    space_id: ev.space_id,
                    title: ev.title,
                    snippet,
                });
            }
            Ok(hits)
        })
    }
}

struct MeetingsSearchProvider {
    meetings: Arc<MeetingsService>,
}

impl GlobalSearchProvider for MeetingsSearchProvider {
    fn module_id(&self) -> &'static str {
        "meetings"
    }

    fn search<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: Option<SpaceId>,
        query: &'a str,
        limit: i64,
    ) -> BoxFuture<'a, Result<Vec<GlobalSearchHit>, AppError>> {
        let meetings = Arc::clone(&self.meetings);
        let q = query.to_string();
        Box::pin(async move {
            let max_len = usize::try_from(limit.max(0)).unwrap_or(0);
            let list = meetings
                .search_meetings(principal, space_id, &q, max_len)
                .await?;
            let mut hits = Vec::with_capacity(list.len());
            for meeting in list {
                let id_str = meeting.id.to_string();
                let uri = FdbUri::new(meeting.space_id, "meetings", "meeting", &id_str, None)?
                    .to_string();
                let snippet = if !meeting.summary_md.is_empty() {
                    meeting.summary_md
                } else if !meeting.location.is_empty() {
                    meeting.location
                } else {
                    format!(
                        "{} action item(s) ({} open)",
                        meeting.action_item_count, meeting.open_action_count
                    )
                };
                hits.push(GlobalSearchHit {
                    uri,
                    module_id: "meetings".to_string(),
                    kind: "meeting".to_string(),
                    id: id_str,
                    space_id: meeting.space_id,
                    title: meeting.title,
                    snippet,
                });
            }
            Ok(hits)
        })
    }
}

struct ProjectsSearchProvider {
    projects: Arc<ProjectsService>,
}

impl GlobalSearchProvider for ProjectsSearchProvider {
    fn module_id(&self) -> &'static str {
        "projects"
    }

    fn search<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: Option<SpaceId>,
        query: &'a str,
        limit: i64,
    ) -> BoxFuture<'a, Result<Vec<GlobalSearchHit>, AppError>> {
        let projects = Arc::clone(&self.projects);
        let q = query.to_string();
        Box::pin(async move {
            let max_len = usize::try_from(limit.max(0)).unwrap_or(0);
            let tasks = projects
                .search_tasks(principal, space_id, &q, max_len)
                .await?;
            let mut hits = Vec::with_capacity(tasks.len());
            for task in tasks {
                let id_str = task.id.to_string();
                let uri =
                    FdbUri::new(task.space_id, "projects", "task", &id_str, None)?.to_string();
                let snippet = if !task.description.is_empty() {
                    task.description
                } else if let Some(assignee) = task.assignee_name {
                    format!("Task #{} · Assigned to {assignee}", task.sequence_no)
                } else {
                    format!("Task #{}", task.sequence_no)
                };
                hits.push(GlobalSearchHit {
                    uri,
                    module_id: "projects".to_string(),
                    kind: "task".to_string(),
                    id: id_str,
                    space_id: task.space_id,
                    title: task.title,
                    snippet,
                });
            }
            Ok(hits)
        })
    }
}

struct RefinerySearchProvider {
    refinery: Arc<RefineryService>,
}

impl GlobalSearchProvider for RefinerySearchProvider {
    fn module_id(&self) -> &'static str {
        "refinery"
    }

    fn search<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: Option<SpaceId>,
        query: &'a str,
        limit: i64,
    ) -> BoxFuture<'a, Result<Vec<GlobalSearchHit>, AppError>> {
        let refinery = Arc::clone(&self.refinery);
        let q = query.to_string();
        Box::pin(async move {
            let refinery_hits = refinery
                .search_chunks(principal, space_id, &q, limit)
                .await?;
            let mut hits = Vec::with_capacity(refinery_hits.len());
            for item in refinery_hits {
                let id_str = item.chunk.id.to_string();
                let uri = FdbUri::new(item.chunk.space_id, "refinery", "chunk", &id_str, None)?
                    .to_string();
                hits.push(GlobalSearchHit {
                    uri,
                    module_id: "refinery".to_string(),
                    kind: "chunk".to_string(),
                    id: id_str,
                    space_id: item.chunk.space_id,
                    title: item.document_title,
                    snippet: item.snippet,
                });
            }
            Ok(hits)
        })
    }
}

struct OntologySearchProvider {
    ontology: Arc<OntologyService>,
}

impl GlobalSearchProvider for OntologySearchProvider {
    fn module_id(&self) -> &'static str {
        "ontology"
    }

    fn search<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: Option<SpaceId>,
        query: &'a str,
        limit: i64,
    ) -> BoxFuture<'a, Result<Vec<GlobalSearchHit>, AppError>> {
        let ontology = Arc::clone(&self.ontology);
        let q = query.to_string();
        Box::pin(async move {
            let max_len = usize::try_from(limit.max(0)).unwrap_or(0);
            let items = ontology
                .search_visible_objects(principal, space_id, &q, max_len)
                .await?;
            let mut hits = Vec::with_capacity(items.len());
            for item in items {
                let id_str = item.object.id.to_string();
                let uri = FdbUri::new(item.object.space_id, "ontology", "object", &id_str, None)?
                    .to_string();
                hits.push(GlobalSearchHit {
                    uri,
                    module_id: "ontology".to_string(),
                    kind: "object".to_string(),
                    id: id_str,
                    space_id: item.object.space_id,
                    title: item.object.title,
                    snippet: item.snippet,
                });
            }
            Ok(hits)
        })
    }
}

struct MemorySearchProvider {
    core: Arc<CoreServices>,
    memory: Arc<MemoryHub>,
}

impl GlobalSearchProvider for MemorySearchProvider {
    fn module_id(&self) -> &'static str {
        "memory"
    }

    fn search<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: Option<SpaceId>,
        query: &'a str,
        limit: i64,
    ) -> BoxFuture<'a, Result<Vec<GlobalSearchHit>, AppError>> {
        let core = Arc::clone(&self.core);
        let memory = Arc::clone(&self.memory);
        let q = query.to_string();
        Box::pin(async move {
            let max_len = usize::try_from(limit.max(0)).unwrap_or(0);
            if max_len == 0 || q.trim().is_empty() {
                return Ok(Vec::new());
            }

            let authorized_spaces: Vec<SpaceId> = match space_id {
                Some(sid) => {
                    if let Err(err) = core
                        .spaces
                        .require_space_access(principal, sid, SpaceRole::Viewer)
                        .await
                    {
                        tracing::warn!(
                            %sid,
                            error = %err,
                            "memory search skipped for unauthorized space"
                        );
                        return Ok(Vec::new());
                    }
                    vec![sid]
                }
                None => match core.spaces.list_spaces(principal).await {
                    Ok(spaces) => spaces.into_iter().map(|s| s.id).collect(),
                    Err(err) => {
                        tracing::warn!(
                            org_id = %principal.org_id,
                            error = %err,
                            "failed listing authorized spaces for memory search; degrading gracefully"
                        );
                        return Ok(Vec::new());
                    }
                },
            };

            let mut recalled: Vec<MemoryRecallHit> = Vec::new();
            for sid in authorized_spaces {
                let req = MemoryRecallRequest {
                    query: q.clone(),
                    limit: Some(limit),
                    kind: None,
                    include_external_mcp: Some(true),
                };
                match memory.recall(principal.org_id, sid, req).await {
                    Ok(resp) => recalled.extend(resp.hits),
                    Err(err) => {
                        tracing::warn!(
                            %sid,
                            error = %err,
                            "memory recall failed during global search; degrading gracefully"
                        );
                    }
                }
            }

            Ok(rank_and_map_memory_hits(recalled, max_len))
        })
    }
}

fn compact_excerpt(raw: &str, max_chars: usize) -> String {
    let mut out = String::new();
    let mut prev_ws = true;
    let mut count = 0usize;
    let mut truncated = false;

    for ch in raw.chars() {
        if ch.is_whitespace() {
            if !prev_ws {
                if count >= max_chars {
                    truncated = true;
                    break;
                }
                out.push(' ');
                count += 1;
                prev_ws = true;
            }
        } else {
            if count >= max_chars {
                truncated = true;
                break;
            }
            out.push(ch);
            count += 1;
            prev_ws = false;
        }
    }

    let trimmed = out.trim_end();
    if truncated {
        format!("{trimmed}…")
    } else {
        trimmed.to_string()
    }
}

/// Maps a single [`MemoryRecallHit`] into a [`GlobalSearchHit`] with canonical URI and
/// compact metadata (`kind`, `tier`, `score`) embedded in the snippet.
fn map_memory_hit_to_global_search(hit: &MemoryRecallHit) -> GlobalSearchHit {
    let entry = &hit.entry;
    let id_str = entry.id.to_string();
    let uri = format!("fdb://{}/memory/{id_str}", entry.space_id);
    let title = if !entry.summary_line.trim().is_empty() {
        entry.summary_line.trim().to_string()
    } else if !entry.topic_path.trim().is_empty() {
        entry.topic_path.trim().to_string()
    } else if !entry.source_label.trim().is_empty() {
        entry.source_label.trim().to_string()
    } else {
        format!("Memory ({})", entry.kind.as_str())
    };
    let excerpt = compact_excerpt(&entry.content, MAX_MEMORY_SNIPPET_CHARS);
    let snippet = format!(
        "[{} · {} · score {:.2}] {excerpt}",
        entry.kind.as_str(),
        entry.tier.as_str(),
        hit.score,
    );

    GlobalSearchHit {
        uri,
        module_id: "memory".to_string(),
        kind: "memory".to_string(),
        id: id_str,
        space_id: entry.space_id,
        title,
        snippet,
    }
}

/// Ranks memory recall hits by descending score (then `updated_at` desc) and maps them to
/// [`GlobalSearchHit`] items capped at `limit`.
fn rank_and_map_memory_hits(mut hits: Vec<MemoryRecallHit>, limit: usize) -> Vec<GlobalSearchHit> {
    hits.sort_by(|a, b| {
        b.score
            .total_cmp(&a.score)
            .then_with(|| b.entry.updated_at.cmp(&a.entry.updated_at))
            .then_with(|| a.entry.id.cmp(&b.entry.id))
    });
    hits.into_iter()
        .take(limit)
        .map(|hit| map_memory_hit_to_global_search(&hit))
        .collect()
}

#[cfg(test)]
mod tests {
    use chrono::{TimeZone, Utc};
    use fdbase_proto::OrgId;
    use fdbase_proto::dto::memory::{MemoryAuthorKind, MemoryEntryView, MemoryKind, MemoryTier};
    use uuid::Uuid;

    use super::*;

    fn make_memory_hit(
        space_id: SpaceId,
        kind: MemoryKind,
        tier: MemoryTier,
        summary_line: &str,
        content: &str,
        score: f64,
        hour: u32,
    ) -> MemoryRecallHit {
        let ts = Utc
            .with_ymd_and_hms(2027, 1, 1, hour, 0, 0)
            .single()
            .unwrap_or_else(Utc::now);
        MemoryRecallHit {
            entry: MemoryEntryView {
                id: Uuid::new_v4(),
                org_id: OrgId::new(),
                space_id,
                provider_id: "builtin.space".to_string(),
                strategy_skill_slug: String::new(),
                kind,
                tier,
                topic_path: "decisions/storage".to_string(),
                summary_line: summary_line.to_string(),
                content_fingerprint: "fp".to_string(),
                author_kind: MemoryAuthorKind::User,
                token_estimate: 16,
                redaction_count: 0,
                version_rev: 1,
                content: content.to_string(),
                source_uri: format!("fdb://{space_id}/kb/doc/adr-0006"),
                source_label: "ADR-0006".to_string(),
                tags: vec!["pg17".to_string()],
                created_by: None,
                created_at: ts,
                updated_at: ts,
            },
            score,
            matched_via: "fts".to_string(),
        }
    }

    #[test]
    fn maps_memory_recall_hit_to_canonical_global_search_hit() {
        let space_id = SpaceId::new();
        let hit = make_memory_hit(
            space_id,
            MemoryKind::Decision,
            MemoryTier::HotIndex,
            "PG17 single SSOT",
            "Use PostgreSQL 17\nas the single source of truth.",
            0.92,
            10,
        );
        let mapped = map_memory_hit_to_global_search(&hit);

        assert_eq!(mapped.module_id, "memory");
        assert_eq!(mapped.kind, "memory");
        assert_eq!(mapped.space_id, space_id);
        assert_eq!(mapped.id, hit.entry.id.to_string());
        assert_eq!(
            mapped.uri,
            format!("fdb://{space_id}/memory/{}", hit.entry.id)
        );
        assert_eq!(mapped.title, "PG17 single SSOT");
        assert_eq!(
            mapped.snippet,
            "[decision · hot_index · score 0.92] Use PostgreSQL 17 as the single source of truth."
        );
    }

    #[test]
    fn ranks_memory_hits_by_score_then_recency_and_truncates() {
        let space_id = SpaceId::new();
        let low = make_memory_hit(
            space_id,
            MemoryKind::Fact,
            MemoryTier::ColdNote,
            "Low score",
            "Low relevance memory",
            0.35,
            14,
        );
        let tied_older = make_memory_hit(
            space_id,
            MemoryKind::Preference,
            MemoryTier::HotIndex,
            "Tied older",
            "Older tied memory",
            0.80,
            9,
        );
        let tied_newer = make_memory_hit(
            space_id,
            MemoryKind::Procedure,
            MemoryTier::ColdNote,
            "Tied newer",
            "Newer tied memory",
            0.80,
            12,
        );
        let top = make_memory_hit(
            space_id,
            MemoryKind::Decision,
            MemoryTier::HotIndex,
            "Top hit",
            "Highest score memory",
            0.95,
            8,
        );

        let ranked = rank_and_map_memory_hits(vec![low, tied_older, tied_newer, top], 3);
        assert_eq!(ranked.len(), 3);
        assert_eq!(ranked[0].title, "Top hit");
        assert_eq!(ranked[1].title, "Tied newer");
        assert_eq!(ranked[2].title, "Tied older");
    }
}

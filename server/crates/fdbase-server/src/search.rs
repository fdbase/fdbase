//! Global cross-module search providers wired in `fdbase-server` implementing
//! `fdbase_ext::GlobalSearchProvider` and producing canonical `fdb://` URIs.

use std::sync::Arc;

use fdbase_ext::{BoxFuture, FdbUri, GlobalSearchProvider, SearchHub};
use fdbase_mod_calendar::CalendarService;
use fdbase_mod_chat::ChatService;
use fdbase_mod_kb::KbService;
use fdbase_mod_meetings::MeetingsService;
use fdbase_mod_ontology::OntologyService;
use fdbase_mod_projects::ProjectsService;
use fdbase_mod_rag::RagService;
use fdbase_mod_refinery::RefineryService;
use fdbase_mod_tables::TablesService;
use fdbase_proto::dto::rag::RagSearchRequest;
use fdbase_proto::{AppError, GlobalSearchHit, Principal, RagSearchStrategy, SpaceId};

/// Builds the default [`SearchHub`] wired to Conversations, KB Documents, Data Tables,
/// Team Calendar Events, Meeting Records, Project Tasks, Refined Document Chunks, and RAG Chunks.
// reason: wires all L3 module search providers into the single global SearchHub
#[allow(clippy::too_many_arguments)]
pub fn build_default_search_hub(
    chat: Arc<ChatService>,
    kb: Arc<KbService>,
    tables: Arc<TablesService>,
    calendar: Arc<CalendarService>,
    meetings: Arc<MeetingsService>,
    projects: Arc<ProjectsService>,
    refinery: Arc<RefineryService>,
    rag: Arc<RagService>,
    ontology: Arc<OntologyService>,
) -> Result<Arc<SearchHub>, AppError> {
    let hub = SearchHub::new();
    hub.register(Arc::new(ChatSearchProvider { chat }))?;
    hub.register(Arc::new(KbSearchProvider { kb }))?;
    hub.register(Arc::new(TablesSearchProvider { tables }))?;
    hub.register(Arc::new(CalendarSearchProvider { calendar }))?;
    hub.register(Arc::new(MeetingsSearchProvider { meetings }))?;
    hub.register(Arc::new(ProjectsSearchProvider { projects }))?;
    hub.register(Arc::new(RefinerySearchProvider { refinery }))?;
    hub.register(Arc::new(RagSearchProvider { rag }))?;
    hub.register(Arc::new(OntologySearchProvider { ontology }))?;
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

struct RagSearchProvider {
    rag: Arc<RagService>,
}

impl GlobalSearchProvider for RagSearchProvider {
    fn module_id(&self) -> &'static str {
        "rag"
    }

    fn search<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: Option<SpaceId>,
        query: &'a str,
        limit: i64,
    ) -> BoxFuture<'a, Result<Vec<GlobalSearchHit>, AppError>> {
        let rag = Arc::clone(&self.rag);
        let q = query.to_string();
        Box::pin(async move {
            let max_len = usize::try_from(limit.max(0)).unwrap_or(0);
            if max_len == 0 {
                return Ok(Vec::new());
            }
            let response = rag
                .search(
                    principal,
                    RagSearchRequest {
                        space_id,
                        query: q,
                        query_vector: None,
                        limit: Some(max_len),
                        strategy: Some(RagSearchStrategy::Hybrid),
                    },
                )
                .await?;
            let mut hits = Vec::with_capacity(response.hits.len());
            for item in response.hits {
                let id_str = item.chunk_id.to_string();
                let uri =
                    FdbUri::new(item.space_id, "rag", "rag_chunk", &id_str, None)?.to_string();
                hits.push(GlobalSearchHit {
                    uri,
                    module_id: "rag".to_string(),
                    kind: "rag_chunk".to_string(),
                    id: id_str,
                    space_id: item.space_id,
                    title: item.document_title,
                    snippet: item.snippet,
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

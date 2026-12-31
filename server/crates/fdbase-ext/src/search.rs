//! Cross-module global search provider trait and fan-out aggregator (`SearchHub`).

use std::sync::{Arc, RwLock};

use fdbase_proto::{AppError, GlobalSearchHit, GlobalSearchResponse, Principal, SpaceId};

use crate::tools::BoxFuture;

const DEFAULT_SEARCH_LIMIT: i64 = 20;
const MAX_SEARCH_LIMIT: i64 = 100;

/// Cross-module search provider returning canonical `fdb://` hits for one module.
pub trait GlobalSearchProvider: Send + Sync {
    /// Stable module identifier (e.g. `"chat"`, `"kb"`, `"tables"`).
    fn module_id(&self) -> &'static str;

    /// Searches this module strictly scoped to `principal.org_id` and optional `space_id`.
    fn search<'a>(
        &'a self,
        principal: &'a Principal,
        space_id: Option<SpaceId>,
        query: &'a str,
        limit: i64,
    ) -> BoxFuture<'a, Result<Vec<GlobalSearchHit>, AppError>>;
}

/// Thread-safe cross-module search hub fanning out queries to all registered providers.
#[derive(Default)]
pub struct SearchHub {
    providers: RwLock<Vec<Arc<dyn GlobalSearchProvider>>>,
}

impl std::fmt::Debug for SearchHub {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let count = self.providers.read().map(|g| g.len()).unwrap_or(0);
        f.debug_struct("SearchHub")
            .field("provider_count", &count)
            .finish()
    }
}

impl SearchHub {
    /// Creates an empty [`SearchHub`].
    #[must_use]
    pub fn new() -> Self {
        Self {
            providers: RwLock::new(Vec::new()),
        }
    }

    /// Registers a search provider, rejecting duplicate module IDs.
    pub fn register(&self, provider: Arc<dyn GlobalSearchProvider>) -> Result<(), AppError> {
        let module_id = provider.module_id();
        let mut guard = self
            .providers
            .write()
            .map_err(|_| AppError::Internal("search hub lock poisoned".into()))?;
        if guard.iter().any(|p| p.module_id() == module_id) {
            return Err(AppError::Conflict(format!(
                "search provider for module '{module_id}' is already registered"
            )));
        }
        tracing::debug!(module_id, "registered global search provider");
        guard.push(provider);
        Ok(())
    }

    /// Returns the IDs of all registered search providers in registration order.
    #[must_use]
    pub fn registered_modules(&self) -> Vec<&'static str> {
        let Ok(guard) = self.providers.read() else {
            return Vec::new();
        };
        guard.iter().map(|p| p.module_id()).collect()
    }

    /// Fans out `query` across all registered providers and returns an aggregated
    /// [`GlobalSearchResponse`] capped at `limit`.
    pub async fn search(
        &self,
        principal: &Principal,
        space_id: Option<SpaceId>,
        query: &str,
        limit: i64,
    ) -> Result<GlobalSearchResponse, AppError> {
        self.search_filtered(principal, space_id, query, limit, |_| true)
            .await
    }

    /// Fans out `query` across registered providers whose `module_id()` satisfies `allow_module`,
    /// returning an aggregated [`GlobalSearchResponse`] capped at `limit`.
    pub async fn search_filtered<F>(
        &self,
        principal: &Principal,
        space_id: Option<SpaceId>,
        query: &str,
        limit: i64,
        allow_module: F,
    ) -> Result<GlobalSearchResponse, AppError>
    where
        F: Fn(&str) -> bool,
    {
        let trimmed = query.trim();
        if trimmed.is_empty() {
            return Ok(GlobalSearchResponse {
                query: String::new(),
                hits: Vec::new(),
            });
        }

        let effective_limit = if limit <= 0 {
            DEFAULT_SEARCH_LIMIT
        } else {
            limit.min(MAX_SEARCH_LIMIT)
        };

        let providers: Vec<Arc<dyn GlobalSearchProvider>> = {
            let guard = self
                .providers
                .read()
                .map_err(|_| AppError::Internal("search hub lock poisoned".into()))?;
            guard
                .iter()
                .filter(|p| allow_module(p.module_id()))
                .cloned()
                .collect()
        };

        let mut all_hits = Vec::new();
        for provider in providers {
            let mut hits = provider
                .search(principal, space_id, trimmed, effective_limit)
                .await?;
            all_hits.append(&mut hits);
        }

        let max_len = usize::try_from(effective_limit).unwrap_or(DEFAULT_SEARCH_LIMIT as usize);
        if all_hits.len() > max_len {
            all_hits.truncate(max_len);
        }

        Ok(GlobalSearchResponse {
            query: trimmed.to_string(),
            hits: all_hits,
        })
    }
}

import { useCallback, useEffect, useState } from 'react';
import {
  apiFetch,
  forgetSpaceMemory,
  getMemoryProviderConfig,
  humanizeApiError,
  ingestSpaceMemory,
  listMcpServers,
  listMemoryVersions,
  listSkills,
  listSpaceMemories,
  recallSpaceMemory,
  restoreMemoryVersion,
  updateMemoryProviderConfig,
  updateSpaceMemory,
} from '../api/client';
import type {
  McpServerSummary,
  MemoryConflictBody,
  MemoryDriverKind,
  MemoryEntryView,
  MemoryIngestRequest,
  MemoryKind,
  MemoryProviderConfigView,
  MemoryRecallHit,
  MemoryTier,
  MemoryUpdateRequest,
  MemoryVersionView,
  SkillSummary,
  SpaceId,
  UpdateMemoryProviderConfigRequest,
} from '../api/types';

/* ==========================================================================
   M1 / M2 / M3 / E2 / E5 / E7 MemoryHub Extended Types & API Client Methods
   ========================================================================== */

export type MemoryPolicyPresetSlug =
  | 'memory-default-personal'
  | 'memory-enterprise-strict'
  | (string & {});

export type MemoryWriteMode = 'add_only_auto' | 'hitl_batch' | 'strict_hitl';
export type MemoryRedactMode = 'strict' | 'balanced';

export interface MemoryPolicyWarning {
  field: string;
  message: string;
}

export interface MemoryPolicyView {
  space_id: SpaceId;
  policy_slug: MemoryPolicyPresetSlug;
  write_mode: MemoryWriteMode;
  hot_token_cap: number;
  auto_dream: boolean;
  retention_days: number;
  redact_mode: MemoryRedactMode;
  require_source_uri: boolean;
  allowed_kinds: string[];
  warnings?: MemoryPolicyWarning[];
  updated_at?: string | null;
}

export interface UpdateMemoryPolicyRequest {
  policy_slug: MemoryPolicyPresetSlug;
}

export type MemoryDreamProposalAction =
  | 'add'
  | 'update'
  | 'move_cold'
  | 'retire';

export type MemoryDreamProposalStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'applied'
  | 'undone';

export interface MemoryDreamProposalView {
  id: string;
  run_id: string;
  action: MemoryDreamProposalAction;
  target_entry_id?: string | null;
  content: string;
  summary_line?: string | null;
  kind?: MemoryKind;
  tier?: MemoryTier;
  topic_path?: string | null;
  source_uri?: string | null;
  verbatim_quote: string;
  status: MemoryDreamProposalStatus;
  reason?: string | null;
}

export type MemoryDreamRunStatus =
  | 'completed'
  | 'pending_approval'
  | 'tripped'
  | 'undone'
  | 'failed';

export interface MemoryDreamRunView {
  id: string;
  space_id: SpaceId;
  trigger_reason: string;
  status: MemoryDreamRunStatus;
  created_at: string;
  finished_at?: string | null;
  applied_count: number;
  proposed_count: number;
  trip_reason?: string | null;
  undo_applied_at?: string | null;
  proposals?: MemoryDreamProposalView[];
}

export interface MemoryDreamUndoResponse {
  run_id: string;
  undone: boolean;
  reverted_count: number;
  undo_applied_at: string;
}

export interface MemoryDreamBatchDecisionRequest {
  approved_proposal_ids: string[];
  rejected_proposal_ids: string[];
  decision_note?: string | null;
}

export interface MemoryDreamBatchDecisionResponse {
  run_id: string;
  approved_count: number;
  rejected_count: number;
  status: MemoryDreamRunStatus;
}

export interface UserCrossSpacePreferenceConfigView {
  opt_in_enabled: boolean;
  allowed_kind: 'preference';
  updated_at?: string | null;
}

export interface RightToBeForgottenExportRequest {
  subject_identifier: string;
  window_start?: string | null;
  window_end?: string | null;
}

export interface RightToBeForgottenProofView {
  schema_version: number;
  proof_id: string;
  org_id: string;
  space_id: SpaceId;
  subject_identifier: string;
  operator_id: string;
  window_start: string;
  window_end: string;
  generated_at: string;
  purged_entry_count: number;
  purged_version_count: number;
  tombstone_fingerprint_count: number;
  tombstone_fingerprints_digest: string;
  sha256_checksum: string;
}

export interface MemoryNorthStarMetricsView {
  recall_top5_hit_rate: number;
  follow_up_reask_rate: number;
  prewrite_false_reject_rate: number;
  avg_hot_tier_utilization: number;
  max_hot_tier_utilization: number;
  hot_tier_over_cap_spaces: number;
  hot_tier_truncation_events: number;
  prompt_cache_hit_rate: number;
  dream_proposal_acceptance_rate: number;
  dream_run_undo_rate: number;
}

export interface MemoryCitationItem {
  entry_id: string;
  summary_line: string;
  topic_path?: string | null;
  tier: MemoryTier;
  source_uri?: string | null;
  score?: number;
  stale?: boolean;
  stale_reason?: string | null;
}

export type MemoryEntryWithStaleView = MemoryEntryView & {
  stale?: boolean;
  stale_reason?: string | null;
  stale_detected_at?: string | null;
};

export function isMemoryEntryStale(
  entry: Pick<MemoryEntryWithStaleView, 'stale' | 'stale_reason'> & {
    tags?: readonly string[];
  },
): boolean {
  const hasStaleTag = Array.isArray(entry.tags)
    ? entry.tags.some((tag) => tag.trim().toLowerCase() === 'stale')
    : false;
  return Boolean(
    entry.stale ||
      hasStaleTag ||
      (entry.stale_reason && entry.stale_reason.trim().length > 0),
  );
}

export function getSpaceMemoryPolicy(
  spaceId: SpaceId,
  signal?: AbortSignal,
): Promise<MemoryPolicyView> {
  return apiFetch<MemoryPolicyView>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/policy`,
    { method: 'GET', signal },
  );
}

export function updateSpaceMemoryPolicy(
  spaceId: SpaceId,
  req: UpdateMemoryPolicyRequest,
  signal?: AbortSignal,
): Promise<MemoryPolicyView> {
  return apiFetch<MemoryPolicyView>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/policy`,
    {
      method: 'PUT',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function listMemoryDreamRuns(
  spaceId: SpaceId,
  limit = 20,
  signal?: AbortSignal,
): Promise<MemoryDreamRunView[]> {
  const qs = Number.isFinite(limit) ? `?limit=${encodeURIComponent(String(limit))}` : '';
  return apiFetch<MemoryDreamRunView[]>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/dream-runs${qs}`,
    { method: 'GET', signal },
  );
}

export function undoMemoryDreamRun(
  spaceId: SpaceId,
  runId: string,
  signal?: AbortSignal,
): Promise<MemoryDreamUndoResponse> {
  return apiFetch<MemoryDreamUndoResponse>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/dream-runs/${encodeURIComponent(runId)}/undo`,
    { method: 'POST', signal },
  );
}

export function decideMemoryDreamProposals(
  spaceId: SpaceId,
  runId: string,
  req: MemoryDreamBatchDecisionRequest,
  signal?: AbortSignal,
): Promise<MemoryDreamBatchDecisionResponse> {
  return apiFetch<MemoryDreamBatchDecisionResponse>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/dream-runs/${encodeURIComponent(runId)}/decide`,
    {
      method: 'POST',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function getUserCrossSpacePrefOptIn(
  signal?: AbortSignal,
): Promise<UserCrossSpacePreferenceConfigView> {
  return apiFetch<UserCrossSpacePreferenceConfigView>(
    '/api/v1/users/me/memory/cross-space-preferences',
    { method: 'GET', signal },
  );
}

export function updateUserCrossSpacePrefOptIn(
  optInEnabled: boolean,
  signal?: AbortSignal,
): Promise<UserCrossSpacePreferenceConfigView> {
  return apiFetch<UserCrossSpacePreferenceConfigView>(
    '/api/v1/users/me/memory/cross-space-preferences',
    {
      method: 'PUT',
      body: JSON.stringify({ opt_in_enabled: optInEnabled }),
      signal,
    },
  );
}

export function exportRightToBeForgottenProof(
  spaceId: SpaceId,
  req: RightToBeForgottenExportRequest,
  signal?: AbortSignal,
): Promise<RightToBeForgottenProofView> {
  return apiFetch<RightToBeForgottenProofView>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/rtbf/export`,
    {
      method: 'POST',
      body: JSON.stringify(req),
      signal,
    },
  );
}

export function getSpaceMemoryNorthStarMetrics(
  spaceId: SpaceId,
  signal?: AbortSignal,
): Promise<MemoryNorthStarMetricsView> {
  return apiFetch<MemoryNorthStarMetricsView>(
    `/api/v1/spaces/${encodeURIComponent(spaceId)}/memory/metrics`,
    { method: 'GET', signal },
  );
}

/* ==========================================================================
   useMemoryHub Hook
   ========================================================================== */

export type MemoryHubSavingAction =
  | 'ingest'
  | 'update'
  | 'forget'
  | 'restore'
  | 'config'
  | 'policy'
  | 'dream_undo'
  | 'dream_decide'
  | 'cross_space_opt_in'
  | 'rtbf_export';

export type MemoryHubPhase =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | {
      kind: 'saving';
      action: MemoryHubSavingAction;
      targetId?: string;
    }
  | { kind: 'error'; message: string }
  | { kind: 'notice'; message: string };

export interface MemoryConflictState {
  entryId: string;
  draft: MemoryUpdateRequest;
  body: MemoryConflictBody;
}

export interface UseMemoryHubOptions {
  open: boolean;
  spaceId: SpaceId | null;
}

export interface UseMemoryHubResult {
  phase: MemoryHubPhase;
  entries: MemoryEntryWithStaleView[];
  staleCount: number;
  recallHits: MemoryRecallHit[] | null;
  recallQuery: string;
  activeDriver: MemoryDriverKind;
  externalFallbackNotice: string | null;
  kindFilter: MemoryKind | 'all';
  tierFilter: 'all' | MemoryTier;
  hotTokenUsage: number;
  config: MemoryProviderConfigView | null;
  policy: MemoryPolicyView | null;
  dreamRuns: MemoryDreamRunView[];
  northStarMetrics: MemoryNorthStarMetricsView | null;
  crossSpacePrefOptIn: UserCrossSpacePreferenceConfigView | null;
  lastRtbfProof: RightToBeForgottenProofView | null;
  mcpServers: McpServerSummary[];
  skills: SkillSummary[];
  conflict: MemoryConflictState | null;
  versions: Record<string, MemoryVersionView[]>;
  versionsLoadingId: string | null;
  setKindFilter: (kind: MemoryKind | 'all') => void;
  setTierFilter: (tier: 'all' | MemoryTier) => void;
  refresh: () => Promise<void>;
  runRecall: (query: string) => Promise<void>;
  clearRecall: () => void;
  ingest: (req: MemoryIngestRequest) => Promise<boolean>;
  updateEntry: (entryId: string, req: MemoryUpdateRequest) => Promise<boolean>;
  dismissConflict: () => void;
  forceSaveConflict: () => Promise<boolean>;
  loadVersions: (entryId: string, limit?: number) => Promise<void>;
  restoreVersion: (entryId: string, versionRev: number) => Promise<boolean>;
  forgetEntry: (entryId: string) => Promise<boolean>;
  saveConfig: (req: UpdateMemoryProviderConfigRequest) => Promise<boolean>;
  switchPolicyPreset: (slug: MemoryPolicyPresetSlug) => Promise<boolean>;
  undoDreamRun: (runId: string) => Promise<boolean>;
  decideDreamRun: (
    runId: string,
    req: MemoryDreamBatchDecisionRequest,
  ) => Promise<boolean>;
  setCrossSpacePrefOptIn: (enabled: boolean) => Promise<boolean>;
  exportRtbfProof: (
    req: RightToBeForgottenExportRequest,
  ) => Promise<RightToBeForgottenProofView | null>;
  clearFeedback: () => void;
}

function sumHotTokens(list: MemoryEntryView[]): number {
  let total = 0;
  for (const item of list) {
    if (item.tier === 'hot_index') {
      total += item.token_estimate ?? 0;
    }
  }
  return total;
}

function countStaleEntries(list: MemoryEntryWithStaleView[]): number {
  let count = 0;
  for (const item of list) {
    if (isMemoryEntryStale(item)) {
      count += 1;
    }
  }
  return count;
}

export function useMemoryHub({
  open,
  spaceId,
}: UseMemoryHubOptions): UseMemoryHubResult {
  const [phase, setPhase] = useState<MemoryHubPhase>({ kind: 'idle' });
  const [entries, setEntries] = useState<MemoryEntryWithStaleView[]>([]);
  const [recallHits, setRecallHits] = useState<MemoryRecallHit[] | null>(null);
  const [recallQuery, setRecallQuery] = useState<string>('');
  const [activeDriver, setActiveDriver] =
    useState<MemoryDriverKind>('builtin.space');
  const [externalFallbackNotice, setExternalFallbackNotice] = useState<
    string | null
  >(null);
  const [kindFilter, setKindFilter] = useState<MemoryKind | 'all'>('all');
  const [tierFilter, setTierFilter] = useState<'all' | MemoryTier>('all');
  const [hotTokenUsage, setHotTokenUsage] = useState<number>(0);
  const [config, setConfig] = useState<MemoryProviderConfigView | null>(null);
  const [policy, setPolicy] = useState<MemoryPolicyView | null>(null);
  const [dreamRuns, setDreamRuns] = useState<MemoryDreamRunView[]>([]);
  const [northStarMetrics, setNorthStarMetrics] =
    useState<MemoryNorthStarMetricsView | null>(null);
  const [crossSpacePrefOptIn, setCrossSpacePrefOptInState] =
    useState<UserCrossSpacePreferenceConfigView | null>(null);
  const [lastRtbfProof, setLastRtbfProof] =
    useState<RightToBeForgottenProofView | null>(null);
  const [mcpServers, setMcpServers] = useState<McpServerSummary[]>([]);
  const [skills, setSkills] = useState<SkillSummary[]>([]);
  const [conflict, setConflict] = useState<MemoryConflictState | null>(null);
  const [versions, setVersions] = useState<Record<string, MemoryVersionView[]>>(
    {},
  );
  const [versionsLoadingId, setVersionsLoadingId] = useState<string | null>(
    null,
  );

  const loadAll = useCallback(
    async (
      targetSpaceId: SpaceId,
      targetKind: MemoryKind | 'all',
      targetTier: 'all' | MemoryTier,
      signal?: AbortSignal,
    ) => {
      setPhase({ kind: 'loading' });
      try {
        const needsSeparateHot =
          targetTier === 'cold_note' || targetKind !== 'all';
        const [
          memoriesRes,
          configRes,
          mcpRes,
          skillsRes,
          hotRes,
          policyRes,
          dreamRunsRes,
          metricsRes,
          optInRes,
        ] = await Promise.all([
          listSpaceMemories(
            targetSpaceId,
            {
              kind: targetKind === 'all' ? undefined : targetKind,
              tier: targetTier === 'all' ? undefined : targetTier,
            },
            signal,
          ),
          getMemoryProviderConfig(targetSpaceId, signal),
          listMcpServers(targetSpaceId, signal).catch(() => []),
          listSkills(targetSpaceId, signal).catch(() => []),
          needsSeparateHot
            ? listSpaceMemories(
                targetSpaceId,
                { tier: 'hot_index', limit: 200 },
                signal,
              ).catch(() => null)
            : Promise.resolve(null),
          getSpaceMemoryPolicy(targetSpaceId, signal).catch(() => null),
          listMemoryDreamRuns(targetSpaceId, 20, signal).catch(() => []),
          getSpaceMemoryNorthStarMetrics(targetSpaceId, signal).catch(
            () => null,
          ),
          getUserCrossSpacePrefOptIn(signal).catch(() => null),
        ]);
        if (signal?.aborted) return;
        setEntries(memoriesRes as MemoryEntryWithStaleView[]);
        setHotTokenUsage(
          hotRes !== null ? sumHotTokens(hotRes) : sumHotTokens(memoriesRes),
        );
        setConfig(configRes);
        setActiveDriver(configRes.active_driver);
        setMcpServers(mcpRes);
        setSkills(skillsRes);
        setPolicy(policyRes);
        setDreamRuns(dreamRunsRes);
        setNorthStarMetrics(metricsRes);
        setCrossSpacePrefOptInState(optInRes);
        setPhase({ kind: 'idle' });
      } catch (err) {
        if (signal?.aborted) return;
        setPhase({ kind: 'error', message: humanizeApiError(err) });
      }
    },
    [],
  );

  // Reset per-space transient state when switching spaces.
  useEffect(() => {
    setRecallHits(null);
    setRecallQuery('');
    setExternalFallbackNotice(null);
    setConflict(null);
    setVersions({});
    setVersionsLoadingId(null);
    setLastRtbfProof(null);
  }, [spaceId]);

  useEffect(() => {
    if (!open) return;
    if (!spaceId) {
      setEntries([]);
      setHotTokenUsage(0);
      setConfig(null);
      setPolicy(null);
      setDreamRuns([]);
      setNorthStarMetrics(null);
      setMcpServers([]);
      setSkills([]);
      setRecallHits(null);
      setRecallQuery('');
      setExternalFallbackNotice(null);
      setConflict(null);
      setVersions({});
      setLastRtbfProof(null);
      setPhase({ kind: 'idle' });
      return;
    }

    const controller = new AbortController();
    void loadAll(spaceId, kindFilter, tierFilter, controller.signal);
    return () => {
      controller.abort();
    };
  }, [kindFilter, loadAll, open, spaceId, tierFilter]);

  const refresh = useCallback(async () => {
    if (!spaceId) return;
    await loadAll(spaceId, kindFilter, tierFilter);
  }, [kindFilter, loadAll, spaceId, tierFilter]);

  const applyUpdatedEntry = useCallback(
    (updated: MemoryEntryWithStaleView) => {
      setEntries((prev) => {
        const prevItem = prev.find((item) => item.id === updated.id);
        const oldHot =
          prevItem && prevItem.tier === 'hot_index'
            ? (prevItem.token_estimate ?? 0)
            : 0;
        const newHot =
          updated.tier === 'hot_index' ? (updated.token_estimate ?? 0) : 0;
        if (prevItem) {
          setHotTokenUsage((cur) => Math.max(0, cur - oldHot + newHot));
        }

        const matchesTier = tierFilter === 'all' || updated.tier === tierFilter;
        const matchesKind = kindFilter === 'all' || updated.kind === kindFilter;
        if (!matchesTier || !matchesKind) {
          return prev.filter((item) => item.id !== updated.id);
        }
        return prev.map((item) => (item.id === updated.id ? updated : item));
      });
      setRecallHits((prev) =>
        prev
          ? prev.map((hit) =>
              hit.entry.id === updated.id ? { ...hit, entry: updated } : hit,
            )
          : null,
      );
    },
    [kindFilter, tierFilter],
  );

  const runRecall = useCallback(
    async (query: string) => {
      if (!spaceId) return;
      const trimmed = query.trim();
      if (!trimmed) {
        setRecallHits(null);
        setRecallQuery('');
        setExternalFallbackNotice(null);
        return;
      }

      setPhase({ kind: 'loading' });
      try {
        const res = await recallSpaceMemory(spaceId, {
          query: trimmed,
          limit: 20,
          kind: kindFilter === 'all' ? undefined : kindFilter,
          include_external_mcp: true,
        });
        setRecallQuery(trimmed);
        setRecallHits(res.hits);
        setActiveDriver(res.active_driver);
        setExternalFallbackNotice(res.external_fallback_notice ?? null);
        setPhase({ kind: 'idle' });
      } catch (err) {
        setPhase({ kind: 'error', message: humanizeApiError(err) });
      }
    },
    [kindFilter, spaceId],
  );

  const clearRecall = useCallback(() => {
    setRecallHits(null);
    setRecallQuery('');
    setExternalFallbackNotice(null);
  }, []);

  const ingest = useCallback(
    async (req: MemoryIngestRequest): Promise<boolean> => {
      if (!spaceId) return false;
      setPhase({ kind: 'saving', action: 'ingest' });
      try {
        const created = (await ingestSpaceMemory(
          spaceId,
          req,
        )) as MemoryEntryWithStaleView;
        if (created.tier === 'hot_index') {
          setHotTokenUsage((cur) => cur + (created.token_estimate ?? 0));
        }
        const matchesTier = tierFilter === 'all' || created.tier === tierFilter;
        const matchesKind = kindFilter === 'all' || created.kind === kindFilter;
        if (matchesTier && matchesKind) {
          setEntries((prev) => [
            created,
            ...prev.filter((item) => item.id !== created.id),
          ]);
        }
        setRecallHits(null);
        setRecallQuery('');
        setExternalFallbackNotice(null);
        setPhase({ kind: 'notice', message: '已记录到当前空间记忆。' });
        return true;
      } catch (err) {
        setPhase({ kind: 'error', message: humanizeApiError(err) });
        return false;
      }
    },
    [kindFilter, spaceId, tierFilter],
  );

  const updateEntry = useCallback(
    async (entryId: string, req: MemoryUpdateRequest): Promise<boolean> => {
      if (!spaceId) return false;
      const existing =
        entries.find((item) => item.id === entryId) ??
        recallHits?.find((hit) => hit.entry.id === entryId)?.entry;
      const payload: MemoryUpdateRequest = {
        ...req,
        expected_rev: req.expected_rev ?? existing?.version_rev,
      };

      setPhase({ kind: 'saving', action: 'update', targetId: entryId });
      try {
        const result = await updateSpaceMemory(spaceId, entryId, payload);
        if (!result.ok) {
          setConflict({
            entryId,
            draft: req,
            body: result.conflict,
          });
          setPhase({ kind: 'idle' });
          return false;
        }
        setConflict((prev) => (prev?.entryId === entryId ? null : prev));
        applyUpdatedEntry(result.entry);
        setPhase({ kind: 'notice', message: '记忆条目已纠偏更新。' });
        return true;
      } catch (err) {
        setPhase({ kind: 'error', message: humanizeApiError(err) });
        return false;
      }
    },
    [applyUpdatedEntry, entries, recallHits, spaceId],
  );

  const dismissConflict = useCallback(() => {
    setConflict((prev) => {
      if (prev) {
        applyUpdatedEntry(prev.body.latest);
      }
      return null;
    });
  }, [applyUpdatedEntry]);

  const forceSaveConflict = useCallback(async (): Promise<boolean> => {
    if (!spaceId || !conflict) return false;
    const { entryId, draft, body } = conflict;
    setPhase({ kind: 'saving', action: 'update', targetId: entryId });
    try {
      const result = await updateSpaceMemory(spaceId, entryId, {
        ...draft,
        expected_rev: body.current_rev,
      });
      if (!result.ok) {
        setConflict({
          entryId,
          draft,
          body: result.conflict,
        });
        setPhase({ kind: 'idle' });
        return false;
      }
      setConflict(null);
      applyUpdatedEntry(result.entry);
      setPhase({ kind: 'notice', message: '已用本地草稿覆盖保存。' });
      return true;
    } catch (err) {
      setPhase({ kind: 'error', message: humanizeApiError(err) });
      return false;
    }
  }, [applyUpdatedEntry, conflict, spaceId]);

  const loadVersions = useCallback(
    async (entryId: string, limit = 30): Promise<void> => {
      if (!spaceId) return;
      setVersionsLoadingId(entryId);
      try {
        const list = await listMemoryVersions(spaceId, entryId, limit);
        setVersions((prev) => ({ ...prev, [entryId]: list }));
      } catch (err) {
        setPhase({ kind: 'error', message: humanizeApiError(err) });
      } finally {
        setVersionsLoadingId((prev) => (prev === entryId ? null : prev));
      }
    },
    [spaceId],
  );

  const restoreVersion = useCallback(
    async (entryId: string, versionRev: number): Promise<boolean> => {
      if (!spaceId) return false;
      setPhase({ kind: 'saving', action: 'restore', targetId: entryId });
      try {
        const restored = await restoreMemoryVersion(
          spaceId,
          entryId,
          versionRev,
        );
        applyUpdatedEntry(restored);
        const refreshed = await listMemoryVersions(spaceId, entryId, 30).catch(
          () => null,
        );
        if (refreshed) {
          setVersions((prev) => ({ ...prev, [entryId]: refreshed }));
        }
        setPhase({
          kind: 'notice',
          message: `已还原至 v${versionRev}（当前 v${restored.version_rev}）。`,
        });
        return true;
      } catch (err) {
        setPhase({ kind: 'error', message: humanizeApiError(err) });
        return false;
      }
    },
    [applyUpdatedEntry, spaceId],
  );

  const forgetEntry = useCallback(
    async (entryId: string): Promise<boolean> => {
      if (!spaceId) return false;
      setPhase({ kind: 'saving', action: 'forget', targetId: entryId });
      try {
        await forgetSpaceMemory(spaceId, entryId);
        setEntries((prev) => {
          const target = prev.find((item) => item.id === entryId);
          if (target && target.tier === 'hot_index') {
            setHotTokenUsage((cur) =>
              Math.max(0, cur - (target.token_estimate ?? 0)),
            );
          }
          return prev.filter((item) => item.id !== entryId);
        });
        setRecallHits((prev) =>
          prev ? prev.filter((hit) => hit.entry.id !== entryId) : null,
        );
        setConflict((prev) => (prev?.entryId === entryId ? null : prev));
        setPhase({ kind: 'notice', message: '已遗忘并写入墓碑。' });
        return true;
      } catch (err) {
        setPhase({ kind: 'error', message: humanizeApiError(err) });
        return false;
      }
    },
    [spaceId],
  );

  const saveConfig = useCallback(
    async (req: UpdateMemoryProviderConfigRequest): Promise<boolean> => {
      if (!spaceId) return false;
      setPhase({ kind: 'saving', action: 'config' });
      try {
        const updated = await updateMemoryProviderConfig(spaceId, req);
        setConfig(updated);
        setActiveDriver(updated.active_driver);
        setPhase({ kind: 'notice', message: '记忆驱动与策略配置已保存。' });
        return true;
      } catch (err) {
        setPhase({ kind: 'error', message: humanizeApiError(err) });
        return false;
      }
    },
    [spaceId],
  );

  const switchPolicyPreset = useCallback(
    async (slug: MemoryPolicyPresetSlug): Promise<boolean> => {
      if (!spaceId) return false;
      setPhase({ kind: 'saving', action: 'policy' });
      try {
        const updated = await updateSpaceMemoryPolicy(spaceId, {
          policy_slug: slug,
        });
        setPolicy(updated);
        setConfig((prev) =>
          prev
            ? {
                ...prev,
                strategy_skill_slug: updated.policy_slug,
                hot_token_cap: updated.hot_token_cap,
              }
            : prev,
        );
        setPhase({
          kind: 'notice',
          message: `已切换空间策略为 ${updated.policy_slug}。`,
        });
        return true;
      } catch (err) {
        setPhase({ kind: 'error', message: humanizeApiError(err) });
        return false;
      }
    },
    [spaceId],
  );

  const undoDreamRun = useCallback(
    async (runId: string): Promise<boolean> => {
      if (!spaceId) return false;
      setPhase({ kind: 'saving', action: 'dream_undo', targetId: runId });
      try {
        const res = await undoMemoryDreamRun(spaceId, runId);
        setDreamRuns((prev) =>
          prev.map((run) =>
            run.id === runId
              ? {
                  ...run,
                  status: 'undone',
                  undo_applied_at: res.undo_applied_at,
                }
              : run,
          ),
        );
        const refreshedEntries = await listSpaceMemories(spaceId, {
          kind: kindFilter === 'all' ? undefined : kindFilter,
          tier: tierFilter === 'all' ? undefined : tierFilter,
        }).catch(() => null);
        if (refreshedEntries) {
          setEntries(refreshedEntries as MemoryEntryWithStaleView[]);
        }
        setPhase({
          kind: 'notice',
          message: `已整轮撤销 Dream 运行（回滚 ${res.reverted_count} 条变更）。`,
        });
        return true;
      } catch (err) {
        setPhase({ kind: 'error', message: humanizeApiError(err) });
        return false;
      }
    },
    [kindFilter, spaceId, tierFilter],
  );

  const decideDreamRun = useCallback(
    async (
      runId: string,
      req: MemoryDreamBatchDecisionRequest,
    ): Promise<boolean> => {
      if (!spaceId) return false;
      setPhase({ kind: 'saving', action: 'dream_decide', targetId: runId });
      try {
        const res = await decideMemoryDreamProposals(spaceId, runId, req);
        setDreamRuns((prev) =>
          prev.map((run) =>
            run.id === runId
              ? {
                  ...run,
                  status: res.status,
                  applied_count: res.approved_count,
                }
              : run,
          ),
        );
        setPhase({
          kind: 'notice',
          message: `已完成审批：合入 ${res.approved_count} 条，拒收 ${res.rejected_count} 条。`,
        });
        return true;
      } catch (err) {
        setPhase({ kind: 'error', message: humanizeApiError(err) });
        return false;
      }
    },
    [spaceId],
  );

  const setCrossSpacePrefOptIn = useCallback(
    async (enabled: boolean): Promise<boolean> => {
      setPhase({ kind: 'saving', action: 'cross_space_opt_in' });
      try {
        const updated = await updateUserCrossSpacePrefOptIn(enabled);
        setCrossSpacePrefOptInState(updated);
        setPhase({
          kind: 'notice',
          message: enabled
            ? '已开启个人偏好跨 Space 注入（仅限 preference 工作习惯）。'
            : '已关闭个人偏好跨 Space 注入。',
        });
        return true;
      } catch (err) {
        setPhase({ kind: 'error', message: humanizeApiError(err) });
        return false;
      }
    },
    [],
  );

  const exportRtbfProof = useCallback(
    async (
      req: RightToBeForgottenExportRequest,
    ): Promise<RightToBeForgottenProofView | null> => {
      if (!spaceId) return null;
      setPhase({ kind: 'saving', action: 'rtbf_export' });
      try {
        const proof = await exportRightToBeForgottenProof(spaceId, req);
        setLastRtbfProof(proof);
        setPhase({
          kind: 'notice',
          message: `已生成被遗忘权审计证明（${proof.proof_id}）。`,
        });
        return proof;
      } catch (err) {
        setPhase({ kind: 'error', message: humanizeApiError(err) });
        return null;
      }
    },
    [spaceId],
  );

  const clearFeedback = useCallback(() => {
    setPhase((prev) =>
      prev.kind === 'error' || prev.kind === 'notice'
        ? { kind: 'idle' }
        : prev,
    );
  }, []);

  const staleCount = countStaleEntries(entries);

  return {
    phase,
    entries,
    staleCount,
    recallHits,
    recallQuery,
    activeDriver,
    externalFallbackNotice,
    kindFilter,
    tierFilter,
    hotTokenUsage,
    config,
    policy,
    dreamRuns,
    northStarMetrics,
    crossSpacePrefOptIn,
    lastRtbfProof,
    mcpServers,
    skills,
    conflict,
    versions,
    versionsLoadingId,
    setKindFilter,
    setTierFilter,
    refresh,
    runRecall,
    clearRecall,
    ingest,
    updateEntry,
    dismissConflict,
    forceSaveConflict,
    loadVersions,
    restoreVersion,
    forgetEntry,
    saveConfig,
    switchPolicyPreset,
    undoDreamRun,
    decideDreamRun,
    setCrossSpacePrefOptIn,
    exportRtbfProof,
    clearFeedback,
  };
}

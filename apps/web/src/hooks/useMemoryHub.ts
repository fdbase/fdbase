import { useCallback, useEffect, useState } from 'react';
import {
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

export type MemoryHubPhase =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | {
      kind: 'saving';
      action: 'ingest' | 'update' | 'forget' | 'restore' | 'config';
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
  entries: MemoryEntryView[];
  recallHits: MemoryRecallHit[] | null;
  recallQuery: string;
  activeDriver: MemoryDriverKind;
  externalFallbackNotice: string | null;
  kindFilter: MemoryKind | 'all';
  tierFilter: 'all' | MemoryTier;
  hotTokenUsage: number;
  config: MemoryProviderConfigView | null;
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

export function useMemoryHub({
  open,
  spaceId,
}: UseMemoryHubOptions): UseMemoryHubResult {
  const [phase, setPhase] = useState<MemoryHubPhase>({ kind: 'idle' });
  const [entries, setEntries] = useState<MemoryEntryView[]>([]);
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
        const [memoriesRes, configRes, mcpRes, skillsRes, hotRes] =
          await Promise.all([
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
          ]);
        if (signal?.aborted) return;
        setEntries(memoriesRes);
        setHotTokenUsage(
          hotRes !== null ? sumHotTokens(hotRes) : sumHotTokens(memoriesRes),
        );
        setConfig(configRes);
        setActiveDriver(configRes.active_driver);
        setMcpServers(mcpRes);
        setSkills(skillsRes);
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
  }, [spaceId]);

  useEffect(() => {
    if (!open) return;
    if (!spaceId) {
      setEntries([]);
      setHotTokenUsage(0);
      setConfig(null);
      setMcpServers([]);
      setSkills([]);
      setRecallHits(null);
      setRecallQuery('');
      setExternalFallbackNotice(null);
      setConflict(null);
      setVersions({});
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
    (updated: MemoryEntryView) => {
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
        const created = await ingestSpaceMemory(spaceId, req);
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

  const clearFeedback = useCallback(() => {
    setPhase((prev) =>
      prev.kind === 'error' || prev.kind === 'notice'
        ? { kind: 'idle' }
        : prev,
    );
  }, []);

  return {
    phase,
    entries,
    recallHits,
    recallQuery,
    activeDriver,
    externalFallbackNotice,
    kindFilter,
    tierFilter,
    hotTokenUsage,
    config,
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
    clearFeedback,
  };
}

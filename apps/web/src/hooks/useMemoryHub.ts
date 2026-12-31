import { useCallback, useEffect, useState } from 'react';
import {
  forgetSpaceMemory,
  getMemoryProviderConfig,
  humanizeApiError,
  ingestSpaceMemory,
  listMcpServers,
  listSkills,
  listSpaceMemories,
  recallSpaceMemory,
  updateMemoryProviderConfig,
  updateSpaceMemory,
} from '../api/client';
import type {
  McpServerSummary,
  MemoryDriverKind,
  MemoryEntryView,
  MemoryIngestRequest,
  MemoryKind,
  MemoryProviderConfigView,
  MemoryRecallHit,
  MemoryUpdateRequest,
  SkillSummary,
  SpaceId,
  UpdateMemoryProviderConfigRequest,
} from '../api/types';

export type MemoryHubPhase =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | {
      kind: 'saving';
      action: 'ingest' | 'update' | 'forget' | 'config';
      targetId?: string;
    }
  | { kind: 'error'; message: string }
  | { kind: 'notice'; message: string };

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
  config: MemoryProviderConfigView | null;
  mcpServers: McpServerSummary[];
  skills: SkillSummary[];
  setKindFilter: (kind: MemoryKind | 'all') => void;
  refresh: () => Promise<void>;
  runRecall: (query: string) => Promise<void>;
  clearRecall: () => void;
  ingest: (req: MemoryIngestRequest) => Promise<boolean>;
  updateEntry: (entryId: string, req: MemoryUpdateRequest) => Promise<boolean>;
  forgetEntry: (entryId: string) => Promise<boolean>;
  saveConfig: (req: UpdateMemoryProviderConfigRequest) => Promise<boolean>;
  clearFeedback: () => void;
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
  const [config, setConfig] = useState<MemoryProviderConfigView | null>(null);
  const [mcpServers, setMcpServers] = useState<McpServerSummary[]>([]);
  const [skills, setSkills] = useState<SkillSummary[]>([]);

  const loadAll = useCallback(
    async (
      targetSpaceId: SpaceId,
      targetKind: MemoryKind | 'all',
      signal?: AbortSignal,
    ) => {
      setPhase({ kind: 'loading' });
      try {
        const [memoriesRes, configRes, mcpRes, skillsRes] = await Promise.all([
          listSpaceMemories(
            targetSpaceId,
            targetKind === 'all' ? undefined : targetKind,
            signal,
          ),
          getMemoryProviderConfig(targetSpaceId, signal),
          listMcpServers(targetSpaceId, signal).catch(() => []),
          listSkills(targetSpaceId, signal).catch(() => []),
        ]);
        if (signal?.aborted) return;
        setEntries(memoriesRes);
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

  // Reset recall state when switching spaces.
  useEffect(() => {
    setRecallHits(null);
    setRecallQuery('');
    setExternalFallbackNotice(null);
  }, [spaceId]);

  useEffect(() => {
    if (!open) return;
    if (!spaceId) {
      setEntries([]);
      setConfig(null);
      setMcpServers([]);
      setSkills([]);
      setRecallHits(null);
      setRecallQuery('');
      setExternalFallbackNotice(null);
      setPhase({ kind: 'idle' });
      return;
    }

    const controller = new AbortController();
    void loadAll(spaceId, kindFilter, controller.signal);
    return () => {
      controller.abort();
    };
  }, [kindFilter, loadAll, open, spaceId]);

  const refresh = useCallback(async () => {
    if (!spaceId) return;
    await loadAll(spaceId, kindFilter);
  }, [kindFilter, loadAll, spaceId]);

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
        setEntries((prev) => [
          created,
          ...prev.filter((item) => item.id !== created.id),
        ]);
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
    [spaceId],
  );

  const updateEntry = useCallback(
    async (entryId: string, req: MemoryUpdateRequest): Promise<boolean> => {
      if (!spaceId) return false;
      setPhase({ kind: 'saving', action: 'update', targetId: entryId });
      try {
        const updated = await updateSpaceMemory(spaceId, entryId, req);
        setEntries((prev) =>
          prev.map((item) => (item.id === updated.id ? updated : item)),
        );
        setRecallHits((prev) =>
          prev
            ? prev.map((hit) =>
                hit.entry.id === updated.id ? { ...hit, entry: updated } : hit,
              )
            : null,
        );
        setPhase({ kind: 'notice', message: '记忆条目已纠偏更新。' });
        return true;
      } catch (err) {
        setPhase({ kind: 'error', message: humanizeApiError(err) });
        return false;
      }
    },
    [spaceId],
  );

  const forgetEntry = useCallback(
    async (entryId: string): Promise<boolean> => {
      if (!spaceId) return false;
      setPhase({ kind: 'saving', action: 'forget', targetId: entryId });
      try {
        await forgetSpaceMemory(spaceId, entryId);
        setEntries((prev) => prev.filter((item) => item.id !== entryId));
        setRecallHits((prev) =>
          prev ? prev.filter((hit) => hit.entry.id !== entryId) : null,
        );
        setPhase({ kind: 'notice', message: '已从当前空间遗忘该条记忆。' });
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
    config,
    mcpServers,
    skills,
    setKindFilter,
    refresh,
    runRecall,
    clearRecall,
    ingest,
    updateEntry,
    forgetEntry,
    saveConfig,
    clearFeedback,
  };
}

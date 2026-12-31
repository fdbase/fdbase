import { useCallback, useEffect, useState } from 'react';
import { humanizeApiError } from '../api/client';
import {
  getRefineryDocument,
  listRefineryDocuments,
  reprocessRefineryDocument,
} from '../api/refinery';
import type { RefineryDocumentDetail, SpaceId } from '../api/types';

export type RefineryPhase =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'refining' }
  | { kind: 'reprocessing' }
  | { kind: 'error'; message: string };

export interface UseRefineryOptions {
  open: boolean;
  spaceId: SpaceId | null;
  sourceUri: string;
  initialChunkIndex?: number;
  onTriggerRefine?: () => Promise<void>;
}

export function useRefinery({
  open,
  spaceId,
  sourceUri,
  initialChunkIndex,
  onTriggerRefine,
}: UseRefineryOptions) {
  const [detail, setDetail] = useState<RefineryDocumentDetail | null>(null);
  const [selectedChunkIndex, setSelectedChunkIndex] = useState<number>(
    initialChunkIndex ?? 0,
  );
  const [phase, setPhase] = useState<RefineryPhase>({ kind: 'idle' });

  const loadDetail = useCallback(
    async (signal?: AbortSignal) => {
      if (!spaceId || !sourceUri) {
        setDetail(null);
        setPhase({ kind: 'idle' });
        return;
      }

      setPhase({ kind: 'loading' });
      try {
        const docs = await listRefineryDocuments(
          { spaceId, sourceUri },
          signal,
        );
        if (signal?.aborted) return;

        if (docs.length === 0) {
          setDetail(null);
          setSelectedChunkIndex(0);
          setPhase({ kind: 'idle' });
          return;
        }

        const latest = docs[0];
        const full = await getRefineryDocument(latest.id, signal);
        if (signal?.aborted) return;

        setDetail(full);
        setSelectedChunkIndex((prev) => {
          const target = initialChunkIndex ?? prev;
          if (full.chunks.length === 0) return 0;
          const exactIdx = full.chunks.findIndex(
            (chunk) => chunk.chunk_index === target,
          );
          if (exactIdx !== -1) return exactIdx;
          return Math.min(Math.max(0, target), full.chunks.length - 1);
        });
        setPhase({ kind: 'idle' });
      } catch (err) {
        if (signal?.aborted) return;
        setPhase({ kind: 'error', message: humanizeApiError(err) });
      }
    },
    [initialChunkIndex, spaceId, sourceUri],
  );

  useEffect(() => {
    if (!open || !spaceId || !sourceUri) return;
    const controller = new AbortController();
    void loadDetail(controller.signal);
    return () => {
      controller.abort();
    };
  }, [loadDetail, open, spaceId, sourceUri]);

  useEffect(() => {
    if (initialChunkIndex !== undefined) {
      setSelectedChunkIndex(initialChunkIndex);
    }
  }, [initialChunkIndex]);

  const handleReprocess = useCallback(async () => {
    if (!detail) return;
    setPhase({ kind: 'reprocessing' });
    try {
      await reprocessRefineryDocument(detail.document.id);
      await loadDetail();
    } catch (err) {
      setPhase({ kind: 'error', message: humanizeApiError(err) });
    }
  }, [detail, loadDetail]);

  const handleTriggerRefine = useCallback(async () => {
    if (!onTriggerRefine) return;
    setPhase({ kind: 'refining' });
    try {
      await onTriggerRefine();
      await loadDetail();
    } catch (err) {
      setPhase({ kind: 'error', message: humanizeApiError(err) });
    }
  }, [loadDetail, onTriggerRefine]);

  const activeChunk =
    detail && detail.chunks.length > 0
      ? (detail.chunks[selectedChunkIndex] ?? detail.chunks[0] ?? null)
      : null;

  return {
    detail,
    chunks: detail?.chunks ?? [],
    activeChunk,
    selectedChunkIndex,
    setSelectedChunkIndex,
    phase,
    refresh: loadDetail,
    handleReprocess,
    handleTriggerRefine,
  };
}

import { useCallback, useEffect, useState } from 'react';
import { humanizeApiError } from '../api/client';
import {
  createCollabComment,
  createCollabThread,
  deleteCollabThread,
  heartbeatCollabPresence,
  listCollabPresence,
  listCollabThreads,
  updateCollabThreadStatus,
} from '../api/collab';
import type {
  CollabPresenceMember,
  CollabThreadId,
  CollabThreadStatus,
  CollabThreadSummary,
  SpaceId,
} from '../api/types';
import { useAppRealtime } from '../state/app-store';

export type CollabStatusFilter = 'all' | CollabThreadStatus;

export type CollabPhase =
  | { kind: 'idle' }
  | { kind: 'loading' }
  | { kind: 'creating' }
  | { kind: 'replying'; threadId: CollabThreadId }
  | { kind: 'updating'; threadId: CollabThreadId }
  | { kind: 'deleting'; threadId: CollabThreadId }
  | { kind: 'error'; message: string };

const PRESENCE_HEARTBEAT_INTERVAL_MS = 30_000;

export interface UseCollabOptions {
  open: boolean;
  spaceId: SpaceId | null;
  targetUri: string;
  cursorLabel?: string;
}

export function useCollab({
  open,
  spaceId,
  targetUri,
  cursorLabel,
}: UseCollabOptions) {
  const { collabEventSeq, lastCollabEvent } = useAppRealtime();

  const [threads, setThreads] = useState<CollabThreadSummary[]>([]);
  const [presence, setPresence] = useState<CollabPresenceMember[]>([]);
  const [statusFilter, setStatusFilter] = useState<CollabStatusFilter>('all');
  const [phase, setPhase] = useState<CollabPhase>({ kind: 'idle' });

  const loadThreads = useCallback(
    async (opts?: { silent?: boolean; signal?: AbortSignal }) => {
      if (!spaceId || !targetUri) {
        setThreads([]);
        return;
      }
      if (!opts?.silent) {
        setPhase({ kind: 'loading' });
      }
      try {
        const list = await listCollabThreads(
          {
            spaceId,
            targetUri,
            status: statusFilter === 'all' ? undefined : statusFilter,
          },
          opts?.signal,
        );
        setThreads(list);
        setPhase((prev) =>
          prev.kind === 'loading' || prev.kind === 'error'
            ? { kind: 'idle' }
            : prev,
        );
      } catch (err) {
        if (opts?.signal?.aborted) return;
        setPhase({ kind: 'error', message: humanizeApiError(err) });
      }
    },
    [spaceId, statusFilter, targetUri],
  );

  const loadPresence = useCallback(
    async (signal?: AbortSignal) => {
      if (!spaceId || !targetUri) {
        setPresence([]);
        return;
      }
      try {
        const members = await listCollabPresence(
          { spaceId, targetUri },
          signal,
        );
        setPresence(members);
      } catch {
        // Presence list is non-critical; preserve existing list on transient errors.
      }
    },
    [spaceId, targetUri],
  );

  // Fetch threads whenever drawer opens, target changes, or status filter changes.
  useEffect(() => {
    if (!open || !spaceId || !targetUri) return;
    const controller = new AbortController();
    void loadThreads({ signal: controller.signal });
    return () => {
      controller.abort();
    };
  }, [loadThreads, open, spaceId, targetUri]);

  // Presence heartbeat on open + every 30s while drawer remains open.
  useEffect(() => {
    if (!open || !spaceId || !targetUri) return;
    const controller = new AbortController();

    const beatAndFetch = async () => {
      try {
        await heartbeatCollabPresence(
          {
            space_id: spaceId,
            target_uri: targetUri,
            cursor_label: cursorLabel ?? null,
          },
          controller.signal,
        );
      } catch {
        // Heartbeat failure should not block reading annotations.
      }
      if (!controller.signal.aborted) {
        await loadPresence(controller.signal);
      }
    };

    void beatAndFetch();
    const timer = window.setInterval(() => {
      void beatAndFetch();
    }, PRESENCE_HEARTBEAT_INTERVAL_MS);

    return () => {
      window.clearInterval(timer);
      controller.abort();
    };
  }, [cursorLabel, loadPresence, open, spaceId, targetUri]);

  // React immediately to realtime SSE collab_activity updates for the same targetUri.
  useEffect(() => {
    if (!open || !spaceId || !targetUri || collabEventSeq === 0) return;
    if (lastCollabEvent && lastCollabEvent.target_uri !== targetUri) return;
    void loadThreads({ silent: true });
    void loadPresence();
  }, [collabEventSeq, lastCollabEvent, loadPresence, loadThreads, open, spaceId, targetUri]);

  const createThread = useCallback(
    async (body: string, quote?: string): Promise<boolean> => {
      const trimmedBody = body.trim();
      if (!spaceId || !targetUri || !trimmedBody) return false;

      setPhase({ kind: 'creating' });
      try {
        const trimmedQuote = quote?.trim();
        const created = await createCollabThread({
          space_id: spaceId,
          target_uri: targetUri,
          anchor: trimmedQuote ? { quote: trimmedQuote } : null,
          body: trimmedBody,
        });
        setThreads((prev) => {
          if (statusFilter === 'resolved') return prev;
          return [created, ...prev.filter((item) => item.id !== created.id)];
        });
        setPhase({ kind: 'idle' });
        return true;
      } catch (err) {
        setPhase({ kind: 'error', message: humanizeApiError(err) });
        return false;
      }
    },
    [spaceId, statusFilter, targetUri],
  );

  const addComment = useCallback(
    async (threadId: CollabThreadId, body: string): Promise<boolean> => {
      const trimmed = body.trim();
      if (!trimmed) return false;

      setPhase({ kind: 'replying', threadId });
      try {
        const comment = await createCollabComment(threadId, { body: trimmed });
        setThreads((prev) =>
          prev.map((thread) =>
            thread.id === threadId
              ? {
                  ...thread,
                  comment_count: thread.comment_count + 1,
                  comments: [...thread.comments, comment],
                  updated_at: comment.updated_at,
                }
              : thread,
          ),
        );
        setPhase({ kind: 'idle' });
        return true;
      } catch (err) {
        setPhase({ kind: 'error', message: humanizeApiError(err) });
        return false;
      }
    },
    [],
  );

  const toggleThreadStatus = useCallback(
    async (thread: CollabThreadSummary): Promise<void> => {
      const nextStatus: CollabThreadStatus =
        thread.status === 'open' ? 'resolved' : 'open';
      setPhase({ kind: 'updating', threadId: thread.id });
      try {
        const updated = await updateCollabThreadStatus(thread.id, {
          status: nextStatus,
        });
        setThreads((prev) => {
          if (statusFilter !== 'all' && updated.status !== statusFilter) {
            return prev.filter((item) => item.id !== updated.id);
          }
          return prev.map((item) => (item.id === updated.id ? updated : item));
        });
        setPhase({ kind: 'idle' });
      } catch (err) {
        setPhase({ kind: 'error', message: humanizeApiError(err) });
      }
    },
    [statusFilter],
  );

  const removeThread = useCallback(async (threadId: CollabThreadId) => {
    setPhase({ kind: 'deleting', threadId });
    try {
      await deleteCollabThread(threadId);
      setThreads((prev) => prev.filter((item) => item.id !== threadId));
      setPhase({ kind: 'idle' });
    } catch (err) {
      setPhase({ kind: 'error', message: humanizeApiError(err) });
    }
  }, []);

  const clearError = useCallback(() => {
    setPhase((prev) => (prev.kind === 'error' ? { kind: 'idle' } : prev));
  }, []);

  return {
    threads,
    presence,
    statusFilter,
    setStatusFilter,
    phase,
    refresh: loadThreads,
    createThread,
    addComment,
    toggleThreadStatus,
    removeThread,
    clearError,
  };
}

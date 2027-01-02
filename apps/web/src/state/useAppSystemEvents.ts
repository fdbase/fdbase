import {
  useEffect,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react';
import { apiClient, subscribeSystemEvents } from '../api/client';
import type {
  ApprovalSummary,
  AttentionDot,
  ConversationSummary,
  PluginSummary,
  SpaceId,
  SystemEvent,
  UpdateCheckResponse,
  UpdaterLifecycleEvent,
} from '../api/types';
import type { BootState } from './app-store-contexts';
import {
  applyUpdaterEventToCheck,
  emitUpdaterLifecycleEvent,
} from './updaterLiveBus';

export function upsertById<T extends { id: string }>(list: T[], item: T): T[] {
  const idx = list.findIndex((existing) => existing.id === item.id);
  if (idx === -1) return [item, ...list];
  const next = list.slice();
  next[idx] = item;
  return next;
}

export function sortConversationsByUpdated(
  list: ConversationSummary[],
): ConversationSummary[] {
  return list.slice().sort((a, b) => {
    const aTime = Date.parse(a.last_message_at ?? a.updated_at);
    const bTime = Date.parse(b.last_message_at ?? b.updated_at);
    return bTime - aTime;
  });
}

export interface UseAppSystemEventsParams {
  bootState: BootState;
  token: string | null;
  versionLabel: string | undefined;
  lastEventRevRef: MutableRefObject<number>;
  activeSpaceIdRef: MutableRefObject<SpaceId | null>;
  setApprovals: Dispatch<SetStateAction<ApprovalSummary[]>>;
  setConversations: Dispatch<SetStateAction<ConversationSummary[]>>;
  setAttentionDots: Dispatch<SetStateAction<Record<string, AttentionDot>>>;
  setResyncEpoch: Dispatch<SetStateAction<number>>;
  recordUpdaterEvent: (event: UpdaterLifecycleEvent) => void;
  setPlugins: Dispatch<SetStateAction<PluginSummary[]>>;
  setUpdateCheck: Dispatch<SetStateAction<UpdateCheckResponse | null>>;
  refreshAll: () => Promise<void>;
  refreshSpaces: () => Promise<void>;
  refreshUpdates: () => Promise<void>;
}

/**
 * Subscribes to realtime SSE system events while authenticated and dispatches
 * updates strictly to the affected domain state slice.
 */
export function useAppSystemEvents({
  bootState,
  token,
  versionLabel,
  lastEventRevRef,
  activeSpaceIdRef,
  setApprovals,
  setConversations,
  setAttentionDots,
  setResyncEpoch,
  recordUpdaterEvent,
  setPlugins,
  setUpdateCheck,
  refreshAll,
  refreshSpaces,
  refreshUpdates,
}: UseAppSystemEventsParams): void {
  useEffect(() => {
    if (bootState !== 'ready' || !token) return;

    const updateAttentionDot = (
      resourceId: string,
      dot?: AttentionDot,
    ): void => {
      if (dot === undefined) return;
      setAttentionDots((prev) => {
        if (dot === 'none') {
          if (!(resourceId in prev)) return prev;
          const next = { ...prev };
          delete next[resourceId];
          return next;
        }
        if (prev[resourceId] === dot) return prev;
        return { ...prev, [resourceId]: dot };
      });
    };

    const clearAttentionDot = (resourceId: string): void => {
      setAttentionDots((prev) => {
        if (!(resourceId in prev)) return prev;
        const next = { ...prev };
        delete next[resourceId];
        return next;
      });
    };

    const handleSystemEvent = (ev: SystemEvent) => {
      switch (ev.type) {
        case 'approval_created':
        case 'approval_decided':
          setApprovals((prev) => upsertById(prev, ev.approval));
          updateAttentionDot(ev.approval.id, ev.attention_dot);
          break;
        case 'conversation_updated':
          setConversations((prev) =>
            sortConversationsByUpdated(upsertById(prev, ev.conversation)),
          );
          updateAttentionDot(ev.conversation.id, ev.attention_dot);
          break;
        case 'removed':
          clearAttentionDot(ev.resource_id);
          if (ev.resource_kind === 'conversation') {
            setConversations((prev) =>
              prev.filter((item) => item.id !== ev.resource_id),
            );
          } else if (ev.resource_kind === 'approval') {
            setApprovals((prev) =>
              prev.filter((item) => item.id !== ev.resource_id),
            );
          } else if (ev.resource_kind === 'space') {
            void refreshSpaces();
          }
          break;
        case 'resync_required':
          lastEventRevRef.current = Math.max(
            lastEventRevRef.current,
            ev.current_rev,
          );
          setResyncEpoch((prev) => prev + 1);
          void Promise.all([
            refreshAll(),
            apiClient
              .listPlugins(activeSpaceIdRef.current ?? undefined)
              .then((res) => setPlugins(res.plugins))
              .catch(() => {}),
          ]);
          break;
        case 'update_available':
          setUpdateCheck((prev) => ({
            current_version: prev?.current_version ?? versionLabel ?? '1.0.0',
            latest_version: ev.version,
            update_available: true,
            status: 'available',
            notes_md: prev?.notes_md ?? '',
            channel: prev?.channel ?? 'stable',
            published_at: prev?.published_at ?? null,
            checked_at: prev?.checked_at ?? null,
            source_url: prev?.source_url ?? null,
            message: prev?.message ?? null,
            deployment_mode: prev?.deployment_mode,
          }));
          void refreshUpdates();
          break;
        case 'updater.available':
        case 'updater.downloading':
        case 'updater.verified':
        case 'updater.completed':
        case 'updater.rolled_back':
        case 'updater.failed': {
          recordUpdaterEvent(ev);
          setUpdateCheck((prev) =>
            applyUpdaterEventToCheck(prev, ev, versionLabel),
          );
          emitUpdaterLifecycleEvent(ev);
          if (
            ev.type === 'updater.available' ||
            ev.type === 'updater.completed' ||
            ev.type === 'updater.rolled_back' ||
            ev.type === 'updater.failed'
          ) {
            void refreshUpdates();
          }
          break;
        }
        case 'heartbeat':
          break;
      }
    };

    return subscribeSystemEvents(token, handleSystemEvent, {
      initialRev: lastEventRevRef.current,
      onRev: (rev) => {
        lastEventRevRef.current = Math.max(lastEventRevRef.current, rev);
      },
    });
  }, [
    activeSpaceIdRef,
    bootState,
    lastEventRevRef,
    recordUpdaterEvent,
    refreshAll,
    refreshSpaces,
    refreshUpdates,
    setApprovals,
    setAttentionDots,
    setConversations,
    setPlugins,
    setResyncEpoch,
    setUpdateCheck,
    token,
    versionLabel,
  ]);
}

import { useEffect, useState } from 'react';
import { listCalendarEvents } from '../../api/calendar';
import { getUnifiedExtensionCatalog } from '../../api/client';
import {
  globalSearch,
  listKbDocuments,
  listTables,
} from '../../api/endpoints';
import { listMeetings } from '../../api/meetings';
import type { ConversationSummary, Role, SpaceId } from '../../api/types';
import { filterExtensionsForRole } from '../../plugins/slotRegistry';
import type { UnifiedExtensionEntry } from '../../plugins/types';
import { classifySearchHit } from '../commandPaletteHelpers';
import type { NavSection } from '../NavRail';
import {
  isSidePaneKindAvailable,
  type SidePaneAvailabilityContext,
} from './sidePaneRegistry';
import type { SidePaneTabDescriptor, SidePaneTabKind } from './sidePaneTypes';

export interface LauncherSearchHit {
  readonly id: string;
  readonly kind: SidePaneTabKind;
  readonly title: string;
  readonly subtitle: string;
  readonly descriptor: SidePaneTabDescriptor;
}

export interface LauncherRecommendation {
  readonly id: string;
  readonly kind: SidePaneTabKind;
  readonly title: string;
  readonly meta: string;
  readonly descriptor: SidePaneTabDescriptor;
}

function isUrlOrFdbUri(raw: string): boolean {
  const trimmed = raw.trim();
  return (
    trimmed.startsWith('fdb://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('http://')
  );
}

function sameItemIds<T extends { readonly id: string }>(
  a: readonly T[],
  b: readonly T[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].id !== b[i].id) return false;
  }
  return true;
}

export interface UseSidePaneLauncherDataOptions {
  readonly query: string;
  readonly activeSpaceId: SpaceId | null;
  readonly activeSection: NavSection;
  readonly userRole: Role | undefined;
  readonly conversations: readonly ConversationSummary[];
  readonly availabilityCtx: SidePaneAvailabilityContext;
}

export function useSidePaneLauncherData({
  query,
  activeSpaceId,
  activeSection,
  userRole,
  conversations,
  availabilityCtx,
}: UseSidePaneLauncherDataOptions) {
  const [searchHits, setSearchHits] = useState<readonly LauncherSearchHit[]>([]);
  const [installedExtensions, setInstalledExtensions] = useState<
    readonly UnifiedExtensionEntry[]
  >([]);
  const [recommendations, setRecommendations] = useState<
    readonly LauncherRecommendation[]
  >([]);

  // Load installed enabled extensions for the `...` overflow menu (zero store ads)
  useEffect(() => {
    const controller = new AbortController();
    const isAdmin = userRole === 'owner' || userRole === 'admin';
    getUnifiedExtensionCatalog(activeSpaceId ?? undefined, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        const entries = Array.isArray(res?.entries) ? res.entries : [];
        setInstalledExtensions(filterExtensionsForRole(entries, isAdmin));
      })
      .catch(() => {
        if (!controller.signal.aborted) setInstalledExtensions([]);
      });
    return () => controller.abort();
  }, [activeSpaceId, userRole]);

  const runningWorker =
    activeSection === 'chat' && activeSpaceId
      ? conversations.find(
          (c) =>
            c.space_id === activeSpaceId &&
            c.conversation_kind === 'worker' &&
            c.worker_status === 'running',
        ) ?? null
      : null;
  const runningWorkerId = runningWorker?.id ?? null;
  const runningWorkerTitle = runningWorker?.title || '运行中的子对话';

  // Load 2-4 real live contextual recommendations (hidden completely when empty)
  useEffect(() => {
    if (!activeSpaceId) {
      setRecommendations((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const controller = new AbortController();
    const tasks: Promise<LauncherRecommendation | null>[] = [];

    if (isSidePaneKindAvailable('calendar_event', availabilityCtx)) {
      const nowIso = new Date().toISOString();
      const weekEndIso = new Date(Date.now() + 7 * 86400_000).toISOString();
      tasks.push(
        listCalendarEvents(
          { spaceId: activeSpaceId, start: nowIso, end: weekEndIso },
          controller.signal,
        )
          .then((events): LauncherRecommendation | null => {
            const nextEvent = events[0];
            if (!nextEvent) return null;
            return {
              id: `rec-cal-${nextEvent.id}`,
              kind: 'calendar_event',
              title: nextEvent.title,
              meta: '下一场日程',
              descriptor: {
                kind: 'calendar_event',
                title: nextEvent.title,
                uri: `fdb://${activeSpaceId}/calendar/${nextEvent.id}`,
                payload: { eventId: nextEvent.id },
                replaceActiveNewTab: true,
              },
            };
          })
          .catch(() => null),
      );
    }

    if (isSidePaneKindAvailable('workspace_doc', availabilityCtx)) {
      tasks.push(
        listKbDocuments(activeSpaceId, undefined, controller.signal)
          .then((docs): LauncherRecommendation | null => {
            const recentDoc = docs[0];
            if (!recentDoc) return null;
            return {
              id: `rec-doc-${recentDoc.id}`,
              kind: 'workspace_doc',
              title: recentDoc.title,
              meta: '最近文档',
              descriptor: {
                kind: 'workspace_doc',
                title: recentDoc.title,
                uri: `fdb://${activeSpaceId}/kb/${recentDoc.id}`,
                payload: { documentId: recentDoc.id },
                replaceActiveNewTab: true,
              },
            };
          })
          .catch(() => null),
      );
    }

    if (isSidePaneKindAvailable('workspace_table', availabilityCtx)) {
      tasks.push(
        listTables(activeSpaceId, controller.signal)
          .then((tables): LauncherRecommendation | null => {
            const recentTable = tables[0];
            if (!recentTable) return null;
            return {
              id: `rec-table-${recentTable.id}`,
              kind: 'workspace_table',
              title: recentTable.name,
              meta: '空间多维表',
              descriptor: {
                kind: 'workspace_table',
                title: recentTable.name,
                uri: `fdb://${activeSpaceId}/tables/${recentTable.id}`,
                payload: { tableId: recentTable.id },
                replaceActiveNewTab: true,
              },
            };
          })
          .catch(() => null),
      );
    }

    Promise.all(tasks).then((resolved) => {
      if (controller.signal.aborted) return;
      const live: LauncherRecommendation[] = resolved.filter(
        (item): item is LauncherRecommendation => item !== null,
      );

      if (
        runningWorkerId &&
        isSidePaneKindAvailable('agent_chat', availabilityCtx)
      ) {
        live.unshift({
          id: `rec-worker-${runningWorkerId}`,
          kind: 'agent_chat',
          title: runningWorkerTitle,
          meta: '后台子对话',
          descriptor: {
            kind: 'agent_chat',
            title: runningWorkerTitle,
            uri: `fdb://${activeSpaceId}/chat/${runningWorkerId}`,
            scope: 'session',
            payload: { conversationId: runningWorkerId, isWorker: true },
            replaceActiveNewTab: true,
          },
        });
      }

      const next = live.slice(0, 4);
      setRecommendations((prev) => (sameItemIds(prev, next) ? prev : next));
    });

    return () => controller.abort();
  }, [activeSpaceId, availabilityCtx, runningWorkerId, runningWorkerTitle]);

  // Unified search across enabled Space resources
  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setSearchHits((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    if (isUrlOrFdbUri(trimmed)) {
      setSearchHits([
        {
          id: `url:${trimmed}`,
          kind: 'plugin_view',
          title: trimmed,
          subtitle: trimmed.startsWith('fdb://')
            ? '打开 FDBase 资源链接'
            : '在副屏打开 URL',
          descriptor: {
            kind: 'plugin_view',
            title: trimmed,
            uri: trimmed,
            payload: { url: trimmed },
            replaceActiveNewTab: true,
          },
        },
      ]);
      return;
    }

    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const spaceId = activeSpaceId ?? undefined;
      const promises: Promise<LauncherSearchHit[]>[] = [];

      promises.push(
        globalSearch(trimmed, spaceId, 8, controller.signal)
          .then((res) => {
            const hits: LauncherSearchHit[] = [];
            for (const hit of res.hits ?? []) {
              const group = classifySearchHit(hit);
              if (
                group === 'calendar' &&
                isSidePaneKindAvailable('calendar_event', availabilityCtx)
              ) {
                hits.push({
                  id: `cal:${hit.id}`,
                  kind: 'calendar_event',
                  title: hit.title,
                  subtitle: '日程',
                  descriptor: {
                    kind: 'calendar_event',
                    title: hit.title,
                    uri: hit.uri || `fdb://${hit.space_id}/calendar/${hit.id}`,
                    payload: { eventId: hit.id },
                    replaceActiveNewTab: true,
                  },
                });
              } else if (
                group === 'documents' &&
                isSidePaneKindAvailable('workspace_doc', availabilityCtx)
              ) {
                hits.push({
                  id: `doc:${hit.id}`,
                  kind: 'workspace_doc',
                  title: hit.title,
                  subtitle: '文档',
                  descriptor: {
                    kind: 'workspace_doc',
                    title: hit.title,
                    uri: hit.uri || `fdb://${hit.space_id}/kb/${hit.id}`,
                    payload: { documentId: hit.id },
                    replaceActiveNewTab: true,
                  },
                });
              } else if (
                group === 'tables' &&
                isSidePaneKindAvailable('workspace_table', availabilityCtx)
              ) {
                hits.push({
                  id: `table:${hit.id}`,
                  kind: 'workspace_table',
                  title: hit.title,
                  subtitle: '多维表格',
                  descriptor: {
                    kind: 'workspace_table',
                    title: hit.title,
                    uri: hit.uri || `fdb://${hit.space_id}/tables/${hit.id}`,
                    payload: { tableId: hit.id },
                    replaceActiveNewTab: true,
                  },
                });
              } else if (
                group === 'conversations' &&
                isSidePaneKindAvailable('agent_chat', availabilityCtx)
              ) {
                hits.push({
                  id: `conv:${hit.id}`,
                  kind: 'agent_chat',
                  title: hit.title,
                  subtitle: '对话',
                  descriptor: {
                    kind: 'agent_chat',
                    title: hit.title,
                    uri: hit.uri || `fdb://${hit.space_id}/chat/${hit.id}`,
                    payload: { conversationId: hit.id },
                    replaceActiveNewTab: true,
                  },
                });
              }
            }
            return hits;
          })
          .catch(() => []),
      );

      if (spaceId && isSidePaneKindAvailable('meeting', availabilityCtx)) {
        promises.push(
          listMeetings({ spaceId, q: trimmed }, controller.signal)
            .then((meetings) =>
              meetings.slice(0, 3).map((m) => ({
                id: `meet:${m.id}`,
                kind: 'meeting' as const,
                title: m.title,
                subtitle: '会议纪要',
                descriptor: {
                  kind: 'meeting' as const,
                  title: m.title,
                  uri: `fdb://${m.space_id}/meetings/${m.id}`,
                  payload: { meetingId: m.id },
                  replaceActiveNewTab: true,
                },
              })),
            )
            .catch(() => []),
        );
      }

      Promise.all(promises).then((groups) => {
        if (controller.signal.aborted) return;
        setSearchHits(groups.flat().slice(0, 10));
      });
    }, 140);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [activeSpaceId, availabilityCtx, query]);

  return { searchHits, installedExtensions, recommendations };
}

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getStoredToken, subscribeSystemEvents } from '../api/client';
import type { SpaceId } from '../api/types';
import {
  INITIAL_BOTS_REALTIME_STATE,
  clearTargetAttentionDots,
  reduceBotsRealtimeEvent,
  type BotsRealtimeState,
} from './botsRealtimeReducer';

export type {
  BotAttentionDot,
  BotStreamingDraft,
  BotsRealtimeReduceContext,
  BotsRealtimeReduceResult,
  BotsRealtimeState,
} from './botsRealtimeReducer';

export interface UseBotsRealtimeOptions {
  readonly spaceId: SpaceId | null;
  readonly activeThreadId: string | null;
  readonly onRefreshThread: (threadId: string) => void;
  readonly onRefreshThreads: () => void;
}

export function useBotsRealtime({
  spaceId,
  activeThreadId,
  onRefreshThread,
  onRefreshThreads,
}: UseBotsRealtimeOptions) {
  const [state, setState] = useState<BotsRealtimeState>(INITIAL_BOTS_REALTIME_STATE);
  const activeThreadRef = useRef<string | null>(activeThreadId);
  const refreshThreadRef = useRef(onRefreshThread);
  const refreshThreadsRef = useRef(onRefreshThreads);

  activeThreadRef.current = activeThreadId;
  refreshThreadRef.current = onRefreshThread;
  refreshThreadsRef.current = onRefreshThreads;

  useEffect(() => {
    setState(INITIAL_BOTS_REALTIME_STATE);
    if (!spaceId) return;
    const token = getStoredToken();
    if (!token) return;

    return subscribeSystemEvents(
      token,
      (ev) => {
        let pendingThreadRefresh: string | undefined;
        let pendingThreadsRefresh = false;
        setState((prev) => {
          const reduced = reduceBotsRealtimeEvent(prev, ev, {
            spaceId,
            activeThreadId: activeThreadRef.current,
          });
          pendingThreadRefresh = reduced.shouldRefreshThreadId;
          pendingThreadsRefresh = Boolean(reduced.shouldRefreshThreads);
          return reduced.state;
        });
        if (pendingThreadRefresh) refreshThreadRef.current(pendingThreadRefresh);
        if (pendingThreadsRefresh) refreshThreadsRef.current();
      },
      { spaceId },
    );
  }, [spaceId]);

  const clearTargetDots = useCallback(
    (target: {
      readonly botId?: string | null;
      readonly threadId?: string | null;
      readonly includePendingApproval?: boolean;
    }) => {
      setState((prev) => clearTargetAttentionDots(prev, target));
    },
    [],
  );

  const activeDrafts = useMemo(() => {
    if (!activeThreadId) return [];
    return Object.values(state.draftsByKey)
      .filter((d) => d.threadId === activeThreadId)
      .sort((a, b) => a.updatedAt - b.updatedAt);
  }, [state.draftsByKey, activeThreadId]);

  return {
    activeDrafts,
    dotByBotId: state.dotByBotId,
    dotByThreadId: state.dotByThreadId,
    clearTargetDots,
  };
}

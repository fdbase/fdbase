import { useCallback, useState } from 'react';
import type { UpdaterLifecycleEvent } from '../api/types';
import {
  formatUpdaterLifecycleNotice,
  type UpdaterLiveNotice,
} from './updaterLiveBus';

export interface UpdaterLiveStateController {
  updaterEventEpoch: number;
  latestUpdaterEvent: UpdaterLifecycleEvent | null;
  updaterNotice: UpdaterLiveNotice | null;
  recordUpdaterEvent: (event: UpdaterLifecycleEvent) => void;
  dismissUpdaterNotice: () => void;
  resetUpdaterLiveState: () => void;
}

/**
 * Isolated state slice for ADR-0010 live `updater.*` SSE events & toast notices.
 */
export function useUpdaterLiveState(): UpdaterLiveStateController {
  const [updaterEventEpoch, setUpdaterEventEpoch] = useState<number>(0);
  const [latestUpdaterEvent, setLatestUpdaterEvent] =
    useState<UpdaterLifecycleEvent | null>(null);
  const [updaterNotice, setUpdaterNotice] = useState<UpdaterLiveNotice | null>(
    null,
  );

  const recordUpdaterEvent = useCallback((event: UpdaterLifecycleEvent) => {
    setUpdaterEventEpoch((prev) => {
      const nextEpoch = prev + 1;
      setUpdaterNotice(formatUpdaterLifecycleNotice(event, nextEpoch));
      return nextEpoch;
    });
    setLatestUpdaterEvent(event);
  }, []);

  const dismissUpdaterNotice = useCallback(() => {
    setUpdaterNotice(null);
  }, []);

  const resetUpdaterLiveState = useCallback(() => {
    setUpdaterEventEpoch(0);
    setLatestUpdaterEvent(null);
    setUpdaterNotice(null);
  }, []);

  return {
    updaterEventEpoch,
    latestUpdaterEvent,
    updaterNotice,
    recordUpdaterEvent,
    dismissUpdaterNotice,
    resetUpdaterLiveState,
  };
}

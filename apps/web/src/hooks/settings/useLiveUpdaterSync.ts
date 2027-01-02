import { useEffect, type Dispatch, type SetStateAction } from 'react';
import { getUpdateProgress, listUpdateReleases } from '../../api/endpoints';
import type {
  SignedReleaseManifest,
  UpdateProgressSnapshot,
} from '../../api/types';
import {
  applyUpdaterEventToProgress,
  formatUpdaterFeedbackFromEvent,
  subscribeUpdaterLifecycleEvents,
} from '../../state/updaterLiveBus';
import type { BackupUpdaterFeedback } from './backupUpdaterTypes';

/**
 * Keeps Settings → General Updater progress, release cache, and status banner
 * synchronized when live ADR-0010 `updater.*` events arrive over SSE.
 */
export function useLiveUpdaterSync(
  setProgress: Dispatch<SetStateAction<UpdateProgressSnapshot | null>>,
  setReleases: Dispatch<SetStateAction<SignedReleaseManifest[]>>,
  setFeedback: Dispatch<SetStateAction<BackupUpdaterFeedback>>,
): void {
  useEffect(() => {
    let activeController: AbortController | null = null;
    const unsubscribe = subscribeUpdaterLifecycleEvents((event) => {
      setProgress((prev) => applyUpdaterEventToProgress(prev, event));
      const nextFeedback = formatUpdaterFeedbackFromEvent(event);
      if (nextFeedback) {
        setFeedback(nextFeedback);
      }
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      void Promise.all([
        getUpdateProgress(controller.signal).catch(() => null),
        listUpdateReleases(10, controller.signal).catch(() => null),
      ]).then(([prog, rels]) => {
        if (controller.signal.aborted) return;
        if (prog) setProgress(prog);
        if (rels) setReleases(rels);
      });
    });
    return () => {
      unsubscribe();
      activeController?.abort();
    };
  }, [setFeedback, setProgress, setReleases]);
}

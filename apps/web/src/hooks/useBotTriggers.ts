import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  createBotTrigger,
  deleteBotTrigger,
  listBotTriggerRuns,
  listBotTriggers,
  runBotTrigger,
  updateBotTrigger,
  type BotTrigger,
  type BotTriggerRun,
  type CreateBotTriggerRequest,
  type RunBotTriggerResponse,
} from '../api/bots';
import { humanizeApiError } from '../api/client';
import type { SpaceId } from '../api/types';

export interface UseBotTriggersOptions {
  readonly spaceId: SpaceId | null;
  readonly onError: (message: string | null) => void;
  readonly onPostedMessages?: (res: RunBotTriggerResponse) => void;
}

export function useBotTriggers({
  spaceId,
  onError,
  onPostedMessages,
}: UseBotTriggersOptions) {
  const [triggers, setTriggers] = useState<readonly BotTrigger[]>([]);
  const [runsByTriggerId, setRunsByTriggerId] = useState<
    Readonly<Record<string, readonly BotTriggerRun[]>>
  >({});
  const [loadingRunsId, setLoadingRunsId] = useState<string | null>(null);
  const [runningTriggerId, setRunningTriggerId] = useState<string | null>(null);
  const [savingTrigger, setSavingTrigger] = useState(false);
  const [triggerError, setTriggerError] = useState<string | null>(null);

  useEffect(() => {
    if (!spaceId) {
      setTriggers([]);
      setRunsByTriggerId({});
      return;
    }
    let cancelled = false;
    void listBotTriggers(spaceId)
      .then((list) => {
        if (!cancelled) setTriggers(list);
      })
      .catch(() => {
        if (!cancelled) setTriggers([]);
      });
    return () => {
      cancelled = true;
    };
  }, [spaceId]);

  const onDutyBotIds = useMemo(() => {
    const ids = new Set<string>();
    for (const trig of triggers) {
      if (trig.enabled && (trig.kind === 'cron' || trig.kind === 'event')) {
        ids.add(trig.bot_id);
      }
    }
    return ids;
  }, [triggers]);

  const handleCreateTrigger = useCallback(
    async (botId: string, req: CreateBotTriggerRequest): Promise<boolean> => {
      if (!spaceId) return false;
      setSavingTrigger(true);
      setTriggerError(null);
      onError(null);
      try {
        const created = await createBotTrigger(spaceId, botId, req);
        setTriggers((prev) => [created, ...prev]);
        return true;
      } catch (err) {
        const msg = humanizeApiError(err);
        setTriggerError(msg);
        onError(msg);
        return false;
      } finally {
        setSavingTrigger(false);
      }
    },
    [spaceId, onError],
  );

  const handleToggleTrigger = useCallback(
    async (triggerId: string, enabled: boolean): Promise<void> => {
      if (!spaceId) return;
      setSavingTrigger(true);
      onError(null);
      try {
        const updated = await updateBotTrigger(spaceId, triggerId, { enabled });
        setTriggers((prev) => prev.map((t) => (t.id === updated.id ? updated : t)));
      } catch (err) {
        onError(humanizeApiError(err));
      } finally {
        setSavingTrigger(false);
      }
    },
    [spaceId, onError],
  );

  const handleDeleteTrigger = useCallback(
    async (triggerId: string): Promise<void> => {
      if (!spaceId) return;
      setSavingTrigger(true);
      onError(null);
      try {
        await deleteBotTrigger(spaceId, triggerId);
        setTriggers((prev) => prev.filter((t) => t.id !== triggerId));
      } catch (err) {
        onError(humanizeApiError(err));
      } finally {
        setSavingTrigger(false);
      }
    },
    [spaceId, onError],
  );

  const handleLoadRuns = useCallback(
    async (triggerId: string): Promise<void> => {
      if (!spaceId) return;
      setLoadingRunsId(triggerId);
      try {
        const runs = await listBotTriggerRuns(spaceId, triggerId, 10);
        setRunsByTriggerId((prev) => ({ ...prev, [triggerId]: runs }));
      } catch (err) {
        onError(humanizeApiError(err));
      } finally {
        setLoadingRunsId((prev) => (prev === triggerId ? null : prev));
      }
    },
    [spaceId, onError],
  );

  const handleRunTrigger = useCallback(
    async (triggerId: string): Promise<RunBotTriggerResponse | null> => {
      if (!spaceId) return null;
      setRunningTriggerId(triggerId);
      onError(null);
      try {
        const res = await runBotTrigger(spaceId, triggerId);
        setTriggers((prev) =>
          prev.map((t) => (t.id === res.trigger.id ? res.trigger : t)),
        );
        setRunsByTriggerId((prev) => ({
          ...prev,
          [triggerId]: [res.run, ...(prev[triggerId] ?? []).filter((r) => r.id !== res.run.id)],
        }));
        onPostedMessages?.(res);
        return res;
      } catch (err) {
        onError(humanizeApiError(err));
        return null;
      } finally {
        setRunningTriggerId((prev) => (prev === triggerId ? null : prev));
      }
    },
    [spaceId, onError, onPostedMessages],
  );

  return {
    triggers,
    runsByTriggerId,
    loadingRunsId,
    runningTriggerId,
    savingTrigger,
    triggerError,
    clearTriggerError: () => setTriggerError(null),
    onDutyBotIds,
    handleCreateTrigger,
    handleToggleTrigger,
    handleDeleteTrigger,
    handleLoadRuns,
    handleRunTrigger,
  };
}

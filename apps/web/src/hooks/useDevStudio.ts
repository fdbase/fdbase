import { useCallback, useEffect, useState } from 'react';
import { humanizeApiError } from '../api/client';
import {
  createChannelBinding,
  createConnector,
  listChannelBindings,
  listChannelCards,
  listConnectors,
  listDevStudioProbes,
  listFitoutInstalls,
  runDevStudioProbe,
  type ChannelBindingSummary,
  type ChannelImCardSummary,
  type ConnectorSummary,
  type CreateChannelBindingRequest,
  type CreateConnectorRequest,
  type DevStudioProbeSummary,
  type FitoutInstallSummary,
  type RunDevStudioProbeRequest,
} from '../api/devstudio';
import type { SpaceId } from '../api/types';

export type DevStudioPhase = 'idle' | 'loading' | 'running' | 'saving';

export function useDevStudio(activeSpaceId: SpaceId | null) {
  const [connectors, setConnectors] = useState<ConnectorSummary[]>([]);
  const [bindings, setBindings] = useState<ChannelBindingSummary[]>([]);
  const [cards, setCards] = useState<ChannelImCardSummary[]>([]);
  const [probes, setProbes] = useState<DevStudioProbeSummary[]>([]);
  const [fitoutInstalls, setFitoutInstalls] = useState<FitoutInstallSummary[]>(
    [],
  );
  const [phase, setPhase] = useState<DevStudioPhase>('idle');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    setError(null);
    setNotice(null);
  }, [activeSpaceId]);

  const loadAll = useCallback(
    async (signal?: AbortSignal): Promise<void> => {
      if (!activeSpaceId) {
        setConnectors([]);
        setBindings([]);
        setCards([]);
        setProbes([]);
        setFitoutInstalls([]);
        return;
      }

      setPhase('loading');
      setError(null);
      try {
        const [
          nextConnectors,
          nextBindings,
          nextCards,
          nextProbes,
          nextInstalls,
        ] = await Promise.all([
          listConnectors(activeSpaceId, signal),
          listChannelBindings(activeSpaceId, signal),
          listChannelCards(activeSpaceId, undefined, signal),
          listDevStudioProbes(activeSpaceId, signal),
          listFitoutInstalls(activeSpaceId, signal),
        ]);
        if (signal?.aborted) return;
        setConnectors(nextConnectors);
        setBindings(nextBindings);
        setCards(nextCards);
        setProbes(nextProbes);
        setFitoutInstalls(nextInstalls);
      } catch (err) {
        if (signal?.aborted) return;
        setError(humanizeApiError(err));
      } finally {
        if (!signal?.aborted) {
          setPhase('idle');
        }
      }
    },
    [activeSpaceId],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadAll(controller.signal);
    return () => controller.abort();
  }, [loadAll]);

  const refresh = useCallback(async () => {
    await loadAll();
  }, [loadAll]);

  const handleCreateConnector = useCallback(
    async (req: CreateConnectorRequest): Promise<ConnectorSummary> => {
      setPhase('saving');
      setError(null);
      setNotice(null);
      try {
        const created = await createConnector(req);
        setConnectors((prev) => [created, ...prev]);
        setNotice(`已创建连接器「${created.name}」。`);
        return created;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [],
  );

  const handleCreateBinding = useCallback(
    async (
      req: CreateChannelBindingRequest,
    ): Promise<ChannelBindingSummary> => {
      setPhase('saving');
      setError(null);
      setNotice(null);
      try {
        const created = await createChannelBinding(req);
        setBindings((prev) => [created, ...prev]);
        setNotice(`已绑定渠道「${created.display_name}」。`);
        return created;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [],
  );

  const handleRunProbe = useCallback(
    async (req: RunDevStudioProbeRequest): Promise<DevStudioProbeSummary> => {
      setPhase('running');
      setError(null);
      setNotice(null);
      try {
        const result = await runDevStudioProbe(req);
        setProbes((prev) => [result, ...prev]);
        setNotice(
          result.ok
            ? `契约探测「${result.probe_kind}」通过：${result.summary}`
            : `契约探测「${result.probe_kind}」发现问题：${result.summary}`,
        );
        return result;
      } catch (err) {
        setError(humanizeApiError(err));
        throw err;
      } finally {
        setPhase('idle');
      }
    },
    [],
  );

  return {
    connectors,
    bindings,
    cards,
    probes,
    fitoutInstalls,
    phase,
    error,
    notice,
    clearError: () => setError(null),
    clearNotice: () => setNotice(null),
    createConnector: handleCreateConnector,
    createBinding: handleCreateBinding,
    runProbe: handleRunProbe,
    refresh,
  };
}

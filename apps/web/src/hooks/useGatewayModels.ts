import { useCallback, useEffect, useState } from 'react';
import { listGatewayModels, listProviders } from '../api/endpoints';
import type { GatewayModelEntry } from '../api/types';
import {
  loadRecentModelKeys,
  providersToGatewayModels,
  recordRecentModelKey,
} from '../views/chat/modelCatalog';

export interface UseGatewayModelsResult {
  readonly models: readonly GatewayModelEntry[];
  readonly recentKeys: readonly string[];
  readonly markRecentModel: (key: string) => void;
}

/**
 * Loads the gateway model catalog from GET /api/v1/gateway/models,
 * gracefully falling back to GET /api/v1/providers when unavailable.
 */
export function useGatewayModels(): UseGatewayModelsResult {
  const [models, setModels] = useState<readonly GatewayModelEntry[]>([]);
  const [recentKeys, setRecentKeys] = useState<readonly string[]>(() =>
    loadRecentModelKeys(),
  );

  useEffect(() => {
    const controller = new AbortController();
    let active = true;

    const load = async () => {
      try {
        const res = await listGatewayModels(controller.signal);
        if (active && Array.isArray(res?.models) && res.models.length > 0) {
          setModels(res.models);
          return;
        }
      } catch {
        // Gracefully fall back to /api/v1/providers below.
      }
      if (!active || controller.signal.aborted) return;
      try {
        const providers = await listProviders(controller.signal);
        if (active) {
          setModels(providersToGatewayModels(providers));
        }
      } catch {
        if (active) setModels([]);
      }
    };

    void load();
    return () => {
      active = false;
      controller.abort();
    };
  }, []);

  const markRecentModel = useCallback((key: string) => {
    setRecentKeys(recordRecentModelKey(key));
  }, []);

  return {
    models,
    recentKeys,
    markRecentModel,
  };
}

import { requestJSON, unwrapItems } from "../lib/http.ts";
import type {
  AssetConflictItem,
  AssetStoreItem,
  AssetStoreTestResponse,
  AssetSyncRun,
  CreateAssetStoreRequest,
} from "../types.ts";

export type AssetConflictResolution = "keep_local" | "keep_remote" | "keep_both";

export const cloudassetsApi = {
  async listAssetStores(slug: string): Promise<AssetStoreItem[]> {
    const data = await requestJSON<{ items?: AssetStoreItem[] } | AssetStoreItem[]>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/asset-stores`,
    );
    return unwrapItems(data);
  },

  async createAssetStore(slug: string, input: CreateAssetStoreRequest): Promise<AssetStoreItem> {
    const data = await requestJSON<
      { store?: AssetStoreItem; asset_store?: AssetStoreItem } & Partial<AssetStoreItem>
    >(`/api/v1/spaces/${encodeURIComponent(slug)}/asset-stores`, {
      method: "POST",
      body: JSON.stringify(input),
    });
    return (data.asset_store ?? data.store ?? data) as AssetStoreItem;
  },

  async testAssetStoreConnection(slug: string, id: string): Promise<AssetStoreTestResponse> {
    const raw = await requestJSON<
      Partial<AssetStoreTestResponse> & { result?: Partial<AssetStoreTestResponse> }
    >(`/api/v1/spaces/${encodeURIComponent(slug)}/asset-stores/${encodeURIComponent(id)}/test`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    const payload = raw.result ?? raw;
    const ok = Boolean(payload.ok ?? payload.connected ?? false);
    return {
      ...payload,
      ok,
      connected: payload.connected ?? ok,
      latency_ms: typeof payload.latency_ms === "number" ? payload.latency_ms : undefined,
      message: payload.message,
      error: payload.error,
    };
  },

  async syncAssetStore(id: string): Promise<AssetSyncRun> {
    const data = await requestJSON<{ run?: AssetSyncRun } & Partial<AssetSyncRun>>(
      `/api/v1/asset-stores/${encodeURIComponent(id)}/sync`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    );
    const run = (data.run ?? data) as AssetSyncRun;
    return {
      ...run,
      files_synced: run.files_synced ?? run.stats?.files_synced ?? 0,
      conflicts_created: run.conflicts_created ?? run.stats?.conflicts_created ?? 0,
    };
  },

  async listAssetConflicts(slug: string): Promise<AssetConflictItem[]> {
    const data = await requestJSON<{ items?: AssetConflictItem[] } | AssetConflictItem[]>(
      `/api/v1/spaces/${encodeURIComponent(slug)}/asset-conflicts`,
    );
    return unwrapItems(data);
  },

  deleteAssetStore(storeId: string): Promise<void> {
    return requestJSON<void>(`/api/v1/asset-stores/${encodeURIComponent(storeId)}`, {
      method: "DELETE",
    });
  },

  async listAssetSyncRuns(storeId: string): Promise<AssetSyncRun[]> {
    const res = await requestJSON<{ items?: AssetSyncRun[] | null } | AssetSyncRun[]>(
      `/api/v1/asset-stores/${encodeURIComponent(storeId)}/sync-runs`,
    );
    return unwrapItems(res);
  },

  resolveAssetConflict(
    spaceSlug: string,
    fileId: string,
    resolution: AssetConflictResolution,
  ): Promise<Record<string, unknown>> {
    return requestJSON(
      `/api/v1/spaces/${encodeURIComponent(spaceSlug)}/asset-conflicts/${encodeURIComponent(fileId)}/resolve`,
      {
        method: "POST",
        body: JSON.stringify({ resolution }),
      },
    );
  },
};

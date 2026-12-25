import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";

import { apiData } from "@/lib/api-data";
import { openLeaderEventStream, type LeaderStreamState } from "@/lib/sse-leader";
import type { TableRecord } from "@/types";
import {
  applyRealtimeCellPatch,
  computeRealtimeReconnectDelay,
  detectOptimisticCellConflict,
  extractPointerHydrationPlan,
  mergeHydratedRecords,
  mergePresenceList,
  MGET_MAX_BATCH_SIZE,
  POINTER_HYDRATION_DEBOUNCE_MS,
  PRESENCE_TTL_MS,
  type ActiveCellDraft,
  type OptimisticCellConflict,
  type TableCollaboratorPresence,
  type TablePresenceEvent,
  type TableRealtimeCellPatch,
} from "./table-realtime-utils";

export interface UseTableRealtimeSyncArgs {
  tableId: string;
  currentUserId?: string;
  enabled?: boolean;
  records?: ReadonlyArray<TableRecord>;
  recordVersionsRef?: MutableRefObject<Map<string, number>>;
  setRecords: Dispatch<SetStateAction<TableRecord[]>>;
  onNeedsViewportRefresh?: () => void;
}

export interface TableRealtimeSyncState {
  connectionState: LeaderStreamState | "offline";
  tableRev: number;
  peers: TableCollaboratorPresence[];
  conflict: OptimisticCellConflict | null;
  reportActiveDraft: (draft: ActiveCellDraft | null) => void;
  reportFocusedCell: (
    cell: { recordId: string; fieldKey: string; editing?: boolean } | null,
  ) => void;
  resolveConflict: (strategy: "keep_local" | "accept_remote") => OptimisticCellConflict | null;
}

interface ScopedRealtimeState {
  tableId: string;
  connectionState: LeaderStreamState | "offline";
  tableRev: number;
  peers: TableCollaboratorPresence[];
  conflict: OptimisticCellConflict | null;
}

const EMPTY_SCOPED_STATE: ScopedRealtimeState = {
  tableId: "",
  connectionState: "offline",
  tableRev: 0,
  peers: [],
  conflict: null,
};

/**
 * Subscribes to the table's cell-level realtime SSE stream via `openLeaderEventStream`.
 * - Merges incoming `cell_patch` / `record_upsert` / `record_delete` events into visible rows by `rev`
 * - Tracks collaborator Presence with 30s TTL expiry
 * - Detects concurrent edits on the active cell and surfaces non-destructive conflict resolution
 * - Silently degrades to `"offline"` with zero errors when the backend realtime endpoint is absent
 */
export function useTableRealtimeSync({
  tableId,
  currentUserId,
  enabled = true,
  records,
  recordVersionsRef,
  setRecords,
  onNeedsViewportRefresh,
}: UseTableRealtimeSyncArgs): TableRealtimeSyncState {
  const [scoped, setScoped] = useState<ScopedRealtimeState>(EMPTY_SCOPED_STATE);
  const [reconnectEpoch, setReconnectEpoch] = useState(0);

  const activeState = scoped.tableId === tableId ? scoped : EMPTY_SCOPED_STATE;
  const { connectionState, tableRev, peers, conflict } = activeState;

  const tableRevRef = useRef<{ tableId: string; rev: number }>({ tableId: "", rev: 0 });
  const activeDraftRef = useRef<ActiveCellDraft | null>(null);
  const recordsRef = useRef<ReadonlyArray<TableRecord>>(records ?? []);
  useEffect(() => {
    recordsRef.current = records ?? [];
  }, [records]);
  const refreshCbRef = useRef(onNeedsViewportRefresh);
  useEffect(() => {
    refreshCbRef.current = onNeedsViewportRefresh;
  }, [onNeedsViewportRefresh]);

  const reportActiveDraft = useCallback((draft: ActiveCellDraft | null) => {
    activeDraftRef.current = draft;
  }, []);

  const reportFocusedCell = useCallback(
    (cell: { recordId: string; fieldKey: string; editing?: boolean } | null) => {
      if (!tableId || connectionState !== "open" || typeof fetch !== "function") return;
      void fetch(`/api/v1/tables/${encodeURIComponent(tableId)}/presence`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          cell
            ? {
                record_id: cell.recordId,
                field_key: cell.fieldKey,
                editing: Boolean(cell.editing),
                leaving: false,
              }
            : {
                record_id: "",
                field_key: "",
                editing: false,
                leaving: true,
              },
        ),
      }).catch(() => {});
    },
    [connectionState, tableId],
  );

  const resolveConflict = useCallback(
    (strategy: "keep_local" | "accept_remote"): OptimisticCellConflict | null => {
      const current = conflict;
      setScoped((prev) => (prev.tableId === tableId ? { ...prev, conflict: null } : prev));
      if (!current) return null;
      if (strategy === "accept_remote") {
        if (typeof current.remoteVersion === "number") {
          recordVersionsRef?.current.set(current.recordId, current.remoteVersion);
        }
        if (current.remoteValue !== undefined) {
          setRecords((prev) =>
            prev.map((rec) =>
              rec.id === current.recordId
                ? {
                    ...rec,
                    data: { ...rec.data, [current.fieldKey]: current.remoteValue },
                    ...(typeof current.remoteVersion === "number"
                      ? { data_version: current.remoteVersion }
                      : {}),
                  }
                : rec,
            ),
          );
        } else {
          refreshCbRef.current?.();
        }
      }
      return current;
    },
    [conflict, recordVersionsRef, setRecords, tableId],
  );

  // Periodic presence TTL eviction
  useEffect(() => {
    if (!tableId || peers.length === 0) return;
    const timer = window.setInterval(() => {
      setScoped((prev) =>
        prev.tableId === tableId
          ? {
              ...prev,
              peers: mergePresenceList(
                prev.peers,
                null,
                currentUserId,
                Date.now(),
                PRESENCE_TTL_MS,
              ),
            }
          : prev,
      );
    }, 10_000);
    return () => window.clearInterval(timer);
  }, [currentUserId, peers.length, tableId]);

  useEffect(() => {
    if (tableRevRef.current.tableId !== tableId) {
      tableRevRef.current = { tableId, rev: 0 };
    }

    if (
      !enabled ||
      !tableId ||
      typeof window === "undefined" ||
      typeof EventSource === "undefined"
    ) {
      return;
    }
    if (typeof navigator !== "undefined" && /happy-dom|jsdom/i.test(navigator.userAgent)) {
      return;
    }

    let consecutiveErrors = 0;
    let stopStream: (() => void) | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let hydrationTimer: ReturnType<typeof setTimeout> | null = null;
    let hydrationAbort: AbortController | null = null;
    const pendingHydrationIds = new Set<string>();
    let disposed = false;

    const patchScoped = (updater: (prev: ScopedRealtimeState) => ScopedRealtimeState) => {
      setScoped((prev) => {
        const base = prev.tableId === tableId ? prev : { ...EMPTY_SCOPED_STATE, tableId };
        return updater(base);
      });
    };

    const flushPointerHydration = async () => {
      if (disposed || pendingHydrationIds.size === 0) return;
      const drained = Array.from(pendingHydrationIds);
      pendingHydrationIds.clear();

      hydrationAbort?.abort();
      const controller = new AbortController();
      hydrationAbort = controller;

      try {
        const fetchedAll: TableRecord[] = [];
        for (let i = 0; i < drained.length; i += MGET_MAX_BATCH_SIZE) {
          const chunk = drained.slice(i, i + MGET_MAX_BATCH_SIZE);
          const res = await apiData.mgetTableRecords(tableId, chunk, {
            signal: controller.signal,
          });
          if (disposed || controller.signal.aborted) return;
          if (res.items.length > 0) {
            fetchedAll.push(...res.items);
          }
        }
        if (disposed || controller.signal.aborted) return;

        let needsRefreshForNewRows = false;
        setRecords((prev) => {
          const merged = mergeHydratedRecords(
            prev,
            fetchedAll,
            drained,
            recordVersionsRef?.current,
          );
          if (merged.hasUnseenInserted) {
            needsRefreshForNewRows = true;
          }
          return merged.changed ? merged.records : prev;
        });

        // Backfill remoteValue on any active optimistic conflict discovered from a pointer-only event
        if (fetchedAll.length > 0) {
          const fetchedById = new Map(fetchedAll.map((r) => [r.id, r]));
          patchScoped((prev) => {
            if (!prev.conflict || prev.conflict.remoteValue !== undefined) return prev;
            const rec = fetchedById.get(prev.conflict.recordId);
            if (!rec) return prev;
            return {
              ...prev,
              conflict: {
                ...prev.conflict,
                remoteValue: rec.data?.[prev.conflict.fieldKey],
                remoteVersion:
                  typeof rec.data_version === "number"
                    ? rec.data_version
                    : prev.conflict.remoteVersion,
              },
            };
          });
        }

        if (needsRefreshForNewRows) {
          refreshCbRef.current?.();
        }
      } catch {
        if (!disposed && !controller.signal.aborted) {
          refreshCbRef.current?.();
        }
      }
    };

    const enqueuePointerHydration = (ids: ReadonlyArray<string>) => {
      for (const id of ids) {
        if (id) pendingHydrationIds.add(id);
      }
      if (hydrationTimer !== null) return;
      hydrationTimer = setTimeout(() => {
        hydrationTimer = null;
        void flushPointerHydration();
      }, POINTER_HYDRATION_DEBOUNCE_MS);
    };

    const scheduleBackoffRestart = () => {
      if (retryTimer !== null) return;
      const delay = computeRealtimeReconnectDelay(consecutiveErrors, 1500, 30_000);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        setReconnectEpoch((n) => n + 1);
      }, delay);
    };

    const handleOnlineOrVisible = () => {
      if (document.visibilityState === "hidden") return;
      if (consecutiveErrors > 0) {
        if (retryTimer !== null) {
          clearTimeout(retryTimer);
          retryTimer = null;
        }
        setReconnectEpoch((n) => n + 1);
      }
    };
    window.addEventListener("online", handleOnlineOrVisible);
    document.addEventListener("visibilitychange", handleOnlineOrVisible);

    stopStream = openLeaderEventStream({
      channelKey: `tables:${tableId}`,
      url: `/api/v1/tables/${encodeURIComponent(tableId)}/realtime?mode=pointer`,
      initialSeq: tableRevRef.current.tableId === tableId ? tableRevRef.current.rev : 0,
      getUrl: (lastSeq) =>
        `/api/v1/tables/${encodeURIComponent(tableId)}/realtime?mode=pointer${lastSeq > 0 ? `&since=${lastSeq}` : ""}`,
      events: ["cell_patch", "record_upsert", "record_delete", "batch_invalidation", "presence"],
      reconnectBaseDelayMs: 1500,
      onStateChange: (state) => {
        if (state === "open") {
          consecutiveErrors = 0;
          patchScoped((prev) => ({ ...prev, connectionState: "open" }));
        } else if (state === "closed") {
          patchScoped((prev) => ({ ...prev, connectionState: "offline" }));
        } else {
          patchScoped((prev) => ({ ...prev, connectionState: state }));
        }
      },
      onReconnect: () => {
        refreshCbRef.current?.();
      },
      onError: () => {
        consecutiveErrors += 1;
        if (consecutiveErrors >= 6) {
          stopStream?.();
          patchScoped((prev) => ({ ...prev, connectionState: "reconnecting" }));
          scheduleBackoffRestart();
        }
      },
      onEvent: (eventType, rawData) => {
        if (!rawData) return;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(rawData) as Record<string, unknown>;
        } catch {
          return;
        }

        if (eventType === "presence") {
          const ev = parsed as unknown as TablePresenceEvent;
          patchScoped((prev) => ({
            ...prev,
            peers: mergePresenceList(prev.peers, ev, currentUserId, Date.now()),
          }));
          return;
        }

        const patch: TableRealtimeCellPatch = {
          ...(parsed as unknown as TableRealtimeCellPatch),
          op:
            (parsed.op as TableRealtimeCellPatch["op"]) ||
            (eventType as TableRealtimeCellPatch["op"]),
          table_id: typeof parsed.table_id === "string" ? parsed.table_id : tableId,
        };

        const detected = detectOptimisticCellConflict(activeDraftRef.current, patch, currentUserId);
        if (detected) {
          patchScoped((prev) => ({ ...prev, conflict: detected }));
        }

        const currentRev = tableRevRef.current.tableId === tableId ? tableRevRef.current.rev : 0;
        const pointerPlan = extractPointerHydrationPlan(patch, tableId, currentRev);
        if (pointerPlan.stale) return;

        if (pointerPlan.isPointerOnly) {
          if (pointerPlan.nextRev !== currentRev) {
            tableRevRef.current = { tableId, rev: pointerPlan.nextRev };
            patchScoped((prev) => ({ ...prev, tableRev: pointerPlan.nextRev }));
          }
          if (pointerPlan.recordIds.length > 0) {
            enqueuePointerHydration(pointerPlan.recordIds);
          } else {
            refreshCbRef.current?.();
          }
          return;
        }

        const preview = applyRealtimeCellPatch(recordsRef.current, patch, tableId, currentRev);

        if (patch.record_id && typeof patch.data_version === "number") {
          recordVersionsRef?.current.set(patch.record_id, patch.data_version);
        }

        if (preview.nextRev !== currentRev) {
          tableRevRef.current = { tableId, rev: preview.nextRev };
          patchScoped((prev) => ({ ...prev, tableRev: preview.nextRev }));
        }

        setRecords((prev) => {
          const result = applyRealtimeCellPatch(prev, patch, tableId, currentRev);
          return result.changed ? result.records : prev;
        });

        if (preview.needsViewportRefresh) {
          refreshCbRef.current?.();
        }
      },
    });

    return () => {
      disposed = true;
      if (retryTimer !== null) clearTimeout(retryTimer);
      if (hydrationTimer !== null) clearTimeout(hydrationTimer);
      hydrationAbort?.abort();
      pendingHydrationIds.clear();
      window.removeEventListener("online", handleOnlineOrVisible);
      document.removeEventListener("visibilitychange", handleOnlineOrVisible);
      stopStream?.();
    };
  }, [currentUserId, enabled, reconnectEpoch, recordVersionsRef, setRecords, tableId]);

  return {
    connectionState,
    tableRev,
    peers,
    conflict,
    reportActiveDraft,
    reportFocusedCell,
    resolveConflict,
  };
}

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from "react";

import { openLeaderEventStream, type LeaderStreamState } from "@/lib/sse-leader";
import type { TableRecord } from "@/types";
import {
  applyRealtimeCellPatch,
  detectOptimisticCellConflict,
  mergePresenceList,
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
  setRecords: Dispatch<SetStateAction<TableRecord[]>>;
  onNeedsViewportRefresh?: () => void;
}

export interface TableRealtimeSyncState {
  connectionState: LeaderStreamState | "offline";
  tableRev: number;
  peers: TableCollaboratorPresence[];
  conflict: OptimisticCellConflict | null;
  reportActiveDraft: (draft: ActiveCellDraft | null) => void;
  reportFocusedCell: (cell: { recordId: string; fieldKey: string } | null) => void;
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
  setRecords,
  onNeedsViewportRefresh,
}: UseTableRealtimeSyncArgs): TableRealtimeSyncState {
  const [scoped, setScoped] = useState<ScopedRealtimeState>(EMPTY_SCOPED_STATE);

  const activeState = scoped.tableId === tableId ? scoped : EMPTY_SCOPED_STATE;
  const { connectionState, tableRev, peers, conflict } = activeState;

  const tableRevRef = useRef<{ tableId: string; rev: number }>({ tableId: "", rev: 0 });
  const activeDraftRef = useRef<ActiveCellDraft | null>(null);
  const refreshCbRef = useRef(onNeedsViewportRefresh);
  useEffect(() => {
    refreshCbRef.current = onNeedsViewportRefresh;
  }, [onNeedsViewportRefresh]);

  const reportActiveDraft = useCallback((draft: ActiveCellDraft | null) => {
    activeDraftRef.current = draft;
  }, []);

  const reportFocusedCell = useCallback(
    (cell: { recordId: string; fieldKey: string } | null) => {
      if (!tableId || connectionState !== "open" || typeof fetch !== "function") return;
      void fetch(`/api/v1/tables/${encodeURIComponent(tableId)}/presence`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          record_id: cell?.recordId ?? null,
          field_key: cell?.fieldKey ?? null,
        }),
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
      }
      return current;
    },
    [conflict, setRecords, tableId],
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
    tableRevRef.current = { tableId, rev: 0 };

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

    const patchScoped = (updater: (prev: ScopedRealtimeState) => ScopedRealtimeState) => {
      setScoped((prev) => {
        const base = prev.tableId === tableId ? prev : { ...EMPTY_SCOPED_STATE, tableId };
        return updater(base);
      });
    };

    stopStream = openLeaderEventStream({
      channelKey: `tables:${tableId}`,
      url: `/api/v1/tables/${encodeURIComponent(tableId)}/realtime`,
      getUrl: (lastSeq) =>
        `/api/v1/tables/${encodeURIComponent(tableId)}/realtime${lastSeq > 0 ? `?since=${lastSeq}` : ""}`,
      events: ["cell_patch", "record_upsert", "record_delete", "batch_invalidation", "presence"],
      reconnectBaseDelayMs: 3000,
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
      onError: () => {
        consecutiveErrors += 1;
        if (consecutiveErrors >= 2) {
          stopStream?.();
          patchScoped((prev) => ({ ...prev, connectionState: "offline" }));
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
        let needsRefresh = false;
        let updatedRev = currentRev;
        setRecords((prev) => {
          const result = applyRealtimeCellPatch(prev, patch, tableId, currentRev);
          updatedRev = result.nextRev;
          needsRefresh = result.needsViewportRefresh;
          return result.changed ? result.records : prev;
        });

        if (updatedRev !== currentRev) {
          tableRevRef.current = { tableId, rev: updatedRev };
          patchScoped((prev) => ({ ...prev, tableRev: updatedRev }));
        }
        if (needsRefresh) {
          refreshCbRef.current?.();
        }
      },
    });

    return () => {
      stopStream?.();
    };
  }, [currentUserId, enabled, setRecords, tableId]);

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

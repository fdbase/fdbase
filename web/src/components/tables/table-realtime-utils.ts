/**
 * Pure state-transition helpers for Phase 2 realtime table collaboration:
 * - Cell-level patch merge keyed by `table_id` and monotonic `rev`
 * - Optimistic concurrency conflict detection & non-destructive resolution
 * - Ephemeral collaborator presence list with 30s TTL eviction
 *
 * Strictly free of `@/` path aliases so `node --test` can import directly.
 */

import type { CellSource, TableRecord } from "../../types.ts";

export interface TableRealtimeCellPatch {
  table_id: string;
  rev: number;
  op: "cell_patch" | "record_upsert" | "record_delete" | "batch_invalidation";
  record_id?: string;
  row_ids?: string[];
  data_version?: number;
  changed_keys?: string[];
  changed_fields?: Record<string, unknown>;
  computed?: Record<string, unknown>;
  cell_sources?: Record<string, CellSource>;
  actor_id?: string;
  actor_name?: string;
  batch_id?: string;
}

export interface TableCollaboratorPresence {
  actor_id: string;
  display_name: string;
  record_id?: string;
  field_key?: string;
  editing?: boolean;
  last_seen_ms: number;
}

export interface TablePresenceEvent {
  actor_id: string;
  display_name?: string;
  record_id?: string;
  field_key?: string;
  editing?: boolean;
  leaving?: boolean;
}

export interface ActiveCellDraft {
  recordId: string;
  fieldKey: string;
  localValue: unknown;
  baseVersion?: number;
}

export interface OptimisticCellConflict {
  recordId: string;
  fieldKey: string;
  localValue: unknown;
  remoteValue: unknown;
  remoteVersion?: number;
  remoteActorName?: string;
  detectedAt: number;
}

export const PRESENCE_TTL_MS = 30_000;

/**
 * Applies a realtime cell patch or record deletion to the currently loaded visible rows.
 * Ignores stale revisions (`patch.rev <= currentRev`) and patches for other tables.
 */
export function applyRealtimeCellPatch(
  records: ReadonlyArray<TableRecord>,
  patch: TableRealtimeCellPatch,
  tableId: string,
  currentRev: number,
): {
  records: TableRecord[];
  nextRev: number;
  changed: boolean;
  needsViewportRefresh: boolean;
} {
  if (!patch || patch.table_id !== tableId) {
    return {
      records: records as TableRecord[],
      nextRev: currentRev,
      changed: false,
      needsViewportRefresh: false,
    };
  }
  if (typeof patch.rev === "number" && patch.rev > 0 && patch.rev <= currentRev) {
    return {
      records: records as TableRecord[],
      nextRev: currentRev,
      changed: false,
      needsViewportRefresh: false,
    };
  }

  const nextRev = typeof patch.rev === "number" && patch.rev > currentRev ? patch.rev : currentRev;

  if (patch.op === "batch_invalidation") {
    return {
      records: records as TableRecord[],
      nextRev,
      changed: false,
      needsViewportRefresh: true,
    };
  }

  if (patch.op === "record_delete") {
    const deleteIds = new Set<string>([
      ...(patch.record_id ? [patch.record_id] : []),
      ...(patch.row_ids ?? []),
    ]);
    if (deleteIds.size === 0) {
      return {
        records: records as TableRecord[],
        nextRev,
        changed: false,
        needsViewportRefresh: false,
      };
    }
    const filtered = records.filter((r) => !deleteIds.has(r.id));
    return {
      records: filtered,
      nextRev,
      changed: filtered.length !== records.length,
      needsViewportRefresh: false,
    };
  }

  const hasChangedFieldValues = Boolean(
    patch.changed_fields && Object.keys(patch.changed_fields).length > 0,
  );
  if (!patch.record_id || !hasChangedFieldValues) {
    const touchesVisible =
      (Boolean(patch.record_id) && records.some((r) => r.id === patch.record_id)) ||
      (Array.isArray(patch.row_ids) &&
        patch.row_ids.some((id) => records.some((r) => r.id === id)));
    return {
      records: records as TableRecord[],
      nextRev,
      changed: false,
      needsViewportRefresh:
        touchesVisible ||
        Boolean(patch.record_id) ||
        (patch.row_ids?.length ?? 0) > 0 ||
        (patch.changed_keys?.length ?? 0) > 0,
    };
  }

  let matched = false;
  const nextRecords = records.map((rec) => {
    if (rec.id !== patch.record_id) return rec;
    matched = true;
    return {
      ...rec,
      data: {
        ...rec.data,
        ...patch.changed_fields,
      },
      ...(patch.computed ? { computed: { ...rec.computed, ...patch.computed } } : {}),
      ...(patch.cell_sources
        ? { cell_sources: { ...rec.cell_sources, ...patch.cell_sources } }
        : {}),
      ...(typeof patch.data_version === "number" ? { data_version: patch.data_version } : {}),
    };
  });

  return {
    records: matched ? nextRecords : (records as TableRecord[]),
    nextRev,
    changed: matched,
    needsViewportRefresh: !matched && patch.op === "record_upsert",
  };
}

/**
 * Checks whether an incoming remote cell patch collides with the user's active local cell edit.
 */
export function detectOptimisticCellConflict(
  activeDraft: ActiveCellDraft | null,
  patch: TableRealtimeCellPatch,
  selfActorId?: string,
  nowMs = Date.now(),
): OptimisticCellConflict | null {
  if (!activeDraft || !patch.record_id) return null;
  if (selfActorId && patch.actor_id && patch.actor_id === selfActorId) return null;
  if (patch.record_id !== activeDraft.recordId) return null;

  const hasInValues = Boolean(patch.changed_fields && activeDraft.fieldKey in patch.changed_fields);
  const hasInKeys = Boolean(
    Array.isArray(patch.changed_keys) && patch.changed_keys.includes(activeDraft.fieldKey),
  );
  if (!hasInValues && !hasInKeys) return null;

  const remoteValue = hasInValues ? patch.changed_fields?.[activeDraft.fieldKey] : undefined;
  if (
    hasInValues &&
    JSON.stringify(remoteValue ?? null) === JSON.stringify(activeDraft.localValue ?? null)
  ) {
    return null;
  }

  return {
    recordId: activeDraft.recordId,
    fieldKey: activeDraft.fieldKey,
    localValue: activeDraft.localValue,
    remoteValue,
    remoteVersion: patch.data_version,
    remoteActorName: patch.actor_name || patch.actor_id,
    detectedAt: nowMs,
  };
}

/**
 * Computes capped exponential backoff delay (ms) for SSE reconnection retries.
 */
export function computeRealtimeReconnectDelay(
  attempt: number,
  baseDelayMs = 1500,
  maxDelayMs = 30_000,
): number {
  const safeAttempt = Math.max(0, Math.min(10, Math.trunc(attempt)));
  return Math.min(maxDelayMs, Math.max(250, baseDelayMs) * 2 ** safeAttempt);
}

/**
 * Updates collaborator presence list and prunes peers whose heartbeat is older than `ttlMs`.
 */
export function mergePresenceList(
  peers: ReadonlyArray<TableCollaboratorPresence>,
  event: TablePresenceEvent | null,
  selfActorId?: string,
  nowMs = Date.now(),
  ttlMs = PRESENCE_TTL_MS,
): TableCollaboratorPresence[] {
  const byId = new Map<string, TableCollaboratorPresence>();

  for (const peer of peers) {
    if (nowMs - peer.last_seen_ms <= ttlMs) {
      byId.set(peer.actor_id, peer);
    }
  }

  if (event && event.actor_id && event.actor_id !== selfActorId) {
    if (event.leaving) {
      byId.delete(event.actor_id);
    } else {
      const existing = byId.get(event.actor_id);
      byId.set(event.actor_id, {
        actor_id: event.actor_id,
        display_name:
          event.display_name?.trim() || existing?.display_name || event.actor_id.slice(0, 8),
        record_id: event.record_id ?? existing?.record_id,
        field_key: event.field_key ?? existing?.field_key,
        editing: event.editing ?? existing?.editing ?? false,
        last_seen_ms: nowMs,
      });
    }
  }

  return Array.from(byId.values()).sort((a, b) => a.actor_id.localeCompare(b.actor_id));
}

/**
 * tableStoragePrefs — Local storage preference persistence & hydration for `TableCanvas`
 * (table chrome meta, saved views merge/persist, field meta, frozen/hidden columns,
 * property order, and Row-as-Page open mode).
 */
import { Storage } from "nsh";
import { ApiError, apiClient } from "../../lib/api";
import { t } from "../../lib/i18n";
import { activeSpaceId, pushToast } from "../../lib/store";
import type { TableField, TableSavedView, TableSchema } from "../../lib/types";
import {
  type ExtendedFieldMeta,
  type ExtendedTableSavedView,
  extractExtendedFieldMetaFromOptions,
  normalizeSavedView,
} from "./tableContract";
import {
  frozenColumnsStorageKey,
  hiddenColumnsStorageKey,
  normalizeRowPageMode,
  propertyOrderStorageKey,
  type RowPageOpenMode,
  rowPageModeStorageKey,
  sanitizeHiddenColumnKeys,
} from "./tableGridHelpers";
import type { SignalRW } from "./tableRowDrawerActions";

export function fieldMetaStorageKey(spaceId: string, tableId: string): string {
  return `fdbase.table.fieldMeta.${spaceId}.${tableId}`;
}

export function savedViewsStorageKey(spaceId: string, tableId: string): string {
  return `fdbase.table.savedViews.${spaceId}.${tableId}`;
}

export function tableChromeStorageKey(tableId: string): string {
  return `fdbase.table.chrome.${tableId}`;
}

export function safeStorageSet(key: string, value: string): void {
  try {
    void Storage.setItem(key, value).catch(() => {
      // Storage unavailable in restricted sandbox
    });
  } catch {
    // ignore
  }
}

export interface TableStoragePrefsDeps {
  activeTable: () => TableSchema | null;
  activeTableId: () => string | null;
  tables: SignalRW<TableSchema[]>;
  savedViews: SignalRW<ExtendedTableSavedView[]>;
  activeSavedViewId: SignalRW<string | null>;
  fieldMetaByKey: SignalRW<Record<string, ExtendedFieldMeta>>;
  frozenColumnKeys: SignalRW<string[]>;
  hiddenColumnKeys: SignalRW<string[]>;
  propertyOrder: SignalRW<string[]>;
  rowPageMode: SignalRW<RowPageOpenMode>;
  localIcon: SignalRW<string | null>;
  localCoverUrl: SignalRW<string | null>;
  localCoverPosition: SignalRW<number>;
  localIsPinned: SignalRW<boolean>;
  effectiveIcon: () => string | null;
  effectiveCoverUrl: () => string | null;
  effectiveCoverPosition: () => number;
  effectiveIsPinned: () => boolean;
  onFieldMetaCached: (
    spaceId: string,
    tableId: string,
    fieldMeta: Record<string, ExtendedFieldMeta>,
  ) => void;
  ensureRelatedRecords: (targetTableId: string) => void;
  getOnUpdateNodeMeta: () =>
    | ((patch: {
        icon?: string | null;
        cover_url?: string | null;
        cover_position?: number;
        is_pinned?: boolean;
      }) => void)
    | undefined;
}

export function createTableStoragePrefs(deps: TableStoragePrefsDeps) {
  const loadLocalTableChrome = async (tableId: string) => {
    try {
      const raw = await Storage.getItem(tableChromeStorageKey(tableId));
      if (deps.activeTableId() !== tableId) return;
      if (!raw) {
        deps.localIcon.set(null);
        deps.localCoverUrl.set(null);
        deps.localCoverPosition.set(0.5);
        deps.localIsPinned.set(false);
        return;
      }
      const parsed = JSON.parse(raw) as {
        icon?: string | null;
        coverUrl?: string | null;
        coverPosition?: number;
        isPinned?: boolean;
      };
      deps.localIcon.set(parsed.icon ?? null);
      deps.localCoverUrl.set(parsed.coverUrl ?? null);
      deps.localCoverPosition.set(
        typeof parsed.coverPosition === "number" ? parsed.coverPosition : 0.5,
      );
      deps.localIsPinned.set(Boolean(parsed.isPinned));
    } catch {
      // ignore local storage error
    }
  };

  const updateTableChromeMeta = (patch: {
    icon?: string | null;
    cover_url?: string | null;
    cover_position?: number;
    is_pinned?: boolean;
  }) => {
    const nextIcon = patch.icon !== undefined ? patch.icon : deps.effectiveIcon();
    const nextCoverUrl = patch.cover_url !== undefined ? patch.cover_url : deps.effectiveCoverUrl();
    const nextCoverPos =
      patch.cover_position !== undefined ? patch.cover_position : deps.effectiveCoverPosition();
    const nextPinned = patch.is_pinned !== undefined ? patch.is_pinned : deps.effectiveIsPinned();

    deps.localIcon.set(nextIcon);
    deps.localCoverUrl.set(nextCoverUrl);
    deps.localCoverPosition.set(nextCoverPos);
    deps.localIsPinned.set(nextPinned);

    const tid = deps.activeTableId();
    if (tid) {
      safeStorageSet(
        tableChromeStorageKey(tid),
        JSON.stringify({
          icon: nextIcon,
          coverUrl: nextCoverUrl,
          coverPosition: nextCoverPos,
          isPinned: nextPinned,
        }),
      );
    }
    deps.getOnUpdateNodeMeta()?.(patch);
  };

  const loadSavedViewsForTable = async (
    spaceId: string,
    tableId: string,
    serverViews?: TableSavedView[],
  ) => {
    deps.activeSavedViewId.set(null);
    let localViews: ExtendedTableSavedView[] = [];
    try {
      const raw = await Storage.getItem(savedViewsStorageKey(spaceId, tableId));
      if (deps.activeTableId() !== tableId) return;
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          localViews = parsed
            .map((item, idx) => normalizeSavedView(item, idx))
            .filter((v): v is ExtendedTableSavedView => Boolean(v));
        }
      }
    } catch {
      localViews = [];
    }

    if (deps.activeTableId() !== tableId) return;
    if (Array.isArray(serverViews) && serverViews.length > 0) {
      const localById = new Map(localViews.map((v) => [v.id, v]));
      const merged: ExtendedTableSavedView[] = serverViews.map((sv, idx) => {
        const norm = normalizeSavedView(sv, idx);
        const local = localById.get(sv.id);
        return {
          ...(norm ?? sv),
          filter_group: norm?.filter_group ?? local?.filter_group ?? null,
          sorts: norm?.sorts && norm.sorts.length > 0 ? norm.sorts : (local?.sorts ?? []),
          group_by: norm?.group_by ?? local?.group_by ?? null,
          frozen_columns: norm?.frozen_columns ?? local?.frozen_columns,
          hidden_columns: norm?.hidden_columns ?? local?.hidden_columns,
          hidden_fields: norm?.hidden_fields ?? local?.hidden_fields,
          kanban_group_by: norm?.kanban_group_by ?? local?.kanban_group_by,
          calendar_date_field: norm?.calendar_date_field ?? local?.calendar_date_field,
          end_date_field: norm?.end_date_field ?? local?.end_date_field,
          hierarchy_enabled: norm?.hierarchy_enabled ?? local?.hierarchy_enabled,
          locked: norm?.locked ?? local?.locked,
          owner_user_id: norm?.owner_user_id ?? local?.owner_user_id,
          form_config: norm?.form_config ?? local?.form_config,
          dashboard_config: norm?.dashboard_config ?? local?.dashboard_config,
        };
      });
      deps.savedViews.set(merged);
      safeStorageSet(savedViewsStorageKey(spaceId, tableId), JSON.stringify(merged));
      return;
    }
    deps.savedViews.set(localViews);
  };

  const persistSavedViews = async (
    spaceId: string,
    tableId: string,
    next: ExtendedTableSavedView[],
  ) => {
    const prev = deps.savedViews();
    deps.savedViews.set(next);
    deps.tables.update((list) =>
      list.map((tbl) => (tbl.id === tableId ? { ...tbl, views: next } : tbl)),
    );
    safeStorageSet(savedViewsStorageKey(spaceId, tableId), JSON.stringify(next));
    try {
      await apiClient.saveTableViews(tableId, next);
    } catch (err) {
      const isServerReject =
        err instanceof ApiError &&
        err.status !== 404 &&
        err.status !== 405 &&
        err.status !== 501;
      if (isServerReject) {
        deps.savedViews.set(prev);
        deps.tables.update((list) =>
          list.map((tbl) => (tbl.id === tableId ? { ...tbl, views: prev } : tbl)),
        );
        pushToast({
          title: err.message || t("common.updateFailed"),
          severity: "danger",
        });
      }
    }
  };

  /** Hydrates extended field meta directly from `detail.fields` (zero redundant GET /tables/{id}). */
  const hydrateFieldMetaFromFields = async (
    spaceId: string,
    tableId: string,
    fields: readonly TableField[],
  ) => {
    const merged: Record<string, ExtendedFieldMeta> = {};
    try {
      const raw = await Storage.getItem(fieldMetaStorageKey(spaceId, tableId));
      if (deps.activeTableId() !== tableId) return;
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, ExtendedFieldMeta>;
        if (parsed && typeof parsed === "object") Object.assign(merged, parsed);
      }
    } catch {
      // ignore local storage error
    }
    for (const f of fields) {
      const extracted = extractExtendedFieldMetaFromOptions(f.options_json);
      if (extracted) {
        merged[f.key] = { ...(merged[f.key] ?? {}), ...extracted };
        if (extracted.relationTarget) {
          deps.ensureRelatedRecords(extracted.relationTarget);
        }
      } else if (f.relation_target) {
        deps.ensureRelatedRecords(f.relation_target);
      }
    }
    if (deps.activeTableId() === tableId) {
      deps.fieldMetaByKey.set(merged);
      deps.onFieldMetaCached(spaceId, tableId, merged);
    }
  };

  const persistFieldMeta = (
    spaceId: string,
    tableId: string,
    nextMap: Record<string, ExtendedFieldMeta>,
  ) => {
    deps.fieldMetaByKey.set(nextMap);
    deps.onFieldMetaCached(spaceId, tableId, nextMap);
    safeStorageSet(fieldMetaStorageKey(spaceId, tableId), JSON.stringify(nextMap));
  };

  const loadFrozenColumnsForTable = async (spaceId: string, tableId: string) => {
    try {
      const raw = await Storage.getItem(frozenColumnsStorageKey(spaceId, tableId));
      if (deps.activeTableId() !== tableId) return;
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
      deps.frozenColumnKeys.set(
        Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === "string") : [],
      );
    } catch {
      deps.frozenColumnKeys.set([]);
    }
  };

  const persistFrozenColumns = (next: string[]) => {
    deps.frozenColumnKeys.set(next);
    const tbl = deps.activeTable();
    if (tbl) safeStorageSet(frozenColumnsStorageKey(activeSpaceId(), tbl.id), JSON.stringify(next));
  };

  const loadPropertyOrderForTable = async (spaceId: string, tableId: string) => {
    try {
      const raw = await Storage.getItem(propertyOrderStorageKey(spaceId, tableId));
      if (deps.activeTableId() !== tableId) return;
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
      deps.propertyOrder.set(
        Array.isArray(parsed) ? parsed.filter((k): k is string => typeof k === "string") : [],
      );
    } catch {
      deps.propertyOrder.set([]);
    }
  };

  const persistPropertyOrder = (next: string[]) => {
    deps.propertyOrder.set(next);
    const tbl = deps.activeTable();
    if (tbl) safeStorageSet(propertyOrderStorageKey(activeSpaceId(), tbl.id), JSON.stringify(next));
  };

  const loadHiddenColumnsForTable = async (
    spaceId: string,
    tableId: string,
    fields: TableField[],
  ) => {
    try {
      const raw = await Storage.getItem(hiddenColumnsStorageKey(spaceId, tableId));
      if (deps.activeTableId() !== tableId) return;
      const parsed = raw ? (JSON.parse(raw) as unknown) : [];
      deps.hiddenColumnKeys.set(
        Array.isArray(parsed)
          ? sanitizeHiddenColumnKeys(
              fields,
              parsed.filter((k): k is string => typeof k === "string"),
            )
          : [],
      );
    } catch {
      deps.hiddenColumnKeys.set([]);
    }
  };

  const persistHiddenColumns = (next: string[]) => {
    const tbl = deps.activeTable();
    const sanitized = tbl ? sanitizeHiddenColumnKeys(tbl.fields, next) : [];
    deps.hiddenColumnKeys.set(sanitized);
    if (tbl) {
      safeStorageSet(hiddenColumnsStorageKey(activeSpaceId(), tbl.id), JSON.stringify(sanitized));
    }
  };

  const loadRowPageMode = async (spaceId: string) => {
    try {
      const raw = await Storage.getItem(rowPageModeStorageKey(spaceId));
      deps.rowPageMode.set(normalizeRowPageMode(raw));
    } catch {
      deps.rowPageMode.set("peek");
    }
  };

  const handleRowPageModeChange = (nextMode: RowPageOpenMode) => {
    deps.rowPageMode.set(nextMode);
    safeStorageSet(rowPageModeStorageKey(activeSpaceId()), nextMode);
  };

  return {
    loadLocalTableChrome,
    updateTableChromeMeta,
    loadSavedViewsForTable,
    persistSavedViews,
    hydrateFieldMetaFromFields,
    persistFieldMeta,
    loadFrozenColumnsForTable,
    persistFrozenColumns,
    loadPropertyOrderForTable,
    persistPropertyOrder,
    loadHiddenColumnsForTable,
    persistHiddenColumns,
    loadRowPageMode,
    handleRowPageModeChange,
  };
}

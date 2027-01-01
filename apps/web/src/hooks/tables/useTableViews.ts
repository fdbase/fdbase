import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { humanizeApiError } from '../../api/client';
import { updateTableViews } from '../../api/endpoints';
import type {
  DashboardViewConfig,
  FormViewConfig,
  TableFieldView,
  TableId,
  TableSortRule,
  TableSummary,
  TableViewConfig,
  TableViewKind,
} from '../../api/types';
import {
  TABLE_VIEW_TABS,
  deserializeServerFilterGroup,
  parseTableViews,
  serializeServerFilterGroup,
  type UiFilterGroup,
} from './tableContract';

export interface UseTableViewsOptions {
  tableId: TableId | null;
  table: TableSummary | null;
  fields: readonly TableFieldView[];
  filterGroup: UiFilterGroup;
  sortField: string;
  sortDir: 'asc' | 'desc';
  onApplyViewState: (patch: {
    filterGroup: UiFilterGroup;
    sortField: string;
    sortDir: 'asc' | 'desc';
  }) => void;
  onError: (message: string) => void;
  onViewsPersisted?: (nextViews: TableViewConfig[]) => void;
}

interface ViewExtraConfig {
  endDateField: string;
  hierarchyEnabled: boolean;
  locked: boolean;
  ownerUserId: string | null;
  hiddenFields: string[];
  formConfig: FormViewConfig | null;
  dashboardConfig: DashboardViewConfig | null;
}

const DEFAULT_EXTRA: ViewExtraConfig = {
  endDateField: '',
  hierarchyEnabled: false,
  locked: false,
  ownerUserId: null,
  hiddenFields: [],
  formConfig: null,
  dashboardConfig: null,
};

export function useTableViews({
  tableId,
  table,
  fields,
  filterGroup,
  sortField,
  sortDir,
  onApplyViewState,
  onError,
  onViewsPersisted,
}: UseTableViewsOptions) {
  const [savedViews, setSavedViews] = useState<TableViewConfig[]>([]);
  const [activeViewId, setActiveViewId] = useState<string | null>(null);
  const [activeViewKind, setActiveViewKind] = useState<TableViewKind>('grid');
  const [groupByField, setGroupByField] = useState<string>('');
  const [dateField, setDateField] = useState<string>('');
  const [coverField, setCoverField] = useState<string>('');
  const [extra, setExtra] = useState<ViewExtraConfig>(DEFAULT_EXTRA);
  const [viewSavePhase, setViewSavePhase] = useState<'idle' | 'saving'>('idle');

  const lastTableIdRef = useRef<TableId | null>(null);
  const onApplyViewStateRef = useRef(onApplyViewState);
  onApplyViewStateRef.current = onApplyViewState;

  const hydrateFromView = useCallback((view: TableViewConfig) => {
    setActiveViewId(view.id);
    setActiveViewKind(view.kind);
    const resolvedGroupBy =
      typeof view.group_by_field === 'string' && view.group_by_field
        ? view.group_by_field
        : typeof view.group_by === 'string'
          ? view.group_by
          : view.group_by &&
              typeof view.group_by === 'object' &&
              typeof view.group_by.field === 'string'
            ? view.group_by.field
            : '';
    setGroupByField(resolvedGroupBy);
    setDateField(typeof view.date_field === 'string' ? view.date_field : '');
    setCoverField(typeof view.cover_field === 'string' ? view.cover_field : '');
    setExtra({
      endDateField: typeof view.end_date_field === 'string' ? view.end_date_field : '',
      hierarchyEnabled: Boolean(view.hierarchy_enabled),
      locked: Boolean(view.locked),
      ownerUserId: typeof view.owner_user_id === 'string' && view.owner_user_id.trim()
        ? view.owner_user_id.trim()
        : null,
      hiddenFields: Array.isArray(view.hidden_fields)
        ? view.hidden_fields.filter((x): x is string => typeof x === 'string')
        : [],
      formConfig:
        view.form_config && typeof view.form_config === 'object'
          ? (view.form_config as FormViewConfig)
          : null,
      dashboardConfig:
        view.dashboard_config && typeof view.dashboard_config === 'object'
          ? (view.dashboard_config as DashboardViewConfig)
          : null,
    });

    const firstSort =
      Array.isArray(view.sorts) && view.sorts.length > 0
        ? view.sorts[0]
        : view.sort_field
          ? { field: view.sort_field, dir: view.sort_dir === 'desc' ? 'desc' : 'asc' }
          : null;

    const restoredFilter = view.filter_group
      ? deserializeServerFilterGroup(view.filter_group)
      : view.filter_field && view.filter_value
        ? {
            op: 'and' as const,
            conditions: [
              {
                id: `legacy-${view.id}`,
                fieldKey: view.filter_field,
                operator: 'eq' as const,
                value: view.filter_value,
              },
            ],
          }
        : { op: 'and' as const, conditions: [] };

    onApplyViewStateRef.current({
      filterGroup: restoredFilter,
      sortField: firstSort?.field ?? '',
      sortDir: firstSort?.dir === 'desc' ? 'desc' : 'asc',
    });
  }, []);

  useEffect(() => {
    if (!tableId || !table) {
      lastTableIdRef.current = null;
      setSavedViews([]);
      setActiveViewId(null);
      setActiveViewKind('grid');
      setGroupByField('');
      setDateField('');
      setCoverField('');
      setExtra(DEFAULT_EXTRA);
      return;
    }

    const parsed = parseTableViews(table);
    setSavedViews(parsed);
    if (lastTableIdRef.current !== tableId) {
      lastTableIdRef.current = tableId;
      if (parsed.length > 0) hydrateFromView(parsed[0]);
      else {
        setActiveViewId(null);
        setActiveViewKind('grid');
        setGroupByField('');
        setDateField('');
        setCoverField('');
        setExtra(DEFAULT_EXTRA);
      }
    }
  }, [hydrateFromView, table, tableId]);

  const activeSavedView = useMemo(
    () => savedViews.find((v) => v.id === activeViewId) ?? null,
    [activeViewId, savedViews],
  );

  const persistViews = useCallback(
    async (nextViews: TableViewConfig[]) => {
      if (!tableId) return false;
      setViewSavePhase('saving');
      try {
        const res = await updateTableViews(tableId, { views: nextViews });
        const normalized = Array.isArray(res.views)
          ? parseTableViews({
              ...(table ?? ({} as TableSummary)),
              views_json: res.views,
            })
          : nextViews;
        setSavedViews(normalized);
        onViewsPersisted?.(normalized);
        return true;
      } catch (err) {
        onError(humanizeApiError(err));
        return false;
      } finally {
        setViewSavePhase('idle');
      }
    },
    [onError, onViewsPersisted, table, tableId],
  );

  const selectSavedView = useCallback(
    (viewId: string) => {
      const target = savedViews.find((v) => v.id === viewId);
      if (!target) return;
      hydrateFromView(target);
    },
    [hydrateFromView, savedViews],
  );

  const selectViewKind = useCallback(
    (kind: TableViewKind) => {
      const matchingSaved = savedViews.find((v) => v.kind === kind);
      if (matchingSaved) {
        hydrateFromView(matchingSaved);
      } else {
        setActiveViewId(null);
        setActiveViewKind(kind);
        setExtra((prev) => ({
          ...prev,
          locked: false,
          ownerUserId: null,
        }));
      }
    },
    [hydrateFromView, savedViews],
  );

  const buildCurrentViewSnapshot = useCallback(
    (
      id: string,
      name: string,
      existing?: TableViewConfig,
      overrideExtra?: Partial<ViewExtraConfig>,
    ): TableViewConfig => {
      const eff = { ...extra, ...(overrideExtra ?? {}) };
      const serializedFilter = serializeServerFilterGroup(filterGroup, fields);
      const sorts: TableSortRule[] = sortField ? [{ field: sortField, dir: sortDir }] : [];
      return {
        ...(existing ?? {}),
        id,
        name,
        kind: activeViewKind,
        group_by_field: groupByField || null,
        group_by: groupByField ? { field: groupByField } : null,
        date_field: dateField || null,
        end_date_field: eff.endDateField || null,
        cover_field: coverField || null,
        sort_field: sortField || null,
        sort_dir: sortField ? sortDir : null,
        sorts: sorts.length > 0 ? sorts : null,
        filter_group: serializedFilter,
        filter_field: null,
        filter_value: null,
        hierarchy_enabled: eff.hierarchyEnabled || null,
        locked: eff.locked,
        owner_user_id: eff.ownerUserId,
        hidden_fields: eff.hiddenFields.length > 0 ? eff.hiddenFields : null,
        form_config: eff.formConfig,
        dashboard_config: eff.dashboardConfig,
      };
    },
    [activeViewKind, coverField, dateField, extra, fields, filterGroup, groupByField, sortDir, sortField],
  );

  const upsertActiveViewWithExtra = useCallback(
    async (overrideExtra: Partial<ViewExtraConfig>, customName?: string) => {
      if (!tableId) return false;
      setExtra((prev) => ({ ...prev, ...overrideExtra }));
      if (activeSavedView && !customName) {
        const updated = buildCurrentViewSnapshot(
          activeSavedView.id,
          activeSavedView.name,
          activeSavedView,
          overrideExtra,
        );
        return persistViews(savedViews.map((v) => (v.id === updated.id ? updated : v)));
      }
      const label =
        customName?.trim() ||
        TABLE_VIEW_TABS.find((t) => t.kind === activeViewKind)?.label ||
        '自定义视图';
      const newId = `view-${activeViewKind}-${Date.now().toString(36)}`;
      const created = buildCurrentViewSnapshot(newId, label, undefined, overrideExtra);
      const ok = await persistViews([...savedViews, created]);
      if (ok) setActiveViewId(newId);
      return ok;
    },
    [activeSavedView, activeViewKind, buildCurrentViewSnapshot, persistViews, savedViews, tableId],
  );

  const saveCurrentView = useCallback(
    async (customName?: string) => upsertActiveViewWithExtra({}, customName),
    [upsertActiveViewWithExtra],
  );

  const deleteSavedView = useCallback(
    async (viewId: string) => {
      const nextViews = savedViews.filter((v) => v.id !== viewId);
      const ok = await persistViews(nextViews);
      if (ok && activeViewId === viewId) {
        if (nextViews.length > 0) hydrateFromView(nextViews[0]);
        else {
          setActiveViewId(null);
          setActiveViewKind('grid');
          setExtra(DEFAULT_EXTRA);
        }
      }
      return ok;
    },
    [activeViewId, hydrateFromView, persistViews, savedViews],
  );

  const setEndDateField = useCallback((fieldKey: string) => setExtra((p) => ({ ...p, endDateField: fieldKey })), []);
  const toggleHierarchy = useCallback(() => setExtra((p) => ({ ...p, hierarchyEnabled: !p.hierarchyEnabled })), []);
  const toggleViewLock = useCallback(async () => { await upsertActiveViewWithExtra({ locked: !extra.locked }); }, [extra.locked, upsertActiveViewWithExtra]);
  const togglePersonalView = useCallback(async (currentUserId: string | null) => {
    await upsertActiveViewWithExtra({ ownerUserId: extra.ownerUserId ? null : currentUserId });
  }, [extra.ownerUserId, upsertActiveViewWithExtra]);
  const toggleFieldVisibility = useCallback((fieldKey: string) => {
    setExtra((prev) => ({
      ...prev,
      hiddenFields: prev.hiddenFields.includes(fieldKey)
        ? prev.hiddenFields.filter((k) => k !== fieldKey)
        : [...prev.hiddenFields, fieldKey],
    }));
  }, []);
  const resetVisibleFields = useCallback(() => setExtra((p) => ({ ...p, hiddenFields: [] })), []);
  const saveFormConfig = useCallback(async (next: FormViewConfig) => upsertActiveViewWithExtra({ formConfig: next }), [upsertActiveViewWithExtra]);
  const saveDashboardConfig = useCallback(async (next: DashboardViewConfig) => upsertActiveViewWithExtra({ dashboardConfig: next }), [upsertActiveViewWithExtra]);

  return {
    savedViews,
    activeViewId,
    activeSavedView,
    activeViewKind,
    groupByField,
    setGroupByField,
    dateField,
    setDateField,
    endDateField: extra.endDateField,
    setEndDateField,
    coverField,
    setCoverField,
    hierarchyEnabled: extra.hierarchyEnabled,
    toggleHierarchy,
    viewLocked: extra.locked,
    toggleViewLock,
    viewOwnerUserId: extra.ownerUserId,
    togglePersonalView,
    hiddenFields: extra.hiddenFields,
    toggleFieldVisibility,
    resetVisibleFields,
    formConfig: extra.formConfig,
    saveFormConfig,
    dashboardConfig: extra.dashboardConfig,
    saveDashboardConfig,
    savingViews: viewSavePhase === 'saving',
    selectSavedView,
    selectViewKind,
    saveCurrentView,
    deleteSavedView,
  };
}

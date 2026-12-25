import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";

import { api, isAbortError } from "@/api";
import { toneToast } from "@/components/ui/toaster";
import { apiData, type TableColumnSummary, type useDataT } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import type { useI18n } from "@/lib/i18n";
import {
  createDefaultViewConfig,
  parseTableViewConfig,
  serializeTableViewConfig,
  type NormalizedTableViewConfig,
} from "@/lib/tables-ux";
import type { SampleKitInfo, TableSummary, TableView } from "@/types";

import {
  DEFAULT_SAMPLE_KIT,
  loadLocalColumnWidths,
  type CommittedBatchInfo,
} from "./table-diff-utils";
import type { StagedBatchWithMeta } from "./TablesDiffSheet";
import type { TableFormConfig } from "./TablesFormView";
import type { ActiveTableViewMode } from "./TableViewBar";

interface UseTablesSpaceAndViewsArgs {
  selectedSpaceSlug: string;
  initialTargetId?: string;
  onSampleInstalled?: () => void;
  tables: TableSummary[];
  setTables: Dispatch<SetStateAction<TableSummary[]>>;
  selectedTableId: string;
  setSelectedTableId: Dispatch<SetStateAction<string>>;
  selectedTableIdRef: MutableRefObject<string>;
  savedViews: TableView[];
  setSavedViews: Dispatch<SetStateAction<TableView[]>>;
  activeSavedViewId: string | null;
  setActiveSavedViewId: Dispatch<SetStateAction<string | null>>;
  activeSavedView: TableView | null;
  viewMode: ActiveTableViewMode;
  setViewMode: Dispatch<SetStateAction<ActiveTableViewMode>>;
  viewConfig: NormalizedTableViewConfig;
  setViewConfig: Dispatch<SetStateAction<NormalizedTableViewConfig>>;
  setPage: Dispatch<SetStateAction<number>>;
  setRowSearch: Dispatch<SetStateAction<string>>;
  setDebouncedSearch: Dispatch<SetStateAction<string>>;
  setServerColumnSummaries: Dispatch<
    SetStateAction<Record<string, TableColumnSummary> | undefined>
  >;
  setSelectedRowIds: Dispatch<SetStateAction<Set<string>>>;
  setPendingBatches: Dispatch<SetStateAction<StagedBatchWithMeta[]>>;
  setSelectedBatchId: Dispatch<SetStateAction<string | null>>;
  setLastCommittedBatch: Dispatch<SetStateAction<CommittedBatchInfo | null>>;
  setError: Dispatch<SetStateAction<string | null>>;
  onResetSelectionOverlays: () => void;
  t: ReturnType<typeof useI18n>["t"];
  tRef: MutableRefObject<ReturnType<typeof useI18n>["t"]>;
  td: ReturnType<typeof useDataT>;
}

export function useTablesSpaceAndViews({
  selectedSpaceSlug,
  initialTargetId,
  onSampleInstalled,
  tables,
  setTables,
  selectedTableId,
  setSelectedTableId,
  selectedTableIdRef,
  savedViews,
  setSavedViews,
  activeSavedViewId,
  setActiveSavedViewId,
  activeSavedView,
  viewMode,
  setViewMode,
  viewConfig,
  setViewConfig,
  setPage,
  setRowSearch,
  setDebouncedSearch,
  setServerColumnSummaries,
  setSelectedRowIds,
  setPendingBatches,
  setSelectedBatchId,
  setLastCommittedBatch,
  setError,
  onResetSelectionOverlays,
  t,
  tRef,
  td,
}: UseTablesSpaceAndViewsArgs) {
  const [loadedSpaceKey, setLoadedSpaceKey] = useState<string | null>(null);
  const [spaceRefreshTick, setSpaceRefreshTick] = useState(0);
  const preferTableIdRef = useRef<string | null>(null);
  const samplesLoadedRef = useRef(false);

  const [samples, setSamples] = useState<SampleKitInfo[]>([]);
  const [installingSampleKit, setInstallingSampleKit] = useState<string | null>(null);

  const [saveViewOpen, setSaveViewOpen] = useState(false);
  const [newViewName, setNewViewName] = useState("");
  const [savingView, setSavingView] = useState(false);
  const [pendingDeleteView, setPendingDeleteView] = useState<TableView | null>(null);
  const [deletingView, setDeletingView] = useState(false);

  const loadingTables = loadedSpaceKey !== `${selectedSpaceSlug}\0${spaceRefreshTick}`;

  const applySavedView = useCallback(
    (view: TableView, tableIdForWidths?: string) => {
      setActiveSavedViewId(view.id);
      setPage(1);
      const nextKind: ActiveTableViewMode =
        view.kind === "kanban" ||
        view.kind === "calendar" ||
        view.kind === "gallery" ||
        view.kind === "gantt" ||
        view.kind === "form" ||
        view.kind === "dashboard"
          ? view.kind
          : "grid";
      setViewMode(nextKind);
      const parsed = parseTableViewConfig(view.config);
      const localWidths = loadLocalColumnWidths(tableIdForWidths ?? selectedTableIdRef.current);
      if (Object.keys(parsed.column_widths).length === 0 && Object.keys(localWidths).length > 0) {
        parsed.column_widths = localWidths;
      }
      setViewConfig(parsed);
    },
    [selectedTableIdRef, setActiveSavedViewId, setPage, setViewConfig, setViewMode],
  );

  function handleSelectTableTab(tableId: string) {
    setSelectedTableId(tableId);
    setPage(1);
    setRowSearch("");
    setDebouncedSearch("");
    setActiveSavedViewId(null);
    setViewMode("grid");
    setViewConfig({
      ...createDefaultViewConfig(),
      column_widths: loadLocalColumnWidths(tableId),
    });
    setServerColumnSummaries(undefined);
    setSelectedRowIds(new Set());
    setPendingBatches([]);
    setSelectedBatchId(null);
    setLastCommittedBatch(null);
    onResetSelectionOverlays();
  }

  useEffect(() => {
    if (samplesLoadedRef.current || !loadedSpaceKey || tables.length > 0) return;
    samplesLoadedRef.current = true;
    let active = true;
    api
      .listSamples()
      .then((list) => {
        if (active) setSamples(list);
      })
      .catch(() => {
        samplesLoadedRef.current = false;
      });
    return () => {
      active = false;
    };
  }, [loadedSpaceKey, tables.length]);

  const primarySampleKitId = useMemo(() => {
    const first = samples[0];
    return first?.kit || first?.slug || first?.id || DEFAULT_SAMPLE_KIT;
  }, [samples]);

  const loadTablesForSpace = useCallback(
    (slug: string, preferTableId?: string) => {
      if (!slug) return;
      preferTableIdRef.current = preferTableId ?? null;
      setError(null);
      setSpaceRefreshTick((tick) => tick + 1);
    },
    [setError],
  );

  useEffect(() => {
    if (!selectedSpaceSlug) return;
    let active = true;
    const controller = new AbortController();
    const key = `${selectedSpaceSlug}\0${spaceRefreshTick}`;
    api
      .listTables(selectedSpaceSlug, { signal: controller.signal })
      .then((list) => {
        if (!active) return;
        const preferred = preferTableIdRef.current;
        preferTableIdRef.current = null;
        setTables(list);
        setSelectedRowIds(new Set());
        setPage(1);
        const prevId = selectedTableIdRef.current;
        let nextId = "";
        if (preferred && list.some((tb) => tb.id === preferred)) {
          nextId = preferred;
        } else if (
          initialTargetId &&
          list.some((tb) => tb.id === initialTargetId || tb.slug === initialTargetId)
        ) {
          const matched = list.find(
            (tb) => tb.id === initialTargetId || tb.slug === initialTargetId,
          );
          nextId = matched ? matched.id : (list[0]?.id ?? "");
        } else {
          nextId = prevId && list.some((tb) => tb.id === prevId) ? prevId : (list[0]?.id ?? "");
        }
        if (nextId !== prevId) {
          setPendingBatches([]);
          setSelectedBatchId(null);
          setLastCommittedBatch(null);
          setActiveSavedViewId(null);
          setViewMode("grid");
          setViewConfig({
            ...createDefaultViewConfig(),
            column_widths: loadLocalColumnWidths(nextId),
          });
        }
        setSelectedTableId(nextId);
        setError(null);
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setTables([]);
        setSelectedTableId("");
        setError(formatHumanError(err, tRef.current, "tables.loadFailed").message);
      })
      .finally(() => {
        if (active) setLoadedSpaceKey(key);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [
    initialTargetId,
    selectedSpaceSlug,
    selectedTableIdRef,
    setActiveSavedViewId,
    setError,
    setLastCommittedBatch,
    setPage,
    setPendingBatches,
    setSelectedBatchId,
    setSelectedRowIds,
    setSelectedTableId,
    setTables,
    setViewConfig,
    setViewMode,
    spaceRefreshTick,
    tRef,
  ]);

  const handleInstallSampleKit = useCallback(
    async (kitId?: string) => {
      const resolvedKit = kitId || primarySampleKitId;
      if (installingSampleKit || !selectedSpaceSlug) return;
      setInstallingSampleKit(resolvedKit);
      setError(null);
      try {
        const res = await api.installSampleKit(selectedSpaceSlug, resolvedKit);
        toneToast.success(
          t("tables.sampleInstalledToast", {
            tables: res.tables_created,
            files: res.files_created,
            approvals: res.approvals_created,
          }),
        );
        loadTablesForSpace(selectedSpaceSlug);
        onSampleInstalled?.();
      } catch (err) {
        setError(formatHumanError(err, t, "tables.sampleInstallFailed").message);
      } finally {
        setInstallingSampleKit(null);
      }
    },
    [
      installingSampleKit,
      loadTablesForSpace,
      onSampleInstalled,
      primarySampleKitId,
      selectedSpaceSlug,
      setError,
      t,
    ],
  );

  async function handleCreateView(input: { name: string; kind: ActiveTableViewMode }) {
    if (!selectedTableId) return;
    setError(null);
    const created = await apiData.createTableView(selectedTableId, {
      name: input.name,
      kind: input.kind,
      config: serializeTableViewConfig(
        input.kind === viewMode ? viewConfig : createDefaultViewConfig(),
      ),
    });
    setSavedViews((prev) => [...prev, created]);
    applySavedView(created, selectedTableId);
    toneToast.success(td("tables.ext.viewSavedToast"));
  }

  async function handleSaveCurrentView() {
    if (!selectedTableId || !activeSavedView || savingView) return;
    setSavingView(true);
    setError(null);
    try {
      const updated = await apiData.updateTableView(selectedTableId, activeSavedView.id, {
        kind: viewMode,
        config: serializeTableViewConfig(viewConfig),
      });
      setSavedViews((prev) => prev.map((v) => (v.id === updated.id ? updated : v)));
      toneToast.success(td("tables.ext.viewUpdatedToast"));
    } catch (err) {
      const msg = formatHumanError(err, t, "tables.loadFailed").message;
      setError(msg);
      toneToast.error(msg);
    } finally {
      setSavingView(false);
    }
  }

  async function handleSaveAsNewView() {
    if (!selectedTableId || savingView) return;
    const trimmed = newViewName.trim();
    if (!trimmed) return;
    setSavingView(true);
    setError(null);
    try {
      const created = await apiData.createTableView(selectedTableId, {
        name: trimmed,
        kind: viewMode,
        config: serializeTableViewConfig(viewConfig),
      });
      setSavedViews((prev) => [...prev, created]);
      setActiveSavedViewId(created.id);
      setNewViewName("");
      setSaveViewOpen(false);
      toneToast.success(td("tables.ext.viewSavedToast"));
    } catch (err) {
      setError(formatHumanError(err, t, "tables.loadFailed").message);
    } finally {
      setSavingView(false);
    }
  }

  async function handleRenameView(view: TableView, nextName: string) {
    if (!selectedTableId) return;
    try {
      const updated = await apiData.updateTableView(selectedTableId, view.id, { name: nextName });
      setSavedViews((prev) => prev.map((v) => (v.id === updated.id ? updated : v)));
      toneToast.success(td("tables.ext.viewUpdatedToast"));
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "tables.loadFailed").message);
    }
  }

  async function handleDuplicateView(view: TableView) {
    if (!selectedTableId) return;
    try {
      const created = await apiData.createTableView(selectedTableId, {
        name: `${view.name} (2)`,
        kind: view.kind,
        config: view.config ?? {},
      });
      setSavedViews((prev) => [...prev, created]);
      applySavedView(created, selectedTableId);
      toneToast.success(td("tables.ext.viewSavedToast"));
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "tables.loadFailed").message);
    }
  }

  async function handleConfirmDeleteView() {
    if (!selectedTableId || !pendingDeleteView || deletingView) return;
    setDeletingView(true);
    try {
      await apiData.deleteTableView(selectedTableId, pendingDeleteView.id);
      const remaining = savedViews.filter((v) => v.id !== pendingDeleteView.id);
      setSavedViews(remaining);
      if (activeSavedViewId === pendingDeleteView.id) {
        if (remaining[0]) applySavedView(remaining[0], selectedTableId);
        else setActiveSavedViewId(null);
      }
      setPendingDeleteView(null);
      toneToast.success(td("tables.ext.viewDeletedToast"));
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "tables.loadFailed").message);
    } finally {
      setDeletingView(false);
    }
  }

  async function handleSaveFormConfig(nextFormConfig: TableFormConfig) {
    if (!selectedTableId) return;
    const nextCfg: NormalizedTableViewConfig = {
      ...viewConfig,
      form: nextFormConfig as unknown as Record<string, unknown>,
    };
    setViewConfig(nextCfg);
    const payloadConfig = {
      ...serializeTableViewConfig(nextCfg),
      form_settings: nextFormConfig,
      form: nextFormConfig,
    };
    if (activeSavedView && activeSavedView.kind === "form") {
      const updated = await apiData.updateTableView(selectedTableId, activeSavedView.id, {
        config: payloadConfig,
      });
      setSavedViews((prev) => prev.map((v) => (v.id === updated.id ? updated : v)));
    } else {
      const created = await apiData.createTableView(selectedTableId, {
        name: t("tables.view.form"),
        kind: "form",
        config: payloadConfig,
      });
      setSavedViews((prev) => [...prev, created]);
      setActiveSavedViewId(created.id);
    }
  }

  return {
    loadingTables,
    samples,
    installingSampleKit,
    applySavedView,
    handleSelectTableTab,
    loadTablesForSpace,
    handleInstallSampleKit,
    saveViewOpen,
    setSaveViewOpen,
    newViewName,
    setNewViewName,
    savingView,
    pendingDeleteView,
    setPendingDeleteView,
    deletingView,
    handleCreateView,
    handleSaveCurrentView,
    handleSaveAsNewView,
    handleRenameView,
    handleDuplicateView,
    handleConfirmDeleteView,
    handleSaveFormConfig,
  };
}

export type TablesSpaceAndViewsSlice = ReturnType<typeof useTablesSpaceAndViews>;

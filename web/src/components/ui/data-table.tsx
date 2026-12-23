"use client";
/* @tone-ui-primitive */

import {
  AlertCircle,
  ArrowUp,
  ArrowUpDown,
  RotateCw,
  Search,
  SlidersHorizontal,
  X,
} from "lucide-react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { isToneZhLocale, type ToneLocale } from "@/lib/tone-format";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import {
  isImeComposing,
  useToneContainerBelow,
  useToneIsMobile,
  useToneLocale,
} from "@/lib/tone-runtime";
import { ToneButton } from "@/components/ui/button";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneCombobox } from "@/components/ui/combobox";
import { ToneFloatingBar } from "@/components/ui/floating-bar";
import { ToneInput } from "@/components/ui/input";
import { TonePagination } from "@/components/ui/pagination";
import { TonePopover } from "@/components/ui/popover";
import { ToneSkeleton } from "@/components/ui/skeleton";

export type ToneDataTableDensity = "compact" | "default" | "spacious";

export interface ToneDataTableColumn<T> {
  id: string;
  header: string;
  align?: "left" | "right";
  sortable?: boolean;
  hideBelowMd?: boolean;
  sortValue?: (row: T) => string | number;
  cell: (row: T) => React.ReactNode;
}

export interface ToneDataTableFacet<T> {
  id: string;
  label: string;
  getValue: (row: T) => string;
  options: ReadonlyArray<{ value: string; label: string }>;
}

export interface ToneDataTableSort {
  id: string;
  dir: "asc" | "desc";
}

export interface ToneDataTableProps<T> {
  data: ReadonlyArray<T>;
  columns: ReadonlyArray<ToneDataTableColumn<T>>;
  getRowId: (row: T) => string;
  searchKeys?: ReadonlyArray<keyof T>;
  searchPlaceholder?: string;
  facets?: ReadonlyArray<ToneDataTableFacet<T>>;
  selectable?: boolean;
  density?: ToneDataTableDensity;
  pageSize?: number;
  onRowClick?: (row: T) => void;
  bulkActions?: (selectedIds: string[], clear: () => void) => React.ReactNode;
  emptyTitle?: string;
  emptyDescription?: string;
  emptyAction?: React.ReactNode;
  error?: boolean | string | null;
  onRetry?: () => void;
  locale?: ToneLocale;
  mobileView?: "cards" | "scroll";
  forceMobileView?: boolean;
  manual?: boolean;
  totalCount?: number;
  page?: number;
  onPageChange?: (page: number) => void;
  onPageSizeChange?: (size: number) => void;
  sort?: ToneDataTableSort | null;
  onSortChange?: (next: ToneDataTableSort | null) => void;
  searchValue?: string;
  onSearchChange?: (q: string) => void;
  facetValues?: Record<string, string[]>;
  onFacetValuesChange?: (next: Record<string, string[]>) => void;
  selectedIds?: string[];
  onSelectionChange?: (ids: string[]) => void;
  loading?: boolean;
  enableColumnVisibility?: boolean;
  className?: string;
}

const DENSITY_ROW_PAD: Record<ToneDataTableDensity, string> = {
  compact: "6px",
  default: "var(--tone-row-py)",
  spacious: "14px",
};

function ToneDataTableInner<T>(
  {
    data,
    columns,
    getRowId,
    searchKeys,
    searchPlaceholder,
    facets = [],
    selectable = false,
    density = "default",
    pageSize: initialPageSize = 10,
    onRowClick,
    bulkActions,
    emptyTitle,
    emptyDescription,
    emptyAction,
    error,
    onRetry,
    locale: localeProp,
    mobileView = "cards",
    forceMobileView = false,
    manual = false,
    totalCount,
    page: controlledPage,
    onPageChange,
    onPageSizeChange,
    sort: controlledSort,
    onSortChange,
    searchValue: controlledSearchValue,
    onSearchChange,
    facetValues: controlledFacetValues,
    onFacetValuesChange,
    selectedIds: controlledSelectedIds,
    onSelectionChange,
    loading = false,
    enableColumnVisibility = false,
    className = "",
  }: ToneDataTableProps<T>,
  ref: React.ForwardedRef<HTMLDivElement>,
) {
  const locale = useToneLocale(localeProp);
  const isZh = isToneZhLocale(locale);
  const isMobile = useToneIsMobile();
  const { containerRef, isCompact } = useToneContainerBelow(
    540,
    mobileView === "cards" && !forceMobileView,
  );
  const renderCards = (forceMobileView || isMobile || isCompact) && mobileView === "cards";

  const scrollWrapRef = React.useRef<HTMLDivElement | null>(null);
  const [scrollCue, setScrollCue] = React.useState<{ start: boolean; end: boolean }>({
    start: false,
    end: false,
  });

  const updateScrollCue = React.useCallback(() => {
    const el = scrollWrapRef.current;
    if (!el) return;
    const overflow = el.scrollWidth - el.clientWidth;
    if (overflow <= 1) {
      setScrollCue((prev) => (prev.start || prev.end ? { start: false, end: false } : prev));
      return;
    }
    const isRtl = typeof window !== "undefined" && window.getComputedStyle(el).direction === "rtl";
    const normStart = isRtl ? Math.abs(el.scrollLeft) : el.scrollLeft;
    const nextStart = normStart > 2;
    const nextEnd = normStart < overflow - 2;
    setScrollCue((prev) =>
      prev.start === nextStart && prev.end === nextEnd ? prev : { start: nextStart, end: nextEnd },
    );
  }, []);

  React.useEffect(() => {
    const el = scrollWrapRef.current;
    if (!el || renderCards) return;
    updateScrollCue();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(updateScrollCue);
    ro.observe(el);
    const tbl = el.querySelector("table");
    if (tbl) ro.observe(tbl);
    return () => ro.disconnect();
  }, [renderCards, updateScrollCue]);

  const setRootRef = React.useCallback(
    (node: HTMLDivElement | null) => {
      containerRef(node);
      if (typeof ref === "function") ref(node);
      else if (ref) ref.current = node;
    },
    [containerRef, ref],
  );

  const [internalQuery, setInternalQuery] = React.useState("");
  const [internalFacetValues, setInternalFacetValues] = React.useState<Record<string, string[]>>(
    {},
  );
  const [internalSort, setInternalSort] = React.useState<ToneDataTableSort | null>(null);
  const [internalSelectedIds, setInternalSelectedIds] = React.useState<string[]>([]);
  const [internalPage, setInternalPage] = React.useState(1);
  const [internalPageSize, setInternalPageSize] = React.useState(initialPageSize);
  const [hiddenColIds, setHiddenColIds] = React.useState<Record<string, boolean>>({});

  React.useEffect(() => {
    setInternalPageSize(initialPageSize);
  }, [initialPageSize]);

  const isSearchControlled = controlledSearchValue !== undefined;
  const query = isSearchControlled ? controlledSearchValue : internalQuery;
  const [searchDraft, setSearchDraft] = React.useState<string | null>(null);
  const searchComposingRef = React.useRef(false);
  const displayedQuery = searchDraft ?? query;

  const isFacetsControlled = controlledFacetValues !== undefined;
  const facetValues = isFacetsControlled ? controlledFacetValues : internalFacetValues;
  const updateFacetValues = React.useCallback(
    (next: Record<string, string[]>) => {
      if (!isFacetsControlled) setInternalFacetValues(next);
      onFacetValuesChange?.(next);
    },
    [isFacetsControlled, onFacetValuesChange],
  );

  const isSortControlled = controlledSort !== undefined;
  const sort = isSortControlled ? controlledSort : internalSort;

  const isPageControlled = controlledPage !== undefined;
  const page = isPageControlled ? controlledPage : internalPage;
  const activePageSize = onPageSizeChange ? initialPageSize : internalPageSize;

  const isSelectionControlled = controlledSelectedIds !== undefined;
  const rawSelectedIds = isSelectionControlled ? controlledSelectedIds : internalSelectedIds;

  const handlePageChange = React.useCallback(
    (nextPage: number) => {
      if (!isPageControlled) setInternalPage(nextPage);
      onPageChange?.(nextPage);
    },
    [isPageControlled, onPageChange],
  );

  const handlePageSizeChange = React.useCallback(
    (nextSize: number) => {
      if (!onPageSizeChange) setInternalPageSize(nextSize);
      onPageSizeChange?.(nextSize);
      handlePageChange(1);
    },
    [onPageSizeChange, handlePageChange],
  );

  const handleQueryChange = React.useCallback(
    (nextQuery: string) => {
      if (!isSearchControlled) setInternalQuery(nextQuery);
      onSearchChange?.(nextQuery);
      handlePageChange(1);
    },
    [isSearchControlled, onSearchChange, handlePageChange],
  );

  const activeDataIds = React.useMemo(() => new Set(data.map(getRowId)), [data, getRowId]);
  const validSelectedIds = React.useMemo(
    () => (manual ? rawSelectedIds : rawSelectedIds.filter((id) => activeDataIds.has(id))),
    [manual, rawSelectedIds, activeDataIds],
  );
  const selectedSet = React.useMemo(() => new Set(validSelectedIds), [validSelectedIds]);

  const updateSelectedIds = React.useCallback(
    (updater: (prev: string[]) => string[]) => {
      const next = updater(validSelectedIds);
      if (!isSelectionControlled) setInternalSelectedIds(next);
      onSelectionChange?.(next);
    },
    [validSelectedIds, isSelectionControlled, onSelectionChange],
  );

  const clearSelection = React.useCallback(() => {
    updateSelectedIds(() => []);
  }, [updateSelectedIds]);

  const resetAllFilters = React.useCallback(() => {
    searchComposingRef.current = false;
    setSearchDraft(null);
    if (!isSearchControlled) setInternalQuery("");
    onSearchChange?.("");
    updateFacetValues({});
    handlePageChange(1);
  }, [isSearchControlled, onSearchChange, updateFacetValues, handlePageChange]);

  // Avoid misleading page-only counts in manual/server-side mode
  const facetCounts = React.useMemo(() => {
    if (manual) return null;
    const result: Record<string, Record<string, number>> = {};
    for (const facet of facets) {
      const counts: Record<string, number> = {};
      for (const row of data) {
        const val = facet.getValue(row);
        counts[val] = (counts[val] ?? 0) + 1;
      }
      result[facet.id] = counts;
    }
    return result;
  }, [manual, data, facets]);

  const facetFilteredData = React.useMemo(() => {
    if (manual) return [...data];
    if (facets.length === 0) return [...data];
    return data.filter((row) => {
      for (const facet of facets) {
        const activeVals = facetValues[facet.id];
        if (activeVals && activeVals.length > 0) {
          if (!activeVals.includes(facet.getValue(row))) return false;
        }
      }
      return true;
    });
  }, [manual, data, facets, facetValues]);

  const safePageSize = Math.max(1, activePageSize);

  const searchFilteredData = React.useMemo(() => {
    if (manual) return facetFilteredData;
    const q = query.trim().toLowerCase();
    if (!q || !searchKeys || searchKeys.length === 0) return facetFilteredData;
    return facetFilteredData.filter((row) =>
      searchKeys.some((k) =>
        String(row[k] ?? "")
          .toLowerCase()
          .includes(q),
      ),
    );
  }, [manual, facetFilteredData, query, searchKeys]);

  const sortedData = React.useMemo(() => {
    if (manual || !sort) return searchFilteredData;
    const col = columns.find((c) => c.id === sort.id);
    if (!col?.sortable || !col.sortValue) return searchFilteredData;
    const getVal = col.sortValue;
    const mult = sort.dir === "desc" ? -1 : 1;
    return [...searchFilteredData].sort((a, b) => {
      const av = getVal(a);
      const bv = getVal(b);
      if (typeof av === "number" && typeof bv === "number") return (av - bv) * mult;
      return String(av).localeCompare(String(bv)) * mult;
    });
  }, [manual, searchFilteredData, sort, columns]);

  const filteredRowCount = manual ? data.length : sortedData.length;
  const totalItems = totalCount ?? filteredRowCount;
  const pageCount = Math.max(1, Math.ceil(totalItems / safePageSize));
  const currentPage = Math.min(Math.max(1, page), pageCount);

  const pageRows = React.useMemo(() => {
    if (manual) return [...data];
    const start = (currentPage - 1) * safePageSize;
    return sortedData.slice(start, start + safePageSize);
  }, [manual, data, sortedData, currentPage, safePageSize]);

  const hasFilters =
    query.trim().length > 0 || Object.values(facetValues).some((arr) => arr.length > 0);
  const showSearch = Boolean(
    (searchKeys && searchKeys.length > 0) || isSearchControlled || onSearchChange,
  );

  const toggleableColumns = React.useMemo(
    () => columns.filter((col) => col.header.trim().length > 0),
    [columns],
  );

  const visibleColumns = React.useMemo(() => {
    const visible = columns.filter((col) => !hiddenColIds[col.id]);
    return visible.length > 0 ? visible : columns.slice(0, 1);
  }, [columns, hiddenColIds]);

  const hiddenCount = React.useMemo(
    () => toggleableColumns.filter((col) => hiddenColIds[col.id]).length,
    [toggleableColumns, hiddenColIds],
  );

  const allOnPageSelected =
    pageRows.length > 0 && pageRows.every((r) => selectedSet.has(getRowId(r)));
  const someOnPageSelected =
    !allOnPageSelected && pageRows.some((r) => selectedSet.has(getRowId(r)));

  const toggleSort = (colId: string) => {
    const next: ToneDataTableSort | null =
      !sort || sort.id !== colId
        ? { id: colId, dir: "asc" }
        : sort.dir === "asc"
          ? { id: colId, dir: "desc" }
          : null;
    if (!isSortControlled) setInternalSort(next);
    onSortChange?.(next);
  };

  const titleCol = visibleColumns[0];
  const restCols = visibleColumns.slice(1);
  const actionCols = restCols.filter(
    (col) => !col.header.trim() || col.id === "actions" || col.id === "action",
  );
  const detailCols = restCols.filter(
    (col) => col.header.trim().length > 0 && col.id !== "actions" && col.id !== "action",
  );

  const hasError = Boolean(error);
  const errorMessage =
    typeof error === "string" && error.trim().length > 0
      ? error
      : isZh
        ? "数据加载失败，请稍后重试"
        : "Failed to load data. Please retry.";

  const rowPadY = DENSITY_ROW_PAD[density];
  const headerHeight = density === "compact" ? "h-8" : density === "spacious" ? "h-11" : "h-9";
  const skeletonRowCount = Math.max(1, Math.min(safePageSize, 5));
  const pageSizeOptions = React.useMemo(
    () => Array.from(new Set([initialPageSize, safePageSize, 5, 10, 20, 50])).sort((a, b) => a - b),
    [initialPageSize, safePageSize],
  );
  const showPagination = manual
    ? totalItems > safePageSize || pageCount > 1 || currentPage > 1 || Boolean(onPageSizeChange)
    : totalItems > Math.min(initialPageSize, safePageSize) || pageCount > 1;

  const resolvedEmptyAction =
    emptyAction ??
    (hasFilters ? (
      <ToneButton variant="secondary" size="sm" onClick={resetAllFilters}>
        {isZh ? "重置筛选" : "Reset filters"}
      </ToneButton>
    ) : undefined);

  const errorBlock = (
    <div
      role="alert"
      className="flex flex-col items-center justify-center gap-2.5 px-4 py-8 text-center"
    >
      <AlertCircle
        size={20}
        strokeWidth={TONE_ICON_STROKE}
        absoluteStrokeWidth
        aria-hidden="true"
        className="text-[var(--tone-danger)]"
      />
      <p className="text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-danger-ink)]">
        {errorMessage}
      </p>
      {onRetry && (
        <ToneButton variant="secondary" size="sm" onClick={onRetry}>
          <RotateCw size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          <span>{isZh ? "重试" : "Retry"}</span>
        </ToneButton>
      )}
    </div>
  );

  return (
    <div
      ref={setRootRef}
      data-slot="data-table"
      data-density={density}
      className={toneCn("tone-container @container min-w-0 space-y-3", className)}
    >
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
          {showSearch && (
            <ToneInput
              size="sm"
              value={displayedQuery}
              onCompositionStart={() => {
                searchComposingRef.current = true;
              }}
              onCompositionEnd={(e) => {
                searchComposingRef.current = false;
                setSearchDraft(null);
                handleQueryChange(e.currentTarget.value);
              }}
              onChange={(e) => {
                const nextVal = e.target.value;
                if (searchComposingRef.current || (e.nativeEvent as InputEvent).isComposing) {
                  setSearchDraft(nextVal);
                  return;
                }
                setSearchDraft(null);
                handleQueryChange(nextVal);
              }}
              onKeyDown={(e) => {
                if (isImeComposing(e) || searchComposingRef.current) return;
                if (e.key === "Escape" && displayedQuery) {
                  e.preventDefault();
                  setSearchDraft(null);
                  handleQueryChange("");
                }
              }}
              clearable
              onClear={() => {
                searchComposingRef.current = false;
                setSearchDraft(null);
                handleQueryChange("");
              }}
              locale={locale}
              leadingIcon={<Search size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />}
              placeholder={searchPlaceholder ?? (isZh ? "筛选..." : "Filter...")}
              wrapperClassName={renderCards ? "w-full sm:w-56" : "w-44 sm:w-56"}
            />
          )}
          {facets.map((facet) => (
            <div key={facet.id} className="w-full shrink-0 sm:w-44">
              <ToneCombobox
                multiple
                label={facet.label}
                locale={locale}
                value={facetValues[facet.id] ?? []}
                onChange={(next) => {
                  updateFacetValues({
                    ...facetValues,
                    [facet.id]: Array.isArray(next) ? next : [next],
                  });
                  handlePageChange(1);
                }}
                options={facet.options.map((opt) => ({
                  ...opt,
                  ...(facetCounts ? { count: facetCounts[facet.id]?.[opt.value] ?? 0 } : {}),
                }))}
              />
            </div>
          ))}
          {hasFilters && (
            <ToneButton variant="ghost" size="sm" onClick={resetAllFilters}>
              <span>{isZh ? "重置" : "Reset"}</span>
              <X size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </ToneButton>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {enableColumnVisibility && toggleableColumns.length > 0 && (
            <TonePopover
              side="bottom"
              align="end"
              className="w-52 p-2"
              trigger={
                <ToneButton
                  variant="secondary"
                  size="sm"
                  aria-label={isZh ? "列显示设置" : "Toggle columns"}
                >
                  <SlidersHorizontal size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  <span>{isZh ? "列" : "Columns"}</span>
                  {hiddenCount > 0 && (
                    <span className="tone-tabular text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                      {toggleableColumns.length - hiddenCount}/{toggleableColumns.length}
                    </span>
                  )}
                </ToneButton>
              }
            >
              <div className="space-y-1.5">
                <div className="flex items-center justify-between px-1 pb-1 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)]">
                  <span>{isZh ? "显示列" : "Visible columns"}</span>
                  {hiddenCount > 0 && (
                    <button
                      type="button"
                      onClick={() => setHiddenColIds({})}
                      className="tone-focus tone-touch-target cursor-pointer rounded-[var(--tone-radius-sm)] text-[var(--tone-ink)] hover:underline"
                    >
                      {isZh ? "重置" : "Reset"}
                    </button>
                  )}
                </div>
                <div className="space-y-1">
                  {toggleableColumns.map((col) => {
                    const isVisible = !hiddenColIds[col.id];
                    const isLastVisible =
                      isVisible &&
                      visibleColumns.filter((c) => c.header.trim().length > 0).length <= 1;
                    return (
                      <div
                        key={col.id}
                        className="rounded-[var(--tone-radius-sm)] px-1.5 py-1 hover:bg-[var(--tone-bg-hover)]"
                      >
                        <ToneCheckbox
                          label={col.header}
                          checked={isVisible}
                          disabled={isLastVisible}
                          onCheckedChange={(checked) => {
                            setHiddenColIds((prev) => ({
                              ...prev,
                              [col.id]: !checked,
                            }));
                          }}
                        />
                      </div>
                    );
                  })}
                </div>
              </div>
            </TonePopover>
          )}

          <ToneFloatingBar
            open={selectable && validSelectedIds.length > 0}
            count={validSelectedIds.length}
            label={isZh ? "项已选" : "selected"}
            locale={locale}
            onClear={clearSelection}
          >
            {bulkActions?.(validSelectedIds, clearSelection)}
          </ToneFloatingBar>
        </div>
      </div>

      {/* Cards (Mobile Adaptive) vs Table (Desktop / Scroll) */}
      {renderCards ? (
        <div className="space-y-2.5" aria-busy={loading || undefined}>
          {selectable && !loading && !hasError && pageRows.length > 0 && (
            <div className="flex items-center justify-between px-1">
              <ToneCheckbox
                label={isZh ? "全选本页" : "Select page"}
                checked={allOnPageSelected ? true : someOnPageSelected ? "indeterminate" : false}
                onCheckedChange={(checked) => {
                  const ids = pageRows.map(getRowId);
                  updateSelectedIds((prev) =>
                    checked
                      ? Array.from(new Set([...prev, ...ids]))
                      : prev.filter((id) => !ids.includes(id)),
                  );
                }}
              />
              <span className="tone-tabular text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                {totalItems} {isZh ? "项" : "items"}
              </span>
            </div>
          )}

          {hasError ? (
            <div data-slot="data-table-surface" className="tone-card">
              {errorBlock}
            </div>
          ) : loading ? (
            Array.from({ length: skeletonRowCount }).map((_, idx) => (
              <div
                key={`card-skel-${idx}`}
                data-slot="data-table-card"
                data-tone-loading="true"
                className="tone-card min-w-0 space-y-3 p-3.5"
              >
                <div className="flex items-center justify-between gap-3">
                  <ToneSkeleton className="h-4 w-2/5" />
                  <ToneSkeleton className="h-4 w-16" />
                </div>
                <div className="space-y-2 border-t border-[var(--tone-border-subtle)] pt-2.5">
                  <div className="flex items-center justify-between gap-3">
                    <ToneSkeleton className="h-3.5 w-16" />
                    <ToneSkeleton className="h-3.5 w-24" />
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <ToneSkeleton className="h-3.5 w-20" />
                    <ToneSkeleton className="h-3.5 w-20" />
                  </div>
                </div>
              </div>
            ))
          ) : pageRows.length === 0 ? (
            <ToneEmptyState
              title={emptyTitle ?? (isZh ? "暂无匹配记录" : "No results")}
              description={emptyDescription}
              action={resolvedEmptyAction}
            />
          ) : (
            pageRows.map((row) => {
              const rowId = getRowId(row);
              const isSelected = selectedSet.has(rowId);
              return (
                <div
                  key={rowId}
                  data-slot="data-table-card"
                  role={onRowClick ? "button" : undefined}
                  tabIndex={onRowClick ? 0 : undefined}
                  onClick={
                    onRowClick
                      ? (e) => {
                          const target = e.target as HTMLElement;
                          if (
                            target !== e.currentTarget &&
                            target.closest("button, a, input, select, textarea")
                          ) {
                            return;
                          }
                          onRowClick(row);
                        }
                      : undefined
                  }
                  onKeyDown={
                    onRowClick
                      ? (e) => {
                          if (isImeComposing(e)) return;
                          const target = e.target as HTMLElement;
                          if (
                            target !== e.currentTarget &&
                            target.closest("button, a, input, select, textarea")
                          ) {
                            return;
                          }
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            onRowClick(row);
                          }
                        }
                      : undefined
                  }
                  className={toneCn(
                    "tone-card min-w-0 p-3.5 text-[var(--tone-ink)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                    isSelected && "border-[var(--tone-primary)] bg-[var(--tone-bg-selected)]",
                    onRowClick && "tone-hover-card tone-focus cursor-pointer",
                  )}
                >
                  {/* Card Title Row */}
                  <div className="flex items-center justify-between gap-2.5">
                    <div className="flex min-w-0 flex-1 items-center gap-2.5">
                      {selectable && (
                        <div className="inline-flex shrink-0" onClick={(e) => e.stopPropagation()}>
                          <ToneCheckbox
                            ariaLabel={isZh ? `选择 ${rowId}` : `Select ${rowId}`}
                            checked={isSelected}
                            onCheckedChange={(checked) =>
                              updateSelectedIds((prev) =>
                                checked
                                  ? Array.from(new Set([...prev, rowId]))
                                  : prev.filter((id) => id !== rowId),
                              )
                            }
                          />
                        </div>
                      )}
                      {titleCol && (
                        <div className="min-w-0 flex-1 text-[length:var(--tone-text-base)] font-medium text-[var(--tone-ink)]">
                          {titleCol.cell(row)}
                        </div>
                      )}
                    </div>
                    {actionCols.length > 0 && (
                      <div
                        className="flex shrink-0 items-center gap-1"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {actionCols.map((col) => (
                          <React.Fragment key={col.id}>{col.cell(row)}</React.Fragment>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Key-Value Details */}
                  {detailCols.length > 0 && (
                    <dl className="mt-2.5 divide-y divide-[var(--tone-border-subtle)] border-t border-[var(--tone-border-subtle)] pt-1.5">
                      {detailCols.map((col) => (
                        <div
                          key={col.id}
                          className="flex items-center justify-between gap-3 py-1.5 text-[length:var(--tone-text-sm)]"
                        >
                          <dt className="shrink-0 text-[var(--tone-ink-muted)]">{col.header}</dt>
                          <dd className="min-w-0 truncate text-end font-medium text-[var(--tone-ink)]">
                            {col.cell(row)}
                          </dd>
                        </div>
                      ))}
                    </dl>
                  )}
                </div>
              );
            })
          )}
        </div>
      ) : (
        <div data-slot="data-table-surface" className="tone-card relative">
          <div
            ref={scrollWrapRef}
            onScroll={updateScrollCue}
            className="tone-scrollbar overflow-x-auto rounded-[inherit]"
          >
            <table className="tone-tabular w-full border-collapse text-start text-[length:var(--tone-text-caption)]">
              <thead>
                <tr
                  className={toneCn(
                    headerHeight,
                    "border-b border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-secondary)]",
                  )}
                >
                  {selectable && (
                    <th scope="col" className="w-11 px-3">
                      <ToneCheckbox
                        ariaLabel={isZh ? "全选本页" : "Select all"}
                        disabled={loading || hasError}
                        checked={
                          allOnPageSelected ? true : someOnPageSelected ? "indeterminate" : false
                        }
                        onCheckedChange={(checked) => {
                          const ids = pageRows.map(getRowId);
                          updateSelectedIds((prev) =>
                            checked
                              ? Array.from(new Set([...prev, ...ids]))
                              : prev.filter((id) => !ids.includes(id)),
                          );
                        }}
                      />
                    </th>
                  )}
                  {visibleColumns.map((col) => {
                    const isSortable = Boolean(col.sortable && (manual || col.sortValue));
                    const missingSortValue = Boolean(col.sortable && !manual && !col.sortValue);
                    const ariaSort: React.AriaAttributes["aria-sort"] = isSortable
                      ? sort?.id === col.id
                        ? sort.dir === "asc"
                          ? "ascending"
                          : "descending"
                        : "none"
                      : undefined;

                    return (
                      <th
                        key={col.id}
                        scope="col"
                        aria-sort={ariaSort}
                        data-sort-disabled={missingSortValue ? "true" : undefined}
                        className={toneCn(
                          "px-3 font-medium whitespace-nowrap",
                          col.align === "right" ? "text-end" : "text-start",
                          col.hideBelowMd && "hidden md:table-cell",
                        )}
                      >
                        {isSortable ? (
                          <button
                            type="button"
                            onClick={() => toggleSort(col.id)}
                            className={toneCn(
                              "tone-focus inline-flex cursor-pointer items-center gap-1 rounded-[var(--tone-radius-sm)] px-1 py-0.5 hover:text-[var(--tone-ink)]",
                              density !== "compact" && "tone-touch-target",
                              col.align === "right" && "flex-row-reverse",
                            )}
                          >
                            <span>{col.header}</span>
                            {sort?.id === col.id ? (
                              <ArrowUp
                                size={12}
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                                className={toneCn(
                                  "transition-transform duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                                  sort.dir === "desc" && "rotate-180",
                                )}
                              />
                            ) : (
                              <ArrowUpDown
                                size={12}
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                                className="text-[var(--tone-ink-muted)]"
                              />
                            )}
                          </button>
                        ) : (
                          col.header
                        )}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody
                aria-busy={loading || undefined}
                className="divide-y divide-[var(--tone-border-subtle)]"
              >
                {hasError ? (
                  <tr>
                    <td colSpan={visibleColumns.length + (selectable ? 1 : 0)} className="p-4">
                      {errorBlock}
                    </td>
                  </tr>
                ) : loading ? (
                  Array.from({ length: skeletonRowCount }).map((_, rowIdx) => (
                    <tr key={`row-skel-${rowIdx}`} data-tone-loading="true">
                      {selectable && (
                        <td
                          className="w-11 px-3"
                          style={{ paddingTop: rowPadY, paddingBottom: rowPadY }}
                        >
                          <ToneSkeleton className="h-4 w-4 rounded-[var(--tone-radius-sm)]" />
                        </td>
                      )}
                      {visibleColumns.map((col, colIdx) => (
                        <td
                          key={col.id}
                          style={{ paddingTop: rowPadY, paddingBottom: rowPadY }}
                          className={toneCn(
                            "px-3 whitespace-nowrap",
                            col.align === "right" ? "text-end" : "text-start",
                            col.hideBelowMd && "hidden md:table-cell",
                          )}
                        >
                          <ToneSkeleton
                            className={toneCn(
                              "h-4",
                              colIdx === 0
                                ? "w-32"
                                : col.align === "right"
                                  ? "ms-auto w-16"
                                  : "w-24",
                            )}
                          />
                        </td>
                      ))}
                    </tr>
                  ))
                ) : pageRows.length === 0 ? (
                  <tr>
                    <td colSpan={visibleColumns.length + (selectable ? 1 : 0)} className="p-6">
                      <ToneEmptyState
                        title={emptyTitle ?? (isZh ? "暂无匹配记录" : "No results")}
                        description={emptyDescription}
                        action={resolvedEmptyAction}
                        className="bg-transparent"
                      />
                    </td>
                  </tr>
                ) : (
                  pageRows.map((row) => {
                    const rowId = getRowId(row);
                    const isSelected = selectedSet.has(rowId);
                    return (
                      <tr
                        key={rowId}
                        tabIndex={onRowClick ? 0 : undefined}
                        onClick={
                          onRowClick
                            ? (e) => {
                                const target = e.target as HTMLElement;
                                if (
                                  target !== e.currentTarget &&
                                  target.closest("button, a, input, select, textarea")
                                ) {
                                  return;
                                }
                                onRowClick(row);
                              }
                            : undefined
                        }
                        onKeyDown={
                          onRowClick
                            ? (e) => {
                                if (isImeComposing(e)) return;
                                const target = e.target as HTMLElement;
                                if (
                                  target !== e.currentTarget &&
                                  target.closest("button, a, input, select, textarea")
                                ) {
                                  return;
                                }
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  onRowClick(row);
                                }
                              }
                            : undefined
                        }
                        className={toneCn(
                          "transition-colors duration-[var(--tone-dur-instant)]",
                          isSelected
                            ? "bg-[var(--tone-bg-selected)]"
                            : "hover:bg-[var(--tone-bg-hover)]",
                          onRowClick && "tone-focus cursor-pointer",
                        )}
                      >
                        {selectable && (
                          <td
                            className="w-11 px-3"
                            style={{ paddingTop: rowPadY, paddingBottom: rowPadY }}
                            onClick={(e) => e.stopPropagation()}
                          >
                            <ToneCheckbox
                              ariaLabel={isZh ? `选择 ${rowId}` : `Select ${rowId}`}
                              checked={isSelected}
                              onCheckedChange={(checked) =>
                                updateSelectedIds((prev) =>
                                  checked
                                    ? Array.from(new Set([...prev, rowId]))
                                    : prev.filter((id) => id !== rowId),
                                )
                              }
                            />
                          </td>
                        )}
                        {visibleColumns.map((col) => (
                          <td
                            key={col.id}
                            style={{ paddingTop: rowPadY, paddingBottom: rowPadY }}
                            className={toneCn(
                              "px-3 whitespace-nowrap",
                              col.align === "right" ? "text-end" : "text-start",
                              col.hideBelowMd && "hidden md:table-cell",
                            )}
                          >
                            {col.cell(row)}
                          </td>
                        ))}
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
          {scrollCue.start && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 start-0 w-6 rounded-s-[inherit] bg-gradient-to-r from-[var(--tone-bg-card)] to-transparent rtl:bg-gradient-to-l"
            />
          )}
          {scrollCue.end && (
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 end-0 w-6 rounded-e-[inherit] bg-gradient-to-l from-[var(--tone-bg-card)] to-transparent rtl:bg-gradient-to-r"
            />
          )}
        </div>
      )}

      {/* Pagination */}
      {showPagination && (
        <TonePagination
          page={currentPage}
          pageCount={pageCount}
          onPageChange={handlePageChange}
          pageSize={safePageSize}
          pageSizeOptions={pageSizeOptions}
          onPageSizeChange={handlePageSizeChange}
          totalItems={totalItems}
          locale={locale}
        />
      )}
    </div>
  );
}

export const ToneDataTable = React.forwardRef(ToneDataTableInner) as <T>(
  props: ToneDataTableProps<T> & { ref?: React.ForwardedRef<HTMLDivElement> },
) => React.ReactElement | null;

(ToneDataTable as { displayName?: string }).displayName = "ToneDataTable";

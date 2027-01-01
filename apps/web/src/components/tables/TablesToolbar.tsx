import {
  BarChart3,
  Calendar,
  ClipboardList,
  GanttChart,
  Kanban,
  LayoutGrid,
  Plus,
  Search,
  SlidersHorizontal,
  Table2,
  X,
} from 'lucide-react';
import type {
  TableFieldView,
  TableSummary,
  TableViewConfig,
  TableViewKind,
} from '../../api/types';
import { TABLE_VIEW_TABS } from '../../hooks/tables/tableContract';
import type { RowViewMode, TablesPopoverState } from '../../hooks/useTables';
import { TableSavedViewsPopover } from './TableSavedViewsPopover';
import { TablesToolbarMorePopover } from './TablesToolbarMorePopover';
import { useSidePaneOptional } from '../../shell/sidepane';

export interface TablesToolbarProps {
  table: TableSummary;
  fields: TableFieldView[];
  savedViews: TableViewConfig[];
  activeViewId: string | null;
  activeViewKind: TableViewKind;
  hierarchyEnabled: boolean;
  viewLocked: boolean;
  viewOwnerUserId: string | null;
  currentUserId: string | null;
  hiddenFields: string[];
  savingViews: boolean;
  onSelectSavedView: (viewId: string) => void;
  onSelectViewKind: (kind: TableViewKind) => void;
  onSaveCurrentView: (customName?: string) => Promise<boolean>;
  onDeleteSavedView: (viewId: string) => Promise<boolean>;
  onToggleHierarchy: () => void;
  onToggleViewLock: () => Promise<void>;
  onTogglePersonalView: (currentUserId: string | null) => Promise<void>;
  onToggleFieldVisibility: (fieldKey: string) => void;
  onResetVisibleFields: () => void;
  queryInput: string;
  onQueryInputChange: (val: string) => void;
  onQueryCompositionStart: () => void;
  onQueryCompositionEnd: (val: string) => void;
  onClearQuerySearch: () => void;
  sortField: string;
  sortDir: 'asc' | 'desc';
  onSortFieldChange: (fieldKey: string) => void;
  onToggleSortDir: () => void;
  filterBarOpen: boolean;
  activeFilterCount: number;
  onToggleFilterBar: () => void;
  rowViewMode: RowViewMode;
  onChangeRowViewMode: (mode: RowViewMode) => void;
  popover: TablesPopoverState;
  onSetMoreActionsOpen: (open: boolean) => void;
  onSetViewsMenuOpen: (open: boolean) => void;
  onSetColumnsVisibilityOpen: (open: boolean) => void;
  exportingCsv: boolean;
  exportingObsidian: boolean;
  onOpenCreateField: () => void;
  onOpenImport: () => void;
  onExportCsv: () => void;
  onExportObsidian: () => void;
  onOpenCreateRecord: () => void;
}

function renderViewIcon(kind: TableViewKind) {
  switch (kind) {
    case 'grid':
      return <Table2 size={12} strokeWidth={1.8} />;
    case 'kanban':
      return <Kanban size={12} strokeWidth={1.8} />;
    case 'calendar':
      return <Calendar size={12} strokeWidth={1.8} />;
    case 'gallery':
      return <LayoutGrid size={12} strokeWidth={1.8} />;
    case 'gantt':
      return <GanttChart size={12} strokeWidth={1.8} />;
    case 'form':
      return <ClipboardList size={12} strokeWidth={1.8} />;
    case 'dashboard':
      return <BarChart3 size={12} strokeWidth={1.8} />;
  }
}

export function TablesToolbar(props: TablesToolbarProps) {
  const sidePane = useSidePaneOptional();
  const {
    table,
    savedViews,
    activeViewId,
    activeViewKind,
    viewLocked,
    viewOwnerUserId,
    currentUserId,
    savingViews,
    onSelectSavedView,
    onSelectViewKind,
    onSaveCurrentView,
    onDeleteSavedView,
    onToggleViewLock,
    onTogglePersonalView,
    queryInput,
    onQueryInputChange,
    onQueryCompositionStart,
    onQueryCompositionEnd,
    onClearQuerySearch,
    filterBarOpen,
    activeFilterCount,
    onToggleFilterBar,
    popover,
    onSetViewsMenuOpen,
    onOpenCreateRecord,
  } = props;

  return (
    <header className="tables-topbar">
      <div className="tables-topbar-left">
        <div className="tables-topbar-title-col">
          <h2 className="tables-topbar-title" title={table.name}>
            {table.name}
          </h2>
          {table.description ? (
            <span className="tables-topbar-desc" title={table.description}>
              {table.description}
            </span>
          ) : null}
        </div>

        <div className="tables-view-switcher" role="tablist" aria-label="数据表视图切换">
          {TABLE_VIEW_TABS.map((tab) => {
            const active = activeViewKind === tab.kind;
            return (
              <button
                key={tab.kind}
                type="button"
                role="tab"
                aria-selected={active}
                className={`tables-view-tab${active ? ' is-active' : ''}`}
                onClick={() => onSelectViewKind(tab.kind)}
                title={tab.label}
              >
                {renderViewIcon(tab.kind)}
                <span className="tables-view-tab-label">{tab.label}</span>
              </button>
            );
          })}
        </div>

        <TableSavedViewsPopover
          open={popover.kind === 'views_menu'}
          onOpenChange={onSetViewsMenuOpen}
          savedViews={savedViews}
          activeViewId={activeViewId}
          viewLocked={viewLocked}
          viewOwnerUserId={viewOwnerUserId}
          currentUserId={currentUserId}
          savingViews={savingViews}
          onSelectSavedView={onSelectSavedView}
          onSaveCurrentView={onSaveCurrentView}
          onDeleteSavedView={onDeleteSavedView}
          onToggleViewLock={onToggleViewLock}
          onTogglePersonalView={onTogglePersonalView}
        />
      </div>

      <div className="tables-topbar-controls">
        <div className="tables-toolbar-search">
          <Search
            size={13}
            strokeWidth={1.75}
            className="tables-toolbar-search-icon"
            aria-hidden="true"
          />
          <input
            type="text"
            className="tables-toolbar-search-input"
            value={queryInput}
            placeholder="搜索记录…"
            aria-label="搜索记录"
            onChange={(e) => onQueryInputChange(e.target.value)}
            onCompositionStart={onQueryCompositionStart}
            onCompositionEnd={(e) => onQueryCompositionEnd(e.currentTarget.value)}
          />
          {queryInput ? (
            <button
              type="button"
              className="tables-toolbar-search-clear"
              aria-label="清除搜索"
              onClick={onClearQuerySearch}
            >
              <X size={12} strokeWidth={1.75} />
            </button>
          ) : null}
        </div>

        <button
          type="button"
          className={`tables-btn-secondary${filterBarOpen || activeFilterCount > 0 ? ' is-active' : ''}`}
          onClick={onToggleFilterBar}
          aria-expanded={filterBarOpen}
          title="展开或收起组合筛选栏"
        >
          <SlidersHorizontal size={13} strokeWidth={1.75} />
          <span className="tables-btn-label-md">
            {activeFilterCount > 0 ? `筛选 (${activeFilterCount})` : '筛选'}
          </span>
        </button>

        <TablesToolbarMorePopover
          {...props}
          onOpenInSidePane={
            sidePane
              ? () =>
                  sidePane.openSidePaneTab({
                    kind: 'workspace_table',
                    title: table.name,
                    uri: `fdb://${table.space_id}/tables/${table.id}`,
                    payload: { tableId: table.id },
                  })
              : undefined
          }
        />

        <button type="button" className="tables-btn-primary" onClick={onOpenCreateRecord}>
          <Plus size={14} strokeWidth={2} />
          <span>新增记录</span>
        </button>
      </div>
    </header>
  );
}

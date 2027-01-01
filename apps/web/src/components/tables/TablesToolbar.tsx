import {
  AppWindow,
  ArrowUpDown,
  BarChart3,
  Calendar,
  Download,
  FileText,
  Kanban,
  LayoutGrid,
  MoreHorizontal,
  PanelRight,
  Plus,
  Search,
  SlidersHorizontal,
  Table2,
  Upload,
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
import { Popover, Select } from '../../primitives';
import { TableSavedViewsPopover } from './TableSavedViewsPopover';

export interface TablesToolbarProps {
  table: TableSummary;
  fields: TableFieldView[];
  savedViews: TableViewConfig[];
  activeViewId: string | null;
  activeViewKind: TableViewKind;
  savingViews: boolean;
  onSelectSavedView: (viewId: string) => void;
  onSelectViewKind: (kind: TableViewKind) => void;
  onSaveCurrentView: (customName?: string) => Promise<boolean>;
  onDeleteSavedView: (viewId: string) => Promise<boolean>;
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
    case 'dashboard':
      return <BarChart3 size={12} strokeWidth={1.8} />;
  }
}

export function TablesToolbar({
  table,
  fields,
  savedViews,
  activeViewId,
  activeViewKind,
  savingViews,
  onSelectSavedView,
  onSelectViewKind,
  onSaveCurrentView,
  onDeleteSavedView,
  queryInput,
  onQueryInputChange,
  onQueryCompositionStart,
  onQueryCompositionEnd,
  onClearQuerySearch,
  sortField,
  sortDir,
  onSortFieldChange,
  onToggleSortDir,
  filterBarOpen,
  activeFilterCount,
  onToggleFilterBar,
  rowViewMode,
  onChangeRowViewMode,
  popover,
  onSetMoreActionsOpen,
  onSetViewsMenuOpen,
  exportingCsv,
  exportingObsidian,
  onOpenCreateField,
  onOpenImport,
  onExportCsv,
  onExportObsidian,
  onOpenCreateRecord,
}: TablesToolbarProps) {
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

        <div
          className="tables-view-switcher"
          role="tablist"
          aria-label="数据表视图切换"
        >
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
          savingViews={savingViews}
          onSelectSavedView={onSelectSavedView}
          onSaveCurrentView={onSaveCurrentView}
          onDeleteSavedView={onDeleteSavedView}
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
            onCompositionEnd={(e) =>
              onQueryCompositionEnd(e.currentTarget.value)
            }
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
          <span>
            {activeFilterCount > 0 ? `筛选 (${activeFilterCount})` : '筛选'}
          </span>
        </button>

        <Popover.Root
          open={popover.kind === 'more_actions'}
          onOpenChange={onSetMoreActionsOpen}
        >
          <Popover.Trigger
            className={`tables-btn-secondary${sortField ? ' is-active' : ''}`}
            aria-label="排序与更多操作"
            title="排序、字段、导入导出与设置"
          >
            <MoreHorizontal size={14} strokeWidth={1.85} />
            <span className="tables-btn-label-lg">更多</span>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner side="bottom" align="end" sideOffset={6}>
              <Popover.Popup className="tables-more-popover">
                <div className="tables-popover-section">
                  <div className="tables-popover-section-title">排序</div>
                  <div className="tables-popover-sort-row">
                    <Select
                      className="tables-popover-select"
                      ariaLabel="排序字段"
                      value={sortField}
                      onChange={onSortFieldChange}
                      options={[
                        { value: '', label: '默认排序' },
                        ...fields.map((f) => ({
                          value: f.key,
                          label: `按 ${f.name}`,
                        })),
                      ]}
                    />
                    {sortField ? (
                      <button
                        type="button"
                        className="tables-btn-secondary"
                        onClick={onToggleSortDir}
                      >
                        <ArrowUpDown size={12} strokeWidth={1.75} />
                        <span>{sortDir === 'asc' ? '升序' : '降序'}</span>
                      </button>
                    ) : null}
                  </div>
                </div>

                <div className="tables-popover-section">
                  <div className="tables-popover-section-title">
                    行详情打开方式
                  </div>
                  <div
                    className="tables-mode-segmented"
                    role="radiogroup"
                    aria-label="行详情打开方式"
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={rowViewMode === 'peek'}
                      className={`tables-mode-seg-btn${rowViewMode === 'peek' ? ' is-active' : ''}`}
                      onClick={() => onChangeRowViewMode('peek')}
                    >
                      <PanelRight size={12} strokeWidth={1.8} />
                      <span>侧栏抽屉</span>
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={rowViewMode === 'modal'}
                      className={`tables-mode-seg-btn${rowViewMode === 'modal' ? ' is-active' : ''}`}
                      onClick={() => onChangeRowViewMode('modal')}
                    >
                      <AppWindow size={12} strokeWidth={1.8} />
                      <span>居中弹窗</span>
                    </button>
                  </div>
                </div>

                <div className="tables-popover-divider" />

                <div className="tables-popover-menu-list">
                  <button
                    type="button"
                    className="roster-row-menu-item"
                    onClick={onOpenCreateField}
                  >
                    <Plus size={13} strokeWidth={1.85} />
                    <span>添加字段</span>
                  </button>
                  <button
                    type="button"
                    className="roster-row-menu-item"
                    onClick={onOpenImport}
                  >
                    <Upload size={13} strokeWidth={1.8} />
                    <span>批量导入（CSV / JSON）</span>
                  </button>
                  <button
                    type="button"
                    className="roster-row-menu-item"
                    disabled={exportingCsv}
                    onClick={onExportCsv}
                  >
                    <Download size={13} strokeWidth={1.8} />
                    <span>{exportingCsv ? '导出 CSV 中…' : '导出 CSV'}</span>
                  </button>
                  <button
                    type="button"
                    className="roster-row-menu-item"
                    disabled={exportingObsidian}
                    onClick={onExportObsidian}
                  >
                    <FileText size={13} strokeWidth={1.8} />
                    <span>
                      {exportingObsidian
                        ? '导出 Obsidian 中…'
                        : '导出 Obsidian Markdown'}
                    </span>
                  </button>
                </div>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>

        <button
          type="button"
          className="tables-btn-primary"
          onClick={onOpenCreateRecord}
        >
          <Plus size={14} strokeWidth={2} />
          <span>新增记录</span>
        </button>
      </div>
    </header>
  );
}

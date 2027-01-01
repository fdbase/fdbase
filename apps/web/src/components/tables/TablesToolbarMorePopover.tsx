import {
  AppWindow,
  ArrowUpDown,
  Download,
  EyeOff,
  FileText,
  GitBranch,
  MoreHorizontal,
  PanelRight,
  Plus,
  Upload,
} from 'lucide-react';
import type { TableFieldView, TableViewKind } from '../../api/types';
import type { RowViewMode, TablesPopoverState } from '../../hooks/useTables';
import { Popover, Select } from '../../primitives';

export interface TablesToolbarMorePopoverProps {
  fields: TableFieldView[];
  activeViewKind: TableViewKind;
  hierarchyEnabled: boolean;
  hiddenFields: string[];
  sortField: string;
  sortDir: 'asc' | 'desc';
  rowViewMode: RowViewMode;
  popover: TablesPopoverState;
  exportingCsv: boolean;
  exportingObsidian: boolean;
  onSortFieldChange: (fieldKey: string) => void;
  onToggleSortDir: () => void;
  onToggleHierarchy: () => void;
  onToggleFieldVisibility: (fieldKey: string) => void;
  onResetVisibleFields: () => void;
  onChangeRowViewMode: (mode: RowViewMode) => void;
  onSetMoreActionsOpen: (open: boolean) => void;
  onSetColumnsVisibilityOpen: (open: boolean) => void;
  onOpenCreateField: () => void;
  onOpenImport: () => void;
  onExportCsv: () => void;
  onExportObsidian: () => void;
  onOpenInSidePane?: () => void;
}

export function TablesToolbarMorePopover({
  fields,
  activeViewKind,
  hierarchyEnabled,
  hiddenFields,
  sortField,
  sortDir,
  rowViewMode,
  popover,
  exportingCsv,
  exportingObsidian,
  onSortFieldChange,
  onToggleSortDir,
  onToggleHierarchy,
  onToggleFieldVisibility,
  onResetVisibleFields,
  onChangeRowViewMode,
  onSetMoreActionsOpen,
  onSetColumnsVisibilityOpen,
  onOpenCreateField,
  onOpenImport,
  onExportCsv,
  onExportObsidian,
  onOpenInSidePane,
}: TablesToolbarMorePopoverProps) {
  const hiddenSet = new Set(hiddenFields);

  return (
    <>
      {activeViewKind === 'grid' ? (
        <Popover.Root
          open={popover.kind === 'columns_visibility'}
          onOpenChange={onSetColumnsVisibilityOpen}
        >
          <Popover.Trigger
            className={`tables-btn-secondary${hiddenFields.length > 0 ? ' is-active' : ''}`}
            aria-label="列显示配置"
            title="配置隐藏列"
          >
            <EyeOff size={13} strokeWidth={1.75} />
            <span className="tables-btn-label-lg">
              {hiddenFields.length > 0 ? `隐藏 (${hiddenFields.length})` : '列'}
            </span>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner side="bottom" align="end" sideOffset={6}>
              <Popover.Popup className="tables-more-popover">
                <div className="tfv-cols-head">
                  <span className="tables-popover-section-title">显示列</span>
                  {hiddenFields.length > 0 ? (
                    <button type="button" className="tfv-link-btn" onClick={onResetVisibleFields}>
                      全部显示
                    </button>
                  ) : null}
                </div>
                <div className="tfv-cols-list">
                  {fields.map((f) => (
                    <label key={f.id} className="tfv-col-vis-row">
                      <input
                        type="checkbox"
                        checked={!hiddenSet.has(f.key)}
                        onChange={() => onToggleFieldVisibility(f.key)}
                      />
                      <span>{f.name}</span>
                    </label>
                  ))}
                </div>
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
      ) : null}

      <Popover.Root
        open={popover.kind === 'more_actions'}
        onOpenChange={onSetMoreActionsOpen}
      >
        <Popover.Trigger
          className={`tables-btn-secondary${sortField || hierarchyEnabled ? ' is-active' : ''}`}
          aria-label="排序与更多操作"
          title="排序、层级、字段与导入导出"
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
                      ...fields.map((f) => ({ value: f.key, label: `按 ${f.name}` })),
                    ]}
                  />
                  {sortField ? (
                    <button type="button" className="tables-btn-secondary" onClick={onToggleSortDir}>
                      <ArrowUpDown size={12} strokeWidth={1.75} />
                      <span>{sortDir === 'asc' ? '升序' : '降序'}</span>
                    </button>
                  ) : null}
                </div>
              </div>

              {activeViewKind === 'grid' ? (
                <div className="tables-popover-section">
                  <div className="tables-popover-section-title">父子层级</div>
                  <button
                    type="button"
                    className={`tables-btn-secondary${hierarchyEnabled ? ' is-active' : ''}`}
                    onClick={onToggleHierarchy}
                  >
                    <GitBranch size={12} strokeWidth={1.8} />
                    <span>{hierarchyEnabled ? '已开启父子层级缩进' : '开启父子层级模式'}</span>
                  </button>
                </div>
              ) : null}

              <div className="tables-popover-section">
                <div className="tables-popover-section-title">行详情打开方式</div>
                <div className="tables-mode-segmented" role="radiogroup" aria-label="行详情打开方式">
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
                {onOpenInSidePane ? (
                  <button
                    type="button"
                    className="roster-row-menu-item"
                    onClick={() => {
                      onSetMoreActionsOpen(false);
                      onOpenInSidePane();
                    }}
                  >
                    <PanelRight size={13} strokeWidth={1.8} />
                    <span>在副屏打开此表格</span>
                  </button>
                ) : null}
                <button type="button" className="roster-row-menu-item" onClick={onOpenCreateField}>
                  <Plus size={13} strokeWidth={1.85} />
                  <span>添加字段</span>
                </button>
                <button type="button" className="roster-row-menu-item" onClick={onOpenImport}>
                  <Upload size={13} strokeWidth={1.8} />
                  <span>批量导入（CSV / JSON）</span>
                </button>
                <button type="button" className="roster-row-menu-item" disabled={exportingCsv} onClick={onExportCsv}>
                  <Download size={13} strokeWidth={1.8} />
                  <span>{exportingCsv ? '导出 CSV 中…' : '导出 CSV'}</span>
                </button>
                <button type="button" className="roster-row-menu-item" disabled={exportingObsidian} onClick={onExportObsidian}>
                  <FileText size={13} strokeWidth={1.8} />
                  <span>{exportingObsidian ? '导出 Obsidian 中…' : '导出 Obsidian Markdown'}</span>
                </button>
              </div>
            </Popover.Popup>
          </Popover.Positioner>
        </Popover.Portal>
      </Popover.Root>
    </>
  );
}

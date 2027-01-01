import { useMemo, useRef, useState, type ReactNode } from 'react';
import {
  AppWindow,
  ArrowDown,
  ArrowUp,
  ArrowUpDown,
  Calendar,
  Check,
  CheckSquare,
  ChevronLeft,
  ChevronRight,
  CircleDot,
  Download,
  FileText,
  Filter,
  Hash,
  Kanban,
  LayoutGrid,
  Link2,
  Mail,
  Maximize2,
  MoreHorizontal,
  PanelRight,
  Pencil,
  Plus,
  Search,
  SlidersHorizontal,
  Table2,
  Tags,
  Trash2,
  Type,
  Upload,
  X,
} from 'lucide-react';
import type {
  FieldType,
  TableFieldView,
  TableId,
  TableRecordView,
  TableViewKind,
} from '../api/types';
import { RowPageDrawer } from '../components/tables/RowPageDrawer';
import { TableMultiViews } from '../components/tables/TableMultiViews';
import { guardFormImeEnter } from '../lib/ime';
import {
  evaluateWebFilterGroup,
  type WebFilterGroup,
  WorkspaceAndOrFilterBar,
} from '../components/workspace/WorkspaceAndOrFilterBar';
import {
  FIELD_TYPE_OPTIONS,
  PAGE_SIZE,
  STARTER_PRESETS,
  getFieldChoices,
  isImeEvent,
  parseChoicesInput,
  useTables,
} from '../hooks/useTables';
import { Dialog, Popover, Select } from '../primitives';

const TABLE_VIEW_TABS: Array<{ kind: TableViewKind; label: string }> = [
  { kind: 'grid', label: '表格' },
  { kind: 'kanban', label: '看板' },
  { kind: 'calendar', label: '日历' },
  { kind: 'gallery', label: '画廊' },
];
import { useAppWorkspace } from '../state/app-store';
import './tables-view.css';

/* ==========================================================================
   View Helpers
   ========================================================================== */

function renderFieldTypeIcon(type: FieldType): ReactNode {
  switch (type) {
    case 'text':
      return <Type size={13} strokeWidth={1.75} />;
    case 'number':
      return <Hash size={13} strokeWidth={1.75} />;
    case 'boolean':
      return <CheckSquare size={13} strokeWidth={1.75} />;
    case 'date':
      return <Calendar size={13} strokeWidth={1.75} />;
    case 'select':
      return <CircleDot size={13} strokeWidth={1.75} />;
    case 'multi_select':
      return <Tags size={13} strokeWidth={1.75} />;
    case 'url':
      return <Link2 size={13} strokeWidth={1.75} />;
    case 'email':
      return <Mail size={13} strokeWidth={1.75} />;
  }
}

function renderFormControl(
  field: TableFieldView,
  value: unknown,
  onChange: (nextVal: unknown) => void,
  composingRef: { current: boolean },
  disabled: boolean,
): ReactNode {
  if (field.field_type === 'boolean') {
    const checked = Boolean(value);
    return (
      <label className="tables-dialog-checkbox-row">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
        />
        <span>{checked ? '是' : '否'}</span>
      </label>
    );
  }

  if (field.field_type === 'select') {
    const choices = getFieldChoices(field);
    const current = typeof value === 'string' ? value : '';
    return (
      <Select
        ariaLabel={field.name}
        value={current}
        disabled={disabled}
        onChange={onChange}
        options={[
          { value: '', label: '（未选择）' },
          ...choices.map((c) => ({ value: c, label: c })),
        ]}
      />
    );
  }

  if (field.field_type === 'multi_select') {
    const choices = getFieldChoices(field);
    const selected = Array.isArray(value)
      ? value.filter((v): v is string => typeof v === 'string')
      : [];
    if (choices.length === 0) {
      return (
        <input
          type="text"
          className="roster-dialog-input"
          value={selected.join(', ')}
          disabled={disabled}
          placeholder="以逗号分隔多个标签"
          onChange={(e) => onChange(parseChoicesInput(e.target.value))}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
        />
      );
    }
    return (
      <div className="tables-sheet-multiselect-grid">
        {choices.map((choice) => {
          const isSelected = selected.includes(choice);
          return (
            <button
              key={choice}
              type="button"
              disabled={disabled}
              className={`tables-sheet-choice-chip${isSelected ? ' is-selected' : ''}`}
              onClick={() => {
                const next = isSelected
                  ? selected.filter((item) => item !== choice)
                  : [...selected, choice];
                onChange(next);
              }}
            >
              {isSelected ? <Check size={12} strokeWidth={2.2} /> : null}
              <span>{choice}</span>
            </button>
          );
        })}
      </div>
    );
  }

  const inputType =
    field.field_type === 'number'
      ? 'number'
      : field.field_type === 'date'
        ? 'date'
        : field.field_type === 'email'
          ? 'email'
          : field.field_type === 'url'
            ? 'url'
            : 'text';

  return (
    <input
      type={inputType}
      step={field.field_type === 'number' ? 'any' : undefined}
      className="roster-dialog-input"
      value={value === undefined || value === null ? '' : String(value)}
      disabled={disabled}
      placeholder={
        field.field_type === 'url'
          ? 'https://example.com'
          : field.field_type === 'email'
            ? 'name@example.com'
            : `输入${field.name}`
      }
      onChange={(e) => onChange(e.target.value)}
      onCompositionStart={() => {
        composingRef.current = true;
      }}
      onCompositionEnd={() => {
        composingRef.current = false;
      }}
    />
  );
}

/* ==========================================================================
   TablesView Component
   ========================================================================== */

export interface TablesViewProps {
  selectedTableId: TableId | null;
  onSelectTable: (id: TableId | null) => void;
  rosterCollapsed?: boolean;
}

export function TablesView({
  selectedTableId,
  onSelectTable,
  rosterCollapsed = false,
}: TablesViewProps) {
  const { spaces } = useAppWorkspace();
  const state = useTables({ spaces, selectedTableId, onSelectTable });
  const [andOrOpen, setAndOrOpen] = useState(false);
  const [andOrGroup, setAndOrGroup] = useState<WebFilterGroup>({
    op: 'and',
    conditions: [],
  });
  const [rowViewMode, setRowViewMode] = useState<'peek' | 'modal'>('peek');
  const modalBodyComposingRef = useRef(false);

  const displayedRecords = useMemo(
    () => evaluateWebFilterGroup(state.records, andOrGroup),
    [state.records, andOrGroup],
  );
  const activeAndOrCount = useMemo(
    () =>
      andOrGroup.conditions.filter(
        (c) =>
          Boolean(c.fieldKey) &&
          (c.operator === 'is_empty' ||
            c.operator === 'is_not_empty' ||
            c.value.trim().length > 0),
      ).length,
    [andOrGroup],
  );

  const { modal, popover } = state;

  const renderCell = (
    record: TableRecordView,
    field: TableFieldView,
  ): ReactNode => {
    const raw = record.data[field.key];
    const isEditing =
      state.editingCell?.recordId === record.id &&
      state.editingCell?.fieldKey === field.key;

    if (field.field_type === 'boolean') {
      const checked = Boolean(raw);
      return (
        <div
          className="tables-cell is-boolean"
          onClick={() => void state.patchCellValue(record, field, !checked)}
        >
          <button
            type="button"
            className={`tables-bool-toggle${checked ? ' is-checked' : ''}`}
            aria-label={`${field.name}: ${checked ? '已勾选' : '未勾选'}`}
            aria-pressed={checked}
            onClick={(e) => {
              e.stopPropagation();
              void state.patchCellValue(record, field, !checked);
            }}
          >
            {checked ? <Check size={12} strokeWidth={2.5} /> : null}
          </button>
        </div>
      );
    }

    if (field.field_type === 'select') {
      const choices = getFieldChoices(field);
      const current = typeof raw === 'string' ? raw : '';
      return (
        <div className="tables-cell">
          <Select
            className="tables-cell-select"
            ariaLabel={field.name}
            value={current}
            onChange={(nextRaw) => {
              const nextVal = nextRaw.trim();
              void state.patchCellValue(record, field, nextVal || null);
            }}
            options={[
              { value: '', label: '—' },
              ...choices.map((c) => ({ value: c, label: c })),
            ]}
          />
        </div>
      );
    }

    if (field.field_type === 'multi_select') {
      const choices = getFieldChoices(field);
      const selected = Array.isArray(raw)
        ? raw.filter((v): v is string => typeof v === 'string')
        : [];
      const cellKey = `${record.id}:${field.key}`;
      return (
        <Popover.Root
          open={
            popover.kind === 'multi_select' && popover.cellKey === cellKey
          }
          onOpenChange={(open) => state.setMultiSelectPopoverOpen(cellKey, open)}
        >
          <Popover.Trigger
            className="tables-cell"
            aria-label={`编辑 ${field.name}`}
          >
            <div className="tables-pill-list">
              {selected.length > 0 ? (
                selected.map((tag) => (
                  <span key={tag} className="tables-pill">
                    {tag}
                  </span>
                ))
              ) : (
                <span className="tables-cell-placeholder">—</span>
              )}
            </div>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Positioner side="bottom" align="start" sideOffset={4}>
              <Popover.Popup className="tables-multiselect-popover">
                {choices.length === 0 ? (
                  <span className="tables-dialog-hint">
                    请在列设置中添加可选项
                  </span>
                ) : (
                  choices.map((choice) => {
                    const active = selected.includes(choice);
                    return (
                      <button
                        key={choice}
                        type="button"
                        className={`tables-multiselect-option${active ? ' is-selected' : ''}`}
                        onClick={() => {
                          const next = active
                            ? selected.filter((item) => item !== choice)
                            : [...selected, choice];
                          void state.patchCellValue(record, field, next);
                        }}
                      >
                        <span>{choice}</span>
                        {active ? <Check size={13} strokeWidth={2.2} /> : null}
                      </button>
                    );
                  })
                )}
              </Popover.Popup>
            </Popover.Positioner>
          </Popover.Portal>
        </Popover.Root>
      );
    }

    if (isEditing) {
      const inputType =
        field.field_type === 'number'
          ? 'number'
          : field.field_type === 'date'
            ? 'date'
            : 'text';
      return (
        <div className="tables-cell is-editing">
          <input
            type={inputType}
            step={field.field_type === 'number' ? 'any' : undefined}
            className={`tables-cell-input${field.field_type === 'number' ? ' is-number' : ''}`}
            value={state.editingCell?.value ?? ''}
            autoFocus
            onChange={(e) => state.updateEditingValue(e.target.value)}
            onCompositionStart={() => {
              state.cellComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              state.cellComposingRef.current = false;
            }}
            onBlur={() => {
              if (!state.cellComposingRef.current) {
                void state.commitInlineEdit(record, field);
              }
            }}
            onKeyDown={(e) => {
              if (isImeEvent(e, state.cellComposingRef)) return;
              if (e.key === 'Enter') {
                e.preventDefault();
                void state.commitInlineEdit(record, field);
              } else if (e.key === 'Escape') {
                e.preventDefault();
                state.cancelInlineEdit();
              }
            }}
          />
        </div>
      );
    }

    const displayText =
      raw === undefined || raw === null || raw === ''
        ? ''
        : field.field_type === 'number' && typeof raw === 'number'
          ? raw.toLocaleString('zh-CN')
          : String(raw);

    return (
      <div
        className={`tables-cell${field.field_type === 'number' ? ' is-number' : ''}`}
        onClick={() => state.startInlineEdit(record, field)}
        onDoubleClick={() => state.startInlineEdit(record, field)}
      >
        {displayText ? (
          <span
            className={`tables-cell-text${field.field_type === 'url' || field.field_type === 'email' ? ' is-link' : ''}`}
            title={displayText}
          >
            {displayText}
          </span>
        ) : (
          <span className="tables-cell-placeholder" />
        )}
      </div>
    );
  };

  return (
    <div className="tables-shell">
      {!rosterCollapsed ? (
        <aside className="tables-roster" aria-label="数据表列表">
          <div className="tables-roster-header">
            <h1 className="tables-roster-title">数据表</h1>
            <div className="tables-roster-actions">
              <button
                type="button"
                className={`roster-circle-btn${state.rosterSearchOpen ? ' is-active' : ''}`}
                onClick={state.toggleRosterSearch}
                aria-label="搜索数据表"
                aria-pressed={state.rosterSearchOpen}
                title="搜索数据表"
              >
                <Search size={15} strokeWidth={1.75} />
              </button>

              <button
                type="button"
                className="roster-circle-btn"
                onClick={state.openCreateTableDialog}
                aria-label="新建数据表"
                title="新建数据表"
                disabled={!state.effectiveSpaceId}
              >
                <Plus size={15} strokeWidth={1.75} />
              </button>
            </div>
          </div>

          {spaces.length > 0 ? (
            <div className="tables-space-bar">
              <Select
                className="tables-space-select"
                ariaLabel="选择所属空间"
                value={state.effectiveSpaceId}
                onChange={state.handleSpaceChange}
                options={spaces.map((space) => ({
                  value: space.id,
                  label: space.name,
                }))}
              />
            </div>
          ) : null}

          {state.rosterSearchOpen ? (
            <div className="tables-search-wrap">
              <input
                ref={state.rosterSearchInputRef}
                type="text"
                className="tables-search-input"
                value={state.rosterSearchInput}
                placeholder="筛选数据表名称…"
                onChange={(e) => state.handleRosterSearchChange(e.target.value)}
                onCompositionStart={state.handleRosterSearchCompositionStart}
                onCompositionEnd={(e) =>
                  state.handleRosterSearchCompositionEnd(e.currentTarget.value)
                }
              />
              {state.rosterSearchInput ? (
                <button
                  type="button"
                  className="tables-search-clear"
                  aria-label="清除搜索"
                  onClick={state.clearRosterSearch}
                >
                  <X size={12} strokeWidth={1.75} />
                </button>
              ) : null}
            </div>
          ) : null}

          <div className="tables-roster-scroll">
            {state.rosterError ? (
              <div className="tables-roster-error" role="alert">
                {state.rosterError}
              </div>
            ) : null}

            {state.loadingTables && state.tables.length === 0 ? (
              <div className="tables-roster-empty">正在加载数据表…</div>
            ) : state.filteredRosterTables.length === 0 ? (
              <div className="tables-roster-empty">
                {state.tables.length === 0
                  ? '暂无数据表'
                  : '未找到匹配的数据表'}
              </div>
            ) : (
              state.filteredRosterTables.map((tbl) => {
                const isSelected = tbl.id === selectedTableId;
                return (
                  <div
                    key={tbl.id}
                    className={`tables-roster-row-wrap${isSelected ? ' is-selected' : ''}`}
                  >
                    <button
                      type="button"
                      className="tables-roster-row"
                      onClick={() => onSelectTable(tbl.id)}
                      aria-current={isSelected ? 'true' : undefined}
                    >
                      <span className="tables-roster-icon" aria-hidden="true">
                        <Table2 size={14} strokeWidth={1.75} />
                      </span>
                      <span className="tables-roster-body">
                        <span className="tables-roster-name">{tbl.name}</span>
                        <span className="tables-roster-meta tabular-nums">
                          {tbl.record_count} 行 · {tbl.field_count} 列
                        </span>
                      </span>
                    </button>

                    <Popover.Root
                      open={
                        popover.kind === 'roster_menu' &&
                        popover.tableId === tbl.id
                      }
                      onOpenChange={(open) =>
                        state.setRosterMenuOpen(tbl.id, open)
                      }
                    >
                      <Popover.Trigger
                        className="tables-roster-more-btn"
                        aria-label={`${tbl.name} 更多操作`}
                        onClick={(e) => e.stopPropagation()}
                      >
                        <MoreHorizontal size={14} strokeWidth={1.75} />
                      </Popover.Trigger>
                      <Popover.Portal>
                        <Popover.Positioner
                          side="bottom"
                          align="end"
                          sideOffset={4}
                        >
                          <Popover.Popup className="roster-row-menu">
                            <button
                              type="button"
                              className="roster-row-menu-item"
                              onClick={() => state.openRenameTableDialog(tbl)}
                            >
                              <Pencil size={13} strokeWidth={1.75} />
                              <span>重命名 / 描述</span>
                            </button>
                            <button
                              type="button"
                              className="roster-row-menu-item is-danger"
                              onClick={() => state.openDeleteTableDialog(tbl)}
                            >
                              <Trash2 size={13} strokeWidth={1.75} />
                              <span>删除数据表</span>
                            </button>
                          </Popover.Popup>
                        </Popover.Positioner>
                      </Popover.Portal>
                    </Popover.Root>
                  </div>
                );
              })
            )}
          </div>
        </aside>
      ) : null}

      {/* Right Spreadsheet Canvas */}
      {!selectedTableId ? (
        <div className="tables-canvas tables-canvas-empty">
          <div className="tables-empty-state">
            <div className="tables-empty-icon" aria-hidden="true">
              <Table2 size={22} strokeWidth={1.6} />
            </div>
            <h2 className="tables-empty-title">多维数据表</h2>
            <button
              type="button"
              className="tables-btn-primary"
              disabled={!state.effectiveSpaceId}
              onClick={state.openCreateTableDialog}
            >
              <Plus size={15} strokeWidth={1.9} />
              <span>新建数据表</span>
            </button>
          </div>
        </div>
      ) : state.loadingDetail && !state.tableDetail ? (
        <div className="tables-canvas">
          <div className="tables-status-hint" role="status">
            正在加载数据表结构…
          </div>
        </div>
      ) : state.tableDetail ? (
        <div className="tables-canvas">
          <div className="tables-topbar">
            <div className="tables-topbar-left">
              <div className="tables-topbar-title-col">
                <h2 className="tables-topbar-title">
                  {state.tableDetail.table.name}
                </h2>
                {state.tableDetail.table.description ? (
                  <span className="tables-topbar-desc">
                    {state.tableDetail.table.description}
                  </span>
                ) : null}
              </div>

              <div
                className="tables-view-switcher"
                role="tablist"
                aria-label="数据表视图切换"
              >
                {TABLE_VIEW_TABS.map((tab) => {
                  const active = state.activeViewKind === tab.kind;
                  return (
                    <button
                      key={tab.kind}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      className={`tables-view-tab${active ? ' is-active' : ''}`}
                      onClick={() => state.setActiveViewKind(tab.kind)}
                    >
                      {tab.kind === 'grid' ? (
                        <Table2 size={12} strokeWidth={1.8} />
                      ) : tab.kind === 'kanban' ? (
                        <Kanban size={12} strokeWidth={1.8} />
                      ) : tab.kind === 'calendar' ? (
                        <Calendar size={12} strokeWidth={1.8} />
                      ) : (
                        <LayoutGrid size={12} strokeWidth={1.8} />
                      )}
                      <span>{tab.label}</span>
                    </button>
                  );
                })}
              </div>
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
                  value={state.queryInput}
                  placeholder="搜索记录…"
                  aria-label="搜索记录"
                  onChange={(e) => state.handleQueryInputChange(e.target.value)}
                  onCompositionStart={state.handleQueryCompositionStart}
                  onCompositionEnd={(e) =>
                    state.handleQueryCompositionEnd(e.currentTarget.value)
                  }
                />
                {state.queryInput ? (
                  <button
                    type="button"
                    className="tables-toolbar-search-clear"
                    aria-label="清除搜索"
                    onClick={state.clearQuerySearch}
                  >
                    <X size={12} strokeWidth={1.75} />
                  </button>
                ) : null}
              </div>

              <Select
                className="tables-toolbar-select"
                ariaLabel="排序字段"
                value={state.sortField}
                onChange={state.handleSortFieldChange}
                options={[
                  { value: '', label: '默认排序' },
                  ...state.orderedFields.map((f) => ({
                    value: f.key,
                    label: `按 ${f.name}`,
                  })),
                ]}
              />

              {state.sortField ? (
                <button
                  type="button"
                  className="tables-btn-secondary"
                  onClick={state.toggleSortDir}
                  title={state.sortDir === 'asc' ? '升序' : '降序'}
                >
                  <ArrowUpDown size={13} strokeWidth={1.75} />
                  <span>{state.sortDir === 'asc' ? '升序' : '降序'}</span>
                </button>
              ) : null}

              <Popover.Root
                open={popover.kind === 'filter'}
                onOpenChange={state.setFilterPopoverOpen}
              >
                <Popover.Trigger
                  className={`tables-btn-secondary${state.hasActiveFilter ? ' is-active' : ''}`}
                >
                  <Filter size={13} strokeWidth={1.75} />
                  <span>{state.hasActiveFilter ? '已筛选' : '筛选'}</span>
                </Popover.Trigger>
                <Popover.Portal>
                  <Popover.Positioner side="bottom" align="end" sideOffset={6}>
                    <Popover.Popup className="tables-filter-popover">
                      <div className="tables-filter-title">按字段精确筛选</div>
                      <Select
                        ariaLabel="筛选字段"
                        value={
                          popover.kind === 'filter' ? popover.draftField : ''
                        }
                        onChange={(nextField) =>
                          state.updateFilterDraft({
                            draftField: nextField,
                          })
                        }
                        options={[
                          { value: '', label: '选择字段' },
                          ...state.orderedFields.map((f) => ({
                            value: f.key,
                            label: f.name,
                          })),
                        ]}
                      />
                      <input
                        type="text"
                        className="roster-dialog-input"
                        placeholder="输入匹配值…"
                        value={
                          popover.kind === 'filter' ? popover.draftValue : ''
                        }
                        onChange={(e) =>
                          state.updateFilterDraft({
                            draftValue: e.target.value,
                          })
                        }
                        onCompositionStart={() => {
                          state.filterComposingRef.current = true;
                        }}
                        onCompositionEnd={() => {
                          state.filterComposingRef.current = false;
                        }}
                        onKeyDown={(e) => {
                          if (isImeEvent(e, state.filterComposingRef)) return;
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            state.applyFilter();
                          }
                        }}
                      />
                      <div className="tables-filter-actions">
                        <button
                          type="button"
                          className="tables-btn-secondary"
                          onClick={state.resetFilter}
                        >
                          重置
                        </button>
                        <button
                          type="button"
                          className="tables-btn-primary"
                          disabled={
                            popover.kind !== 'filter' ||
                            !popover.draftField ||
                            !popover.draftValue.trim()
                          }
                          onClick={state.applyFilter}
                        >
                          应用
                        </button>
                      </div>
                    </Popover.Popup>
                  </Popover.Positioner>
                </Popover.Portal>
              </Popover.Root>

              <button
                type="button"
                className={`tables-btn-secondary${andOrOpen || activeAndOrCount > 0 ? ' is-active' : ''}`}
                onClick={() => setAndOrOpen((prev) => !prev)}
                title="展开 AND / OR 多条件组合筛选栏"
              >
                <SlidersHorizontal size={13} strokeWidth={1.75} />
                <span>
                  {activeAndOrCount > 0
                    ? `组合筛选 (${activeAndOrCount})`
                    : '组合筛选'}
                </span>
              </button>

              <div
                className="ws-row-mode-switch"
                role="radiogroup"
                aria-label="行详情打开方式"
              >
                <button
                  type="button"
                  role="radio"
                  aria-checked={rowViewMode === 'peek'}
                  className={`ws-row-mode-btn${rowViewMode === 'peek' ? ' is-active' : ''}`}
                  onClick={() => setRowViewMode('peek')}
                  title="侧栏预览"
                >
                  <PanelRight size={12} strokeWidth={1.8} />
                  <span>侧栏</span>
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={rowViewMode === 'modal'}
                  className={`ws-row-mode-btn${rowViewMode === 'modal' ? ' is-active' : ''}`}
                  onClick={() => setRowViewMode('modal')}
                  title="弹窗预览"
                >
                  <AppWindow size={12} strokeWidth={1.8} />
                  <span>弹窗</span>
                </button>
              </div>

              <button
                type="button"
                className="tables-btn-secondary"
                onClick={state.openCreateFieldDialog}
              >
                <Plus size={13} strokeWidth={1.85} />
                <span>添加字段</span>
              </button>

              <button
                type="button"
                className="tables-btn-secondary"
                onClick={state.openImportDialog}
              >
                <Upload size={13} strokeWidth={1.8} />
                <span>导入</span>
              </button>

              <button
                type="button"
                className="tables-btn-secondary"
                disabled={state.exportingCsv}
                onClick={() => void state.handleExportCsv()}
              >
                <Download size={13} strokeWidth={1.8} />
                <span>{state.exportingCsv ? '导出中…' : '导出 CSV'}</span>
              </button>

              <button
                type="button"
                className="tables-btn-secondary"
                disabled={state.exportingObsidian}
                onClick={() => void state.exportObsidianMarkdown()}
                title="导出为 Obsidian 无损 Markdown + YAML Frontmatter"
              >
                <FileText size={13} strokeWidth={1.8} />
                <span>
                  {state.exportingObsidian ? '导出中…' : '导出 Obsidian'}
                </span>
              </button>

              <button
                type="button"
                className="tables-btn-primary"
                onClick={state.openCreateRecordDialog}
              >
                <Plus size={14} strokeWidth={2} />
                <span>新增记录</span>
              </button>
            </div>
          </div>

          {andOrOpen ? (
            <WorkspaceAndOrFilterBar
              fields={state.orderedFields}
              group={andOrGroup}
              onChange={setAndOrGroup}
              onClose={() => setAndOrOpen(false)}
            />
          ) : null}

          {state.canvasError ? (
            <div className="tables-banner-error" role="alert">
              <span>{state.canvasError}</span>
              <button
                type="button"
                aria-label="关闭错误提示"
                onClick={state.dismissCanvasError}
              >
                <X size={13} strokeWidth={1.75} />
              </button>
            </div>
          ) : null}

          {state.activeViewKind === 'grid' ? (
          <div className="tables-grid-scroll">
            <table className="tables-grid">
              <thead>
                <tr>
                  <th className="tables-col-index" scope="col">
                    #
                  </th>
                  {state.orderedFields.map((field) => {
                    const colW =
                      state.columnWidths[field.id] ?? field.width_px ?? 180;
                    const isSorted = state.sortField === field.key;
                    return (
                      <th
                        key={field.id}
                        scope="col"
                        style={{ width: `${colW}px`, minWidth: `${colW}px` }}
                      >
                        <div className="tables-th-inner">
                          <button
                            type="button"
                            className="tables-th-sort-btn"
                            onClick={() =>
                              state.handleHeaderSortClick(field.key)
                            }
                            title={`按 ${field.name} 排序`}
                          >
                            <span
                              className="tables-th-type-icon"
                              aria-hidden="true"
                            >
                              {renderFieldTypeIcon(field.field_type)}
                            </span>
                            <span className="tables-th-label">{field.name}</span>
                            {field.required ? (
                              <span className="tables-th-required">*</span>
                            ) : null}
                            {isSorted ? (
                              <span className="tables-th-sort-indicator">
                                {state.sortDir === 'asc' ? (
                                  <ArrowUp size={12} strokeWidth={2} />
                                ) : (
                                  <ArrowDown size={12} strokeWidth={2} />
                                )}
                              </span>
                            ) : null}
                          </button>

                          <Popover.Root
                            open={
                              popover.kind === 'header_menu' &&
                              popover.fieldId === field.id
                            }
                            onOpenChange={(open) =>
                              state.setHeaderMenuOpen(field.id, open)
                            }
                          >
                            <Popover.Trigger
                              className="tables-th-menu-btn"
                              aria-label={`${field.name} 列设置`}
                            >
                              <MoreHorizontal size={13} strokeWidth={1.75} />
                            </Popover.Trigger>
                            <Popover.Portal>
                              <Popover.Positioner
                                side="bottom"
                                align="end"
                                sideOffset={4}
                              >
                                <Popover.Popup className="roster-row-menu">
                                  <button
                                    type="button"
                                    className="roster-row-menu-item"
                                    onClick={() =>
                                      state.openEditFieldDialog(field)
                                    }
                                  >
                                    <Pencil size={13} strokeWidth={1.75} />
                                    <span>编辑字段</span>
                                  </button>
                                  <button
                                    type="button"
                                    className="roster-row-menu-item is-danger"
                                    onClick={() =>
                                      state.openDeleteFieldDialog(field)
                                    }
                                  >
                                    <Trash2 size={13} strokeWidth={1.75} />
                                    <span>删除字段</span>
                                  </button>
                                </Popover.Popup>
                              </Popover.Positioner>
                            </Popover.Portal>
                          </Popover.Root>

                          <div
                            className={`tables-col-resizer${state.resizingFieldId === field.id ? ' is-resizing' : ''}`}
                            onMouseDown={(e) =>
                              state.handleStartResize(e, field)
                            }
                            role="separator"
                            aria-orientation="vertical"
                            aria-label={`调整 ${field.name} 列宽`}
                          />
                        </div>
                      </th>
                    );
                  })}
                  <th className="tables-col-add-field" scope="col">
                    <button
                      type="button"
                      className="tables-add-col-btn"
                      onClick={state.openCreateFieldDialog}
                      aria-label="添加字段"
                      title="添加字段"
                    >
                      <Plus size={14} strokeWidth={1.8} />
                    </button>
                  </th>
                </tr>
              </thead>

              <tbody>
                {state.loadingRecords && state.records.length === 0 ? (
                  <tr className="tables-grid-empty-row">
                    <td colSpan={state.orderedFields.length + 2}>
                      正在加载记录…
                    </td>
                  </tr>
                ) : displayedRecords.length === 0 ? (
                  <tr className="tables-grid-empty-row">
                    <td colSpan={state.orderedFields.length + 2}>
                      {state.effectiveQuery ||
                      state.hasActiveFilter ||
                      activeAndOrCount > 0
                        ? '当前筛选条件下没有匹配的记录'
                        : '暂无记录'}
                    </td>
                  </tr>
                ) : (
                  displayedRecords.map((rec, idx) => (
                    <tr key={rec.id}>
                      <td className="tables-cell-index">
                        <button
                          type="button"
                          className="tables-row-expand-btn"
                          onClick={() => state.openRecordDetailSheet(rec)}
                          aria-label={`查看第 ${state.pageOffset + idx + 1} 行详情`}
                          title="展开记录详情"
                        >
                          <span className="tables-row-num tabular-nums">
                            {state.pageOffset + idx + 1}
                          </span>
                          <span className="tables-row-expand-icon">
                            <Maximize2 size={12} strokeWidth={1.85} />
                          </span>
                        </button>
                      </td>
                      {state.orderedFields.map((field) => (
                        <td key={field.id}>{renderCell(rec, field)}</td>
                      ))}
                      <td className="tables-cell-spacer" />
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
          ) : (
            <TableMultiViews
              viewKind={state.activeViewKind}
              fields={state.orderedFields}
              records={displayedRecords}
              loading={state.loadingRecords}
              onOpenRecord={state.openRecordDetailSheet}
            />
          )}

          <footer className="tables-footer">
            <span className="tabular-nums">共 {state.totalRecords} 条记录</span>
            {state.totalPages > 1 ? (
              <div className="tables-footer-pages">
                <button
                  type="button"
                  className="tables-btn-secondary"
                  disabled={state.pageOffset === 0}
                  onClick={state.goPrevPage}
                >
                  <ChevronLeft size={13} strokeWidth={1.8} />
                  <span>上一页</span>
                </button>
                <span className="tabular-nums">
                  {state.currentPage} / {state.totalPages}
                </span>
                <button
                  type="button"
                  className="tables-btn-secondary"
                  disabled={state.pageOffset + PAGE_SIZE >= state.totalRecords}
                  onClick={state.goNextPage}
                >
                  <span>下一页</span>
                  <ChevronRight size={13} strokeWidth={1.8} />
                </button>
              </div>
            ) : null}
          </footer>
        </div>
      ) : null}

      {/* Create Table Dialog */}
      <Dialog.Root
        open={modal.kind === 'create_table'}
        onOpenChange={(open) => {
          if (!open) state.closeModal();
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="roster-dialog-backdrop" />
          <Dialog.Popup className="roster-dialog-popup">
            <div className="roster-dialog-header">
              <Dialog.Title className="roster-dialog-title">
                新建数据表
              </Dialog.Title>
              <Dialog.Close className="roster-dialog-close" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>

            {modal.kind === 'create_table' ? (
              <form
                onSubmit={(e) => void state.handleCreateTableSubmit(e)}
                onKeyDown={guardFormImeEnter}
              >
                <div className="roster-dialog-body">
                  {modal.error ? (
                    <div className="roster-dialog-error" role="alert">
                      {modal.error}
                    </div>
                  ) : null}

                  <div className="roster-dialog-field">
                    <span className="roster-dialog-label">快速模板</span>
                    <div className="tables-preset-grid">
                      {STARTER_PRESETS.map((preset) => (
                        <button
                          key={preset.key}
                          type="button"
                          className={`tables-preset-card${modal.preset === preset.key ? ' is-selected' : ''}`}
                          onClick={() => state.handleSelectPreset(preset)}
                        >
                          <span className="tables-preset-title">
                            {preset.label}
                          </span>
                          <span className="tables-preset-desc">
                            {preset.desc}
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>

                  {spaces.length > 0 ? (
                    <div className="roster-dialog-field">
                      <label
                        htmlFor="tbl-create-space"
                        className="roster-dialog-label"
                      >
                        所属空间
                      </label>
                      <Select
                        id="tbl-create-space"
                        ariaLabel="所属空间"
                        value={modal.spaceId || state.effectiveSpaceId}
                        onChange={(nextSpaceId) =>
                          state.updateCreateTableField('spaceId', nextSpaceId)
                        }
                        options={spaces.map((s) => ({
                          value: s.id,
                          label: s.name,
                        }))}
                        disabled={modal.phase === 'submitting'}
                      />
                    </div>
                  ) : null}

                  <div className="roster-dialog-field">
                    <label
                      htmlFor="tbl-create-name"
                      className="roster-dialog-label"
                    >
                      数据表名称
                    </label>
                    <input
                      id="tbl-create-name"
                      type="text"
                      className="roster-dialog-input"
                      value={modal.name}
                      placeholder="例如：Q1 销售线索、需求排期表"
                      onChange={(e) =>
                        state.updateCreateTableField('name', e.target.value)
                      }
                      onCompositionStart={() => {
                        state.createTableComposingRef.current = true;
                      }}
                      onCompositionEnd={() => {
                        state.createTableComposingRef.current = false;
                      }}
                      onKeyDown={(e) => {
                        if (isImeEvent(e, state.createTableComposingRef)) {
                          e.stopPropagation();
                        }
                      }}
                      disabled={modal.phase === 'submitting'}
                      autoFocus
                      required
                    />
                  </div>

                  <div className="roster-dialog-field">
                    <label
                      htmlFor="tbl-create-desc"
                      className="roster-dialog-label"
                    >
                      描述（可选）
                    </label>
                    <input
                      id="tbl-create-desc"
                      type="text"
                      className="roster-dialog-input"
                      value={modal.desc}
                      placeholder="简短说明表用途"
                      onChange={(e) =>
                        state.updateCreateTableField('desc', e.target.value)
                      }
                      onCompositionStart={() => {
                        state.createTableComposingRef.current = true;
                      }}
                      onCompositionEnd={() => {
                        state.createTableComposingRef.current = false;
                      }}
                      disabled={modal.phase === 'submitting'}
                    />
                  </div>
                </div>

                <div className="roster-dialog-footer">
                  <Dialog.Close
                    className="roster-dialog-btn"
                    disabled={modal.phase === 'submitting'}
                  >
                    取消
                  </Dialog.Close>
                  <button
                    type="submit"
                    className="roster-dialog-btn is-primary"
                    disabled={
                      modal.phase === 'submitting' || !modal.name.trim()
                    }
                  >
                    {modal.phase === 'submitting' ? '创建中…' : '创建数据表'}
                  </button>
                </div>
              </form>
            ) : null}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Rename Table Dialog */}
      <Dialog.Root
        open={modal.kind === 'rename_table'}
        onOpenChange={(open) => {
          if (!open) state.closeModal();
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="roster-dialog-backdrop" />
          <Dialog.Popup className="roster-dialog-popup is-compact">
            <div className="roster-dialog-header">
              <Dialog.Title className="roster-dialog-title">
                编辑数据表信息
              </Dialog.Title>
              <Dialog.Close className="roster-dialog-close" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>

            {modal.kind === 'rename_table' ? (
              <form
                onSubmit={(e) => void state.handleRenameTableSubmit(e)}
                onKeyDown={guardFormImeEnter}
              >
                <div className="roster-dialog-body">
                  {modal.error ? (
                    <div className="roster-dialog-error" role="alert">
                      {modal.error}
                    </div>
                  ) : null}

                  <div className="roster-dialog-field">
                    <label
                      htmlFor="tbl-rename-name"
                      className="roster-dialog-label"
                    >
                      名称
                    </label>
                    <input
                      id="tbl-rename-name"
                      type="text"
                      className="roster-dialog-input"
                      value={modal.name}
                      onChange={(e) =>
                        state.updateRenameTableField('name', e.target.value)
                      }
                      onCompositionStart={() => {
                        state.renameTableComposingRef.current = true;
                      }}
                      onCompositionEnd={() => {
                        state.renameTableComposingRef.current = false;
                      }}
                      disabled={modal.phase === 'submitting'}
                      autoFocus
                      required
                    />
                  </div>

                  <div className="roster-dialog-field">
                    <label
                      htmlFor="tbl-rename-desc"
                      className="roster-dialog-label"
                    >
                      描述
                    </label>
                    <input
                      id="tbl-rename-desc"
                      type="text"
                      className="roster-dialog-input"
                      value={modal.desc}
                      onChange={(e) =>
                        state.updateRenameTableField('desc', e.target.value)
                      }
                      onCompositionStart={() => {
                        state.renameTableComposingRef.current = true;
                      }}
                      onCompositionEnd={() => {
                        state.renameTableComposingRef.current = false;
                      }}
                      disabled={modal.phase === 'submitting'}
                    />
                  </div>
                </div>

                <div className="roster-dialog-footer">
                  <Dialog.Close
                    className="roster-dialog-btn"
                    disabled={modal.phase === 'submitting'}
                  >
                    取消
                  </Dialog.Close>
                  <button
                    type="submit"
                    className="roster-dialog-btn is-primary"
                    disabled={
                      modal.phase === 'submitting' || !modal.name.trim()
                    }
                  >
                    {modal.phase === 'submitting' ? '保存中…' : '保存'}
                  </button>
                </div>
              </form>
            ) : null}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Delete Table Confirm Dialog */}
      <Dialog.Root
        open={modal.kind === 'delete_table'}
        onOpenChange={(open) => {
          if (!open) state.closeModal();
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="roster-dialog-backdrop" />
          <Dialog.Popup className="roster-dialog-popup is-compact">
            <div className="roster-dialog-header">
              <Dialog.Title className="roster-dialog-title">
                删除数据表
              </Dialog.Title>
              <Dialog.Close className="roster-dialog-close" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>

            {modal.kind === 'delete_table' ? (
              <>
                <div className="roster-dialog-body">
                  {modal.error ? (
                    <div className="roster-dialog-error" role="alert">
                      {modal.error}
                    </div>
                  ) : null}
                  <Dialog.Description className="roster-dialog-desc">
                    确定删除数据表「{modal.target.name}
                    」吗？该表中的所有字段与记录将被永久删除且无法恢复。
                  </Dialog.Description>
                </div>

                <div className="roster-dialog-footer">
                  <Dialog.Close
                    className="roster-dialog-btn"
                    disabled={modal.phase === 'submitting'}
                  >
                    取消
                  </Dialog.Close>
                  <button
                    type="button"
                    className="roster-dialog-btn is-danger"
                    onClick={() => void state.handleDeleteTableConfirm()}
                    disabled={modal.phase === 'submitting'}
                  >
                    {modal.phase === 'submitting' ? '删除中…' : '确认删除'}
                  </button>
                </div>
              </>
            ) : null}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Add / Edit Field Dialog */}
      <Dialog.Root
        open={modal.kind === 'field'}
        onOpenChange={(open) => {
          if (!open) state.closeModal();
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="roster-dialog-backdrop" />
          <Dialog.Popup className="roster-dialog-popup is-compact">
            <div className="roster-dialog-header">
              <Dialog.Title className="roster-dialog-title">
                {modal.kind === 'field' && modal.mode.kind === 'edit'
                  ? '编辑字段'
                  : '添加字段'}
              </Dialog.Title>
              <Dialog.Close className="roster-dialog-close" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>

            {modal.kind === 'field' ? (
              <form
                onSubmit={(e) => void state.handleSaveFieldSubmit(e)}
                onKeyDown={guardFormImeEnter}
              >
                <div className="roster-dialog-body">
                  {modal.error ? (
                    <div className="roster-dialog-error" role="alert">
                      {modal.error}
                    </div>
                  ) : null}

                  <div className="roster-dialog-field">
                    <label
                      htmlFor="tbl-field-name"
                      className="roster-dialog-label"
                    >
                      字段名称
                    </label>
                    <input
                      id="tbl-field-name"
                      type="text"
                      className="roster-dialog-input"
                      value={modal.name}
                      placeholder="例如：负责人、金额、状态"
                      onChange={(e) =>
                        state.updateFieldDialog({ name: e.target.value })
                      }
                      onCompositionStart={() => {
                        state.fieldComposingRef.current = true;
                      }}
                      onCompositionEnd={() => {
                        state.fieldComposingRef.current = false;
                      }}
                      disabled={modal.phase === 'submitting'}
                      autoFocus
                      required
                    />
                  </div>

                  <div className="roster-dialog-field">
                    <label
                      htmlFor="tbl-field-type"
                      className="roster-dialog-label"
                    >
                      字段类型
                    </label>
                    <Select
                      id="tbl-field-type"
                      ariaLabel="字段类型"
                      value={modal.fieldType}
                      onChange={(nextType) =>
                        state.updateFieldDialog({
                          fieldType: nextType as FieldType,
                        })
                      }
                      options={FIELD_TYPE_OPTIONS.map((opt) => ({
                        value: opt.value,
                        label: opt.label,
                      }))}
                      disabled={modal.phase === 'submitting'}
                    />
                  </div>

                  {modal.fieldType === 'select' ||
                  modal.fieldType === 'multi_select' ? (
                    <div className="roster-dialog-field">
                      <label
                        htmlFor="tbl-field-choices"
                        className="roster-dialog-label"
                      >
                        选项列表（逗号分隔）
                      </label>
                      <input
                        id="tbl-field-choices"
                        type="text"
                        className="roster-dialog-input"
                        value={modal.choices}
                        placeholder="例如：待办, 进行中, 已完成"
                        onChange={(e) =>
                          state.updateFieldDialog({ choices: e.target.value })
                        }
                        onCompositionStart={() => {
                          state.fieldComposingRef.current = true;
                        }}
                        onCompositionEnd={() => {
                          state.fieldComposingRef.current = false;
                        }}
                        disabled={modal.phase === 'submitting'}
                      />
                    </div>
                  ) : null}

                  <label className="tables-dialog-checkbox-row">
                    <input
                      type="checkbox"
                      checked={modal.required}
                      onChange={(e) =>
                        state.updateFieldDialog({ required: e.target.checked })
                      }
                      disabled={modal.phase === 'submitting'}
                    />
                    <span>设为必填字段</span>
                  </label>
                </div>

                <div className="roster-dialog-footer">
                  <Dialog.Close
                    className="roster-dialog-btn"
                    disabled={modal.phase === 'submitting'}
                  >
                    取消
                  </Dialog.Close>
                  <button
                    type="submit"
                    className="roster-dialog-btn is-primary"
                    disabled={
                      modal.phase === 'submitting' || !modal.name.trim()
                    }
                  >
                    {modal.phase === 'submitting' ? '保存中…' : '保存'}
                  </button>
                </div>
              </form>
            ) : null}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Delete Field Confirm Dialog */}
      <Dialog.Root
        open={modal.kind === 'delete_field'}
        onOpenChange={(open) => {
          if (!open) state.closeModal();
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="roster-dialog-backdrop" />
          <Dialog.Popup className="roster-dialog-popup is-compact">
            <div className="roster-dialog-header">
              <Dialog.Title className="roster-dialog-title">
                删除字段
              </Dialog.Title>
              <Dialog.Close className="roster-dialog-close" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>

            {modal.kind === 'delete_field' ? (
              <>
                <div className="roster-dialog-body">
                  {modal.error ? (
                    <div className="roster-dialog-error" role="alert">
                      {modal.error}
                    </div>
                  ) : null}
                  <Dialog.Description className="roster-dialog-desc">
                    确定删除字段「{modal.target.name}
                    」吗？删除后该列将不再显示且操作无法撤销。
                  </Dialog.Description>
                </div>

                <div className="roster-dialog-footer">
                  <Dialog.Close
                    className="roster-dialog-btn"
                    disabled={modal.phase === 'submitting'}
                  >
                    取消
                  </Dialog.Close>
                  <button
                    type="button"
                    className="roster-dialog-btn is-danger"
                    onClick={() => void state.handleDeleteFieldConfirm()}
                    disabled={modal.phase === 'submitting'}
                  >
                    {modal.phase === 'submitting' ? '删除中…' : '确认删除'}
                  </button>
                </div>
              </>
            ) : null}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Create Record Dialog */}
      <Dialog.Root
        open={modal.kind === 'create_record'}
        onOpenChange={(open) => {
          if (!open) state.closeModal();
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="roster-dialog-backdrop" />
          <Dialog.Popup className="roster-dialog-popup">
            <div className="roster-dialog-header">
              <Dialog.Title className="roster-dialog-title">
                新增记录
              </Dialog.Title>
              <Dialog.Close className="roster-dialog-close" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>

            {modal.kind === 'create_record' ? (
              <form
                onSubmit={(e) => void state.handleCreateRecordSubmit(e)}
                onKeyDown={guardFormImeEnter}
              >
                <div className="roster-dialog-body">
                  {modal.error ? (
                    <div className="roster-dialog-error" role="alert">
                      {modal.error}
                    </div>
                  ) : null}

                  {state.orderedFields.map((field) => (
                    <div key={field.id} className="tables-sheet-field">
                      <span className="tables-sheet-field-label">
                        {renderFieldTypeIcon(field.field_type)}
                        <span>{field.name}</span>
                        {field.required ? (
                          <span className="tables-th-required">*</span>
                        ) : null}
                      </span>
                      {renderFormControl(
                        field,
                        modal.draft[field.key],
                        (nextVal) =>
                          state.updateCreateRecordDraft(field.key, nextVal),
                        state.createRecordComposingRef,
                        modal.phase === 'submitting',
                      )}
                    </div>
                  ))}
                </div>

                <div className="roster-dialog-footer">
                  <Dialog.Close
                    className="roster-dialog-btn"
                    disabled={modal.phase === 'submitting'}
                  >
                    取消
                  </Dialog.Close>
                  <button
                    type="submit"
                    className="roster-dialog-btn is-primary"
                    disabled={modal.phase === 'submitting'}
                  >
                    {modal.phase === 'submitting' ? '创建中…' : '添加记录'}
                  </button>
                </div>
              </form>
            ) : null}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Bulk Import Dialog */}
      <Dialog.Root
        open={modal.kind === 'import'}
        onOpenChange={(open) => {
          if (!open) state.closeModal();
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="roster-dialog-backdrop" />
          <Dialog.Popup className="roster-dialog-popup">
            <div className="roster-dialog-header">
              <Dialog.Title className="roster-dialog-title">
                批量导入记录
              </Dialog.Title>
              <Dialog.Close className="roster-dialog-close" aria-label="关闭">
                <X size={16} strokeWidth={1.75} />
              </Dialog.Close>
            </div>

            {modal.kind === 'import' ? (
              <form
                onSubmit={(e) => void state.handleImportSubmit(e)}
                onKeyDown={guardFormImeEnter}
              >
                <div className="roster-dialog-body">
                  {modal.error ? (
                    <div className="roster-dialog-error" role="alert">
                      {modal.error}
                    </div>
                  ) : null}

                  <p className="tables-dialog-hint">
                    支持 JSON 对象数组或带表头 CSV（单次最多 500 行）。
                  </p>

                  <textarea
                    className="tables-dialog-textarea"
                    value={modal.text}
                    placeholder={`示例 CSV：\n${state.orderedFields.map((f) => f.name).join(',')}\n...`}
                    onChange={(e) => state.updateImportText(e.target.value)}
                    onCompositionStart={() => {
                      state.importComposingRef.current = true;
                    }}
                    onCompositionEnd={() => {
                      state.importComposingRef.current = false;
                    }}
                    disabled={modal.phase === 'submitting'}
                    autoFocus
                  />
                </div>

                <div className="roster-dialog-footer">
                  <Dialog.Close
                    className="roster-dialog-btn"
                    disabled={modal.phase === 'submitting'}
                  >
                    取消
                  </Dialog.Close>
                  <button
                    type="submit"
                    className="roster-dialog-btn is-primary"
                    disabled={
                      modal.phase === 'submitting' || !modal.text.trim()
                    }
                  >
                    {modal.phase === 'submitting' ? '导入中…' : '开始导入'}
                  </button>
                </div>
              </form>
            ) : null}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>

      {/* Row-as-Page: Side Peek Drawer OR Centered Modal (W29) */}
      {state.tableDetail && rowViewMode === 'peek' ? (
        <RowPageDrawer
          open={modal.kind === 'detail_sheet'}
          onOpenChange={(open) => {
            if (!open) state.closeModal();
          }}
          table={state.tableDetail.table}
          fields={state.orderedFields}
          record={modal.kind === 'detail_sheet' ? modal.record : null}
          draft={modal.kind === 'detail_sheet' ? modal.draft : {}}
          bodyMarkdown={modal.kind === 'detail_sheet' ? modal.bodyMarkdown : ''}
          phase={modal.kind === 'detail_sheet' ? modal.phase : 'idle'}
          error={modal.kind === 'detail_sheet' ? modal.error : null}
          onChangeField={state.updateDetailDraft}
          onChangeBodyMarkdown={state.updateDetailBodyMarkdown}
          onSave={(e) => void state.handleSaveDetailSheet(e)}
          onDelete={() => void state.handleDeleteDetailRecord()}
        />
      ) : null}

      {state.tableDetail && rowViewMode === 'modal' ? (
        <Dialog.Root
          open={modal.kind === 'detail_sheet'}
          onOpenChange={(open) => {
            if (!open) state.closeModal();
          }}
        >
          <Dialog.Portal>
            <Dialog.Backdrop className="roster-dialog-backdrop" />
            <Dialog.Popup className="roster-dialog-popup ws-row-modal-popup">
              <div className="roster-dialog-header">
                <Dialog.Title className="roster-dialog-title">
                  {state.tableDetail.table.name}
                </Dialog.Title>
                <div className="ws-filter-actions">
                  <button
                    type="button"
                    className="ws-block-chip-btn"
                    onClick={() => setRowViewMode('peek')}
                  >
                    <PanelRight size={13} strokeWidth={1.8} />
                    <span>切换侧栏</span>
                  </button>
                  <Dialog.Close className="roster-dialog-close" aria-label="关闭">
                    <X size={16} strokeWidth={1.75} />
                  </Dialog.Close>
                </div>
              </div>

              {modal.kind === 'detail_sheet' ? (
                <form
                  onSubmit={(e) => void state.handleSaveDetailSheet(e)}
                  onKeyDown={guardFormImeEnter}
                  className="ws-row-modal-scroll"
                >
                  {modal.error ? (
                    <div className="roster-dialog-error" role="alert">
                      {modal.error}
                    </div>
                  ) : null}

                  <div className="ws-row-modal-props">
                    {state.orderedFields.map((field) => (
                      <div key={field.id} className="roster-dialog-field">
                        <span className="roster-dialog-label">{field.name}</span>
                        {renderFormControl(
                          field,
                          modal.draft[field.key],
                          (nextVal) => state.updateDetailDraft(field.key, nextVal),
                          modalBodyComposingRef,
                          modal.phase !== 'idle',
                        )}
                      </div>
                    ))}
                  </div>

                  <div className="roster-dialog-field">
                    <label
                      htmlFor="tbl-row-modal-body"
                      className="roster-dialog-label"
                    >
                      关联正文（Markdown）
                    </label>
                    <textarea
                      id="tbl-row-modal-body"
                      className="ws-row-modal-body-textarea"
                      value={modal.bodyMarkdown}
                      disabled={modal.phase !== 'idle'}
                      placeholder="输入 Markdown 正文…"
                      onChange={(e) =>
                        state.updateDetailBodyMarkdown(e.target.value)
                      }
                      onCompositionStart={() => {
                        modalBodyComposingRef.current = true;
                      }}
                      onCompositionEnd={() => {
                        modalBodyComposingRef.current = false;
                      }}
                    />
                  </div>

                  <div className="roster-dialog-footer">
                    <button
                      type="button"
                      className="roster-dialog-btn is-danger"
                      disabled={modal.phase !== 'idle'}
                      onClick={() => void state.handleDeleteDetailRecord()}
                    >
                      {modal.phase === 'deleting' ? '删除中…' : '删除记录'}
                    </button>
                    <div className="ws-filter-actions">
                      <Dialog.Close
                        className="roster-dialog-btn"
                        disabled={modal.phase !== 'idle'}
                      >
                        关闭
                      </Dialog.Close>
                      <button
                        type="submit"
                        className="roster-dialog-btn is-primary"
                        disabled={modal.phase !== 'idle'}
                      >
                        {modal.phase === 'saving' ? '保存中…' : '保存更改'}
                      </button>
                    </div>
                  </div>
                </form>
              ) : null}
            </Dialog.Popup>
          </Dialog.Portal>
        </Dialog.Root>
      ) : null}
    </div>
  );
}

import type { RefObject } from 'react';
import { MoreHorizontal, Pencil, Plus, Search, Table2, Trash2, X } from 'lucide-react';
import type { SpaceId, SpaceSummary, TableId, TableSummary } from '../../api/types';
import type { TablesPopoverState } from '../../hooks/useTables';
import { Popover, Select } from '../../primitives';

export interface TablesRosterProps {
  spaces: SpaceSummary[];
  effectiveSpaceId: SpaceId;
  onSpaceChange: (spaceId: SpaceId) => void;
  tables: TableSummary[];
  filteredTables: TableSummary[];
  selectedTableId: TableId | null;
  onSelectTable: (id: TableId | null) => void;
  loading: boolean;
  error: string | null;
  searchOpen: boolean;
  searchInput: string;
  searchInputRef: RefObject<HTMLInputElement | null>;
  onToggleSearch: () => void;
  onSearchChange: (val: string) => void;
  onSearchCompositionStart: () => void;
  onSearchCompositionEnd: (val: string) => void;
  onClearSearch: () => void;
  popover: TablesPopoverState;
  onSetRosterMenuOpen: (tableId: TableId, open: boolean) => void;
  onOpenCreateTable: () => void;
  onOpenRenameTable: (tbl: TableSummary) => void;
  onOpenDeleteTable: (tbl: TableSummary) => void;
}

export function TablesRoster({
  spaces,
  effectiveSpaceId,
  onSpaceChange,
  tables,
  filteredTables,
  selectedTableId,
  onSelectTable,
  loading,
  error,
  searchOpen,
  searchInput,
  searchInputRef,
  onToggleSearch,
  onSearchChange,
  onSearchCompositionStart,
  onSearchCompositionEnd,
  onClearSearch,
  popover,
  onSetRosterMenuOpen,
  onOpenCreateTable,
  onOpenRenameTable,
  onOpenDeleteTable,
}: TablesRosterProps) {
  return (
    <aside className="tables-roster" aria-label="数据表列表">
      <div className="tables-roster-header">
        <h1 className="tables-roster-title">数据表</h1>
        <div className="tables-roster-actions">
          <button
            type="button"
            className={`roster-circle-btn${searchOpen ? ' is-active' : ''}`}
            onClick={onToggleSearch}
            aria-label="搜索数据表"
            aria-pressed={searchOpen}
            title="搜索数据表"
          >
            <Search size={15} strokeWidth={1.75} />
          </button>

          <button
            type="button"
            className="roster-circle-btn"
            onClick={onOpenCreateTable}
            aria-label="新建数据表"
            title="新建数据表"
            disabled={!effectiveSpaceId}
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
            value={effectiveSpaceId}
            onChange={onSpaceChange}
            options={spaces.map((space) => ({
              value: space.id,
              label: space.name,
            }))}
          />
        </div>
      ) : null}

      {searchOpen ? (
        <div className="tables-search-wrap">
          <input
            ref={searchInputRef}
            type="text"
            className="tables-search-input"
            value={searchInput}
            placeholder="筛选数据表名称…"
            onChange={(e) => onSearchChange(e.target.value)}
            onCompositionStart={onSearchCompositionStart}
            onCompositionEnd={(e) =>
              onSearchCompositionEnd(e.currentTarget.value)
            }
          />
          {searchInput ? (
            <button
              type="button"
              className="tables-search-clear"
              aria-label="清除搜索"
              onClick={onClearSearch}
            >
              <X size={12} strokeWidth={1.75} />
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="tables-roster-scroll">
        {error ? (
          <div className="tables-roster-error" role="alert">
            {error}
          </div>
        ) : null}

        {loading && tables.length === 0 ? (
          <div className="tables-roster-empty">正在加载数据表…</div>
        ) : filteredTables.length === 0 ? (
          <div className="tables-roster-empty">
            {tables.length === 0 ? '暂无数据表' : '未找到匹配的数据表'}
          </div>
        ) : (
          filteredTables.map((tbl) => {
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
                    popover.kind === 'roster_menu' && popover.tableId === tbl.id
                  }
                  onOpenChange={(open) => onSetRosterMenuOpen(tbl.id, open)}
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
                          onClick={() => onOpenRenameTable(tbl)}
                        >
                          <Pencil size={13} strokeWidth={1.75} />
                          <span>重命名 / 描述</span>
                        </button>
                        <button
                          type="button"
                          className="roster-row-menu-item is-danger"
                          onClick={() => onOpenDeleteTable(tbl)}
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
  );
}

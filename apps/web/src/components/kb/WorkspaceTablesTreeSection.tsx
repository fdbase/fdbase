import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Table2 } from 'lucide-react';
import { listTables } from '../../api/endpoints';
import type { SpaceId, TableId, TableSummary } from '../../api/types';
import './workspace-tables-tree.css';

export interface WorkspaceTablesTreeSectionProps {
  spaceId: SpaceId;
  onSelectTable: (tableId: TableId) => void;
}

export function WorkspaceTablesTreeSection({
  spaceId,
  onSelectTable,
}: WorkspaceTablesTreeSectionProps) {
  const [tables, setTables] = useState<TableSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [expanded, setExpanded] = useState(true);

  useEffect(() => {
    if (!spaceId) {
      setTables([]);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    listTables(spaceId, controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) {
          setTables(Array.isArray(list) ? list : []);
          setLoading(false);
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setTables([]);
          setLoading(false);
        }
      });
    return () => controller.abort();
  }, [spaceId]);

  if (!spaceId) return null;

  return (
    <section className="wst-section" aria-label="空间数据表">
      <button
        type="button"
        className="wst-header"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className="wst-header-left">
          <span className="wst-chevron" aria-hidden="true">
            {expanded ? (
              <ChevronDown size={13} strokeWidth={1.75} />
            ) : (
              <ChevronRight size={13} strokeWidth={1.75} />
            )}
          </span>
          <span className="wst-title">数据表</span>
        </span>
        {tables.length > 0 ? (
          <span className="wst-total tabular-nums">{tables.length}</span>
        ) : null}
      </button>

      {expanded ? (
        loading && tables.length === 0 ? (
          <div className="wst-empty">正在加载数据表…</div>
        ) : tables.length === 0 ? (
          <div className="wst-empty">当前空间暂无数据表</div>
        ) : (
          <div className="wst-list">
            {tables.map((table) => (
              <button
                key={table.id}
                type="button"
                className="wst-row"
                onClick={() => onSelectTable(table.id)}
                title={table.description || table.name}
              >
                <span className="wst-row-icon" aria-hidden="true">
                  <Table2 size={14} strokeWidth={1.75} />
                </span>
                <span className="wst-row-name">{table.name}</span>
                <span className="wst-row-count tabular-nums">
                  {table.record_count}
                </span>
              </button>
            ))}
          </div>
        )
      ) : null}
    </section>
  );
}

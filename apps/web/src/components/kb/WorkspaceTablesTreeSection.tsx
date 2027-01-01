import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Table2 } from 'lucide-react';
import { humanizeApiError } from '../../api/client';
import { listTables } from '../../api/endpoints';
import type { SpaceId, TableId, TableSummary } from '../../api/types';
import { useAppRealtime } from '../../state/app-store';
import './workspace-tables-tree.css';

export interface WorkspaceTablesTreeSectionProps {
  spaceId: SpaceId;
  onSelectTable: (tableId: TableId) => void;
}

type TreeLoadState =
  | { kind: 'idle'; tables: TableSummary[] }
  | { kind: 'loading'; tables: TableSummary[] }
  | { kind: 'error'; tables: TableSummary[]; message: string };

export function WorkspaceTablesTreeSection({
  spaceId,
  onSelectTable,
}: WorkspaceTablesTreeSectionProps) {
  const { resyncEpoch } = useAppRealtime();
  const [loadState, setLoadState] = useState<TreeLoadState>({
    kind: 'idle',
    tables: [],
  });
  const [expanded, setExpanded] = useState(true);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    if (!spaceId) {
      setLoadState({ kind: 'idle', tables: [] });
      return;
    }
    const controller = new AbortController();
    setLoadState((prev) => ({ kind: 'loading', tables: prev.tables }));
    listTables(spaceId, controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) {
          setLoadState({
            kind: 'idle',
            tables: Array.isArray(list) ? list : [],
          });
        }
      })
      .catch((err) => {
        if (!controller.signal.aborted) {
          setLoadState((prev) => ({
            kind: 'error',
            tables: prev.tables,
            message: humanizeApiError(err),
          }));
        }
      });
    return () => controller.abort();
  }, [reloadTick, resyncEpoch, spaceId]);

  if (!spaceId) return null;

  const { tables } = loadState;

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
        loadState.kind === 'error' ? (
          <div className="kb-roster-error" role="alert">
            <span>{loadState.message}</span>
            <button
              type="button"
              className="wst-row"
              onClick={() => setReloadTick((prev) => prev + 1)}
            >
              重试加载数据表
            </button>
          </div>
        ) : loadState.kind === 'loading' && tables.length === 0 ? (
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

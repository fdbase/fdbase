import { useMemo, useState, type KeyboardEvent } from 'react';
import { Plus, Search, X } from 'lucide-react';
import type {
  WorkflowDefinitionSummary,
  WorkflowId,
  WorkflowRunSummary,
} from '../../api/workflows';
import { TRIGGER_KIND_LABELS } from './workflowConstants';

export interface WorkflowRailProps {
  workflows: WorkflowDefinitionSummary[];
  selectedWorkflowId: WorkflowId | null;
  runs: WorkflowRunSummary[];
  onSelectWorkflow: (id: WorkflowId) => void;
  onCreateWorkflow: () => void;
}

export function WorkflowRail({
  workflows,
  selectedWorkflowId,
  runs,
  onSelectWorkflow,
  onCreateWorkflow,
}: WorkflowRailProps) {
  const [query, setQuery] = useState('');

  const filteredWorkflows = useMemo(() => {
    const kw = query.trim().toLowerCase();
    if (!kw) return workflows;
    return workflows.filter(
      (wf) =>
        wf.name.toLowerCase().includes(kw) ||
        wf.description.toLowerCase().includes(kw) ||
        wf.trigger_kind.toLowerCase().includes(kw),
    );
  }, [query, workflows]);

  const latestStatusByWorkflow = useMemo(() => {
    const map = new Map<WorkflowId, WorkflowRunSummary['status']>();
    for (const run of runs) {
      if (!map.has(run.workflow_id)) {
        map.set(run.workflow_id, run.status);
      }
    }
    return map;
  }, [runs]);

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape' && query) {
      event.preventDefault();
      setQuery('');
    }
  };

  return (
    <aside className="wf-rail" aria-label="工作流列表">
      <div className="wf-rail-header">
        <span className="wf-rail-title">
          工作流（<span className="tabular-nums">{workflows.length}</span>）
        </span>
        <button
          type="button"
          className="wf-rail-add-btn"
          onClick={onCreateWorkflow}
        >
          <Plus size={13} strokeWidth={2} />
          <span>新建工作流</span>
        </button>
      </div>

      {workflows.length > 0 ? (
        <div className="wf-rail-search">
          <Search size={13} strokeWidth={1.75} className="wf-rail-search-icon" />
          <input
            type="text"
            className="wf-rail-search-input"
            aria-label="筛选工作流"
            placeholder="搜索工作流名称…"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleSearchKeyDown}
          />
          {query ? (
            <button
              type="button"
              className="wf-mini-btn"
              aria-label="清空搜索"
              onClick={() => setQuery('')}
            >
              <X size={11} strokeWidth={1.75} />
            </button>
          ) : null}
        </div>
      ) : null}

      {workflows.length === 0 ? (
        <div className="wf-rail-empty">
          <p className="wf-empty-desc">暂无工作流，点击上方按钮快速创建。</p>
        </div>
      ) : filteredWorkflows.length === 0 ? (
        <div className="wf-rail-empty">
          <p className="wf-empty-desc">未找到匹配的工作流。</p>
        </div>
      ) : (
        <div className="wf-rail-list" role="list">
          {filteredWorkflows.map((item) => {
            const isSelected = item.id === selectedWorkflowId;
            const latestStatus = latestStatusByWorkflow.get(item.id);
            const dotTone =
              latestStatus === 'waiting_approval'
                ? 'needs-you'
                : latestStatus === 'failed'
                  ? 'failed'
                  : latestStatus === 'running'
                    ? 'active'
                    : null;

            return (
              <button
                key={item.id}
                type="button"
                role="listitem"
                className={`wf-rail-item${isSelected ? ' is-selected' : ''}`}
                onClick={() => onSelectWorkflow(item.id)}
              >
                <div className="wf-rail-item-top">
                  <span className="wf-rail-item-name truncate">{item.name}</span>
                  <div className="wf-rail-item-trailing">
                    <span className="wf-version-tag tabular-nums">
                      v{item.version}
                    </span>
                    {dotTone ? (
                      <span
                        className={`wf-status-dot is-${dotTone}`}
                        aria-hidden="true"
                      />
                    ) : null}
                  </div>
                </div>
                <div className="wf-rail-item-meta">
                  <span className="wf-meta-pill">
                    {TRIGGER_KIND_LABELS[item.trigger_kind]}
                  </span>
                  <span className="wf-meta-pill tabular-nums">
                    {item.steps.length} 步
                  </span>
                  {!item.enabled ? (
                    <span className="wf-meta-pill is-muted">已停用</span>
                  ) : null}
                </div>
              </button>
            );
          })}
        </div>
      )}
    </aside>
  );
}

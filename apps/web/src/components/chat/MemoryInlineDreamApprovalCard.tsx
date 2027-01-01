import { useMemo, useState } from 'react';
import { Check, CheckCheck, X } from 'lucide-react';
import type {
  MemoryDreamBatchDecisionRequest,
  MemoryDreamProposalAction,
  MemoryDreamProposalView,
  MemoryDreamRunView,
} from '../../hooks/useMemoryHub';
import './memory-inline.css';

export interface MemoryInlineDreamApprovalCardProps {
  run: MemoryDreamRunView;
  proposals?: MemoryDreamProposalView[];
  onDecide: (req: MemoryDreamBatchDecisionRequest) => Promise<boolean>;
  className?: string;
}

type CardPhase =
  | { kind: 'pending' }
  | { kind: 'submitting' }
  | { kind: 'settled'; approvedCount: number; rejectedCount: number }
  | { kind: 'error'; message: string };

const ACTION_LABELS: Record<MemoryDreamProposalAction, string> = {
  add: '新增',
  update: '更新',
  move_cold: '迁冷层',
  retire: '归档',
};

/**
 * Pure helper constructing the batch HITL decision payload for partial or reject-all approval.
 */
export function buildDreamBatchDecisionPayload(
  proposals: ReadonlyArray<Pick<MemoryDreamProposalView, 'id'>>,
  selectedIds: ReadonlySet<string>,
  mode: 'apply_selected' | 'reject_all',
): MemoryDreamBatchDecisionRequest {
  if (mode === 'reject_all') {
    return {
      approved_proposal_ids: [],
      rejected_proposal_ids: proposals.map((item) => item.id),
    };
  }
  const approved: string[] = [];
  const rejected: string[] = [];
  for (const item of proposals) {
    if (selectedIds.has(item.id)) {
      approved.push(item.id);
    } else {
      rejected.push(item.id);
    }
  }
  return {
    approved_proposal_ids: approved,
    rejected_proposal_ids: rejected,
  };
}

export function MemoryInlineDreamApprovalCard({
  run,
  proposals: proposalsProp,
  onDecide,
  className,
}: MemoryInlineDreamApprovalCardProps) {
  const proposals = useMemo(
    () => proposalsProp ?? run.proposals ?? [],
    [proposalsProp, run.proposals],
  );

  const [selectedIds, setSelectedIds] = useState<Set<string>>(
    () => new Set(proposals.map((item) => item.id)),
  );
  const [phase, setPhase] = useState<CardPhase>(() =>
    run.status === 'completed' || run.status === 'undone'
      ? {
          kind: 'settled',
          approvedCount: run.applied_count,
          rejectedCount: Math.max(0, proposals.length - run.applied_count),
        }
      : { kind: 'pending' },
  );

  if (proposals.length === 0) {
    return null;
  }

  const allSelected =
    proposals.length > 0 && selectedIds.size === proposals.length;
  const isSubmitting = phase.kind === 'submitting';
  const rootBaseClass = className
    ? `mem-dream-card ${className}`
    : 'mem-dream-card';

  const toggleOne = (id: string) => {
    if (isSubmitting) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const toggleAll = () => {
    if (isSubmitting) return;
    setSelectedIds((prev) =>
      prev.size === proposals.length
        ? new Set()
        : new Set(proposals.map((item) => item.id)),
    );
  };

  const submitDecision = async (mode: 'apply_selected' | 'reject_all') => {
    if (isSubmitting) return;
    const payload = buildDreamBatchDecisionPayload(
      proposals,
      selectedIds,
      mode,
    );
    setPhase({ kind: 'submitting' });
    try {
      const ok = await onDecide(payload);
      if (ok) {
        setPhase({
          kind: 'settled',
          approvedCount: payload.approved_proposal_ids.length,
          rejectedCount: payload.rejected_proposal_ids.length,
        });
      } else {
        setPhase({ kind: 'error', message: '审批提交失败，请重试。' });
      }
    } catch {
      setPhase({ kind: 'error', message: '审批提交失败，请检查网络连接。' });
    }
  };

  if (phase.kind === 'settled') {
    const summaryText =
      phase.approvedCount === 0
        ? `已全部拒收 ${phase.rejectedCount} 条后台记忆整理提案`
        : `已合入 ${phase.approvedCount} 条，拒收 ${phase.rejectedCount} 条后台记忆提案`;
    return (
      <section
        className={`${rootBaseClass} is-settled`}
        aria-label="记忆整理审批结果"
        data-testid="memory-dream-approval-settled"
      >
        <span className="mem-dream-settled-text tabular-nums">
          {summaryText}
        </span>
        <span className="mem-inline-badge">已处理</span>
      </section>
    );
  }

  return (
    <section
      className={rootBaseClass}
      aria-label="后台记忆整理批量审批卡"
      data-testid="memory-dream-approval-card"
    >
      <header className="mem-dream-header">
        <div className="mem-dream-title-row">
          <h3 className="mem-dream-title">
            <span className="mem-dream-amber-dot" aria-hidden="true" />
            <span>审核本轮记忆整理提案</span>
          </h3>
          <span className="mem-inline-badge tabular-nums">
            已选 {selectedIds.size} / {proposals.length}
          </span>
        </div>
        <div className="mem-dream-context">
          <span>
            触发原因：{run.trigger_reason || '后台整理'} · 空间 {run.space_id}
          </span>
          <button
            type="button"
            className="mem-inline-action-btn tone-focus"
            disabled={isSubmitting}
            onClick={toggleAll}
          >
            <CheckCheck size={11} strokeWidth={1.85} aria-hidden="true" />
            <span>{allSelected ? '取消全选' : '全选'}</span>
          </button>
        </div>
      </header>

      <div className="mem-dream-list">
        {proposals.map((proposal) => {
          const checked = selectedIds.has(proposal.id);
          const isHot = proposal.tier === 'hot_index';
          const isRetire = proposal.action === 'retire';

          return (
            <article
              key={proposal.id}
              className={`mem-dream-row${checked ? ' is-selected' : ''}`}
            >
              <button
                type="button"
                role="checkbox"
                aria-checked={checked}
                aria-label={`选择提案 ${proposal.id}`}
                className={`mem-dream-check-btn tone-focus${checked ? ' is-checked' : ''}`}
                disabled={isSubmitting}
                onClick={() => toggleOne(proposal.id)}
              >
                {checked ? (
                  <Check size={12} strokeWidth={2.2} aria-hidden="true" />
                ) : null}
              </button>

              <div className="mem-dream-row-body">
                <div className="mem-dream-row-meta">
                  <span
                    className={`mem-inline-badge${isRetire ? ' is-danger' : ''}`}
                  >
                    {ACTION_LABELS[proposal.action]}
                  </span>
                  {proposal.tier ? (
                    <span
                      className={`mem-inline-badge${isHot ? ' is-hot' : ''}`}
                    >
                      {isHot ? '热层' : '冷层'}
                    </span>
                  ) : null}
                  {proposal.topic_path ? (
                    <span className="mem-citation-topic mem-inline-mono">
                      {proposal.topic_path}
                    </span>
                  ) : null}
                  {proposal.target_entry_id ? (
                    <span className="mem-citation-id mem-inline-mono">
                      #{proposal.target_entry_id}
                    </span>
                  ) : null}
                </div>

                <p className="mem-dream-row-content">{proposal.content}</p>

                <div className="mem-dream-quote-well">
                  <span className="mem-dream-quote-label">逐字原话证据</span>
                  <p className="mem-dream-quote-text">
                    {proposal.verbatim_quote}
                  </p>
                </div>
              </div>
            </article>
          );
        })}
      </div>

      {phase.kind === 'error' ? (
        <div className="mem-save-error" role="alert">
          {phase.message}
        </div>
      ) : null}

      <footer className="mem-dream-actions">
        <button
          type="button"
          className="mem-inline-ghost-btn tone-focus"
          disabled={isSubmitting}
          onClick={() => void submitDecision('reject_all')}
        >
          <X size={12} strokeWidth={1.85} aria-hidden="true" />
          <span>全部拒收</span>
        </button>

        <div className="mem-dream-action-group">
          <button
            type="button"
            className="mem-inline-primary-btn tone-focus"
            disabled={isSubmitting || selectedIds.size === 0}
            onClick={() => void submitDecision('apply_selected')}
          >
            <Check size={12} strokeWidth={2} aria-hidden="true" />
            <span className="tabular-nums">
              {isSubmitting
                ? '提交中…'
                : `合入已选 (${selectedIds.size}/${proposals.length})`}
            </span>
          </button>
        </div>
      </footer>
    </section>
  );
}

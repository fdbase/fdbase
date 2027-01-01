import { Check, ShieldAlert } from 'lucide-react';
import type { ApprovalId, ApprovalSummary } from '../../api/types';
import { formatApprovalCopy } from './approvalCopy';
import { approvalStatusLabel, riskLabel } from './types';

export interface InlineApprovalCardProps {
  readonly approval: ApprovalSummary;
  readonly busy: boolean;
  readonly error: string | null;
  readonly onDecide: (id: ApprovalId, decision: 'approve' | 'reject') => void;
  readonly onJumpToApprovals?: (approvalId?: ApprovalId) => void;
}

function settledPrefix(status: ApprovalSummary['status']): string {
  if (status === 'approved') return '✓ 已允许';
  if (status === 'rejected') return '✕ 已拒绝';
  return `— ${approvalStatusLabel(status)}`;
}

export function InlineApprovalCard({
  approval,
  busy,
  error,
  onDecide,
  onJumpToApprovals,
}: InlineApprovalCardProps) {
  const isPending = approval.status === 'pending';
  const copy = formatApprovalCopy({
    title: approval.title,
    summary: approval.summary,
    actionKind: approval.action_kind,
  });

  if (!isPending) {
    return (
      <div
        className={`chat-inline-approval is-settled is-${approval.status}`}
        role="region"
        aria-label={`审批结果：${copy.title}`}
        data-approval-settled="true"
      >
        <span className="chat-inline-approval-settled-title truncate">
          {settledPrefix(approval.status)} · {copy.title}
        </span>
        {onJumpToApprovals ? (
          <button
            type="button"
            className="chat-approval-link"
            onClick={() => onJumpToApprovals(approval.id)}
          >
            详情
          </button>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className="chat-inline-approval is-pending"
      role="region"
      aria-label={`审批请求：${copy.title}`}
    >
      <div className="chat-inline-approval-head">
        <span className="chat-inline-approval-badge">
          <span className="chat-approval-dot" aria-hidden="true" />
          <span>等待确认</span>
        </span>
        <span className={`chat-risk-pill is-${approval.risk_level}`}>
          {riskLabel(approval.risk_level)}
        </span>
      </div>

      <div className="chat-inline-approval-title-row">
        <span className="chat-inline-approval-title">{copy.title}</span>
        {copy.toolName ? (
          <code className="chat-approval-tool-code">{copy.toolName}</code>
        ) : null}
      </div>
      {copy.summary ? (
        <div className="chat-inline-approval-well">{copy.summary}</div>
      ) : null}

      {approval.allow_always_stripped ? (
        <div className="chat-inline-ceiling-note">
          <ShieldAlert size={12} strokeWidth={1.75} aria-hidden="true" />
          <span>受权限天花板约束，本次仅支持单次允许</span>
        </div>
      ) : null}

      {error ? (
        <div className="chat-inline-error" role="alert">
          {error}
        </div>
      ) : null}

      <div className="chat-inline-approval-footer">
        <div className="chat-inline-approval-actions">
          <button
            type="button"
            className="chat-approval-btn-reject"
            disabled={busy}
            onClick={() => onDecide(approval.id, 'reject')}
          >
            拒绝
          </button>
          <button
            type="button"
            className="chat-approval-btn-approve"
            disabled={busy}
            onClick={() => onDecide(approval.id, 'approve')}
          >
            <Check size={13} strokeWidth={2} />
            <span>{busy ? '处理中…' : '允许本次'}</span>
          </button>
        </div>

        {onJumpToApprovals ? (
          <button
            type="button"
            className="chat-approval-link"
            onClick={() => onJumpToApprovals(approval.id)}
          >
            查看详情
          </button>
        ) : null}
      </div>
    </div>
  );
}

import { useCallback, useState } from 'react';
import { Check, Loader2, X } from 'lucide-react';
import { humanizeApiError } from '../../api/client';
import { decideApproval } from '../../api/endpoints';
import type { ApprovalDecision } from '../../api/types';

export interface BotInlineApprovalCardProps {
  readonly approvalId: string;
  readonly toolName: string;
  readonly summary?: string;
  readonly initialStatus?: 'pending' | 'approved' | 'rejected';
  readonly onDecided?: (approvalId: string, decision: ApprovalDecision) => void;
}

export function BotInlineApprovalCard({
  approvalId,
  toolName,
  summary,
  initialStatus = 'pending',
  onDecided,
}: BotInlineApprovalCardProps) {
  const [status, setStatus] = useState<'pending' | 'approved' | 'rejected'>(
    initialStatus,
  );
  const [submitting, setSubmitting] = useState<ApprovalDecision | null>(null);
  const [error, setError] = useState<string | null>(null);

  const handleDecision = useCallback(
    async (decision: ApprovalDecision) => {
      if (submitting || status !== 'pending') return;
      setSubmitting(decision);
      setError(null);
      try {
        await decideApproval(approvalId, { decision });
        setStatus(decision === 'approve' ? 'approved' : 'rejected');
        onDecided?.(approvalId, decision);
      } catch (err) {
        setError(humanizeApiError(err));
      } finally {
        setSubmitting(null);
      }
    },
    [approvalId, onDecided, status, submitting],
  );

  if (status !== 'pending') {
    const isApproved = status === 'approved';
    return (
      <div
        className={`bots-inline-approval is-settled${isApproved ? ' is-approved' : ' is-rejected'}`}
        role="status"
      >
        <span className="bots-inline-approval-badge">
          <span className="bots-inline-approval-dot" aria-hidden="true" />
          <span>{isApproved ? '已批准' : '已驳回'}</span>
        </span>
        <code className="bots-inline-approval-tool">{toolName}</code>
        {summary ? (
          <span className="bots-inline-approval-settled-summary truncate">
            {summary}
          </span>
        ) : null}
      </div>
    );
  }

  return (
    <div
      className="bots-inline-approval is-pending"
      role="region"
      aria-label={`等待审批：${toolName}`}
    >
      <div className="bots-inline-approval-head">
        <span className="bots-inline-approval-badge">
          <span className="bots-inline-approval-dot" aria-hidden="true" />
          <span>等待人工审批</span>
        </span>
        <code className="bots-inline-approval-tool">{toolName}</code>
      </div>

      {summary ? (
        <div className="bots-inline-approval-well">{summary}</div>
      ) : null}

      {error ? (
        <div className="bots-inline-approval-error" role="alert">
          {error}
        </div>
      ) : null}

      <div className="bots-inline-approval-actions">
        <button
          type="button"
          className="bots-inline-approval-reject"
          disabled={submitting !== null}
          onClick={() => void handleDecision('reject')}
        >
          {submitting === 'reject' ? (
            <Loader2 size={12} strokeWidth={2} className="bots-spin" />
          ) : (
            <X size={12} strokeWidth={2} aria-hidden="true" />
          )}
          <span>驳回</span>
        </button>

        <button
          type="button"
          className="bots-inline-approval-approve"
          disabled={submitting !== null}
          onClick={() => void handleDecision('approve')}
        >
          {submitting === 'approve' ? (
            <Loader2 size={12} strokeWidth={2} className="bots-spin" />
          ) : (
            <Check size={12} strokeWidth={2.2} aria-hidden="true" />
          )}
          <span>批准</span>
        </button>
      </div>
    </div>
  );
}

import { useMemo, useState } from 'react';
import { Bell, Check, X } from 'lucide-react';
import { decideApproval } from '../api/endpoints';
import type { ApprovalId, ApprovalSummary, ConversationId } from '../api/types';
import { ActionTooltip, Popover } from '../primitives';
import { useAppActions, useAppApprovals } from '../state/app-store';
import './window-bar.css';

export interface ApprovalInboxPopoverProps {
  onOpenApprovalLog: () => void;
  onJumpToConversation?: (conversationId: ConversationId) => void;
  placement?: 'window-bar' | 'nav-rail';
}

function formatPayloadPreview(payload: unknown): string {
  if (payload == null) return '';
  if (typeof payload === 'string') return payload.trim();
  try {
    return JSON.stringify(payload, null, 2);
  } catch {
    return String(payload);
  }
}

export function ApprovalInboxPopover({
  onOpenApprovalLog,
  onJumpToConversation,
  placement = 'window-bar',
}: ApprovalInboxPopoverProps) {
  const { approvals, pendingApprovalCount } = useAppApprovals();
  const { refreshApprovals, refreshConversations } = useAppActions();
  const [open, setOpen] = useState(false);
  const [expandedId, setExpandedId] = useState<ApprovalId | null>(null);
  const [busyId, setBusyId] = useState<ApprovalId | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);

  const pendingItems = useMemo<ApprovalSummary[]>(
    () => approvals.filter((item) => item.status === 'pending'),
    [approvals],
  );

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    setErrorText(null);
    if (nextOpen) {
      void refreshApprovals();
    } else {
      setExpandedId(null);
    }
  };

  const handleDecide = async (
    item: ApprovalSummary,
    decision: 'approve' | 'reject',
  ) => {
    if (busyId) return;
    setBusyId(item.id);
    setErrorText(null);
    try {
      await decideApproval(item.id, { decision });
      if (expandedId === item.id) {
        setExpandedId(null);
      }
      await Promise.all([refreshApprovals(), refreshConversations()]);
    } catch (err) {
      setErrorText(err instanceof Error ? err.message : '审批提交失败，请重试');
    } finally {
      setBusyId(null);
    }
  };

  const handleOpenLog = () => {
    setOpen(false);
    onOpenApprovalLog();
  };

  const isNavRail = placement === 'nav-rail';

  return (
    <Popover.Root open={open} onOpenChange={handleOpenChange}>
      <ActionTooltip
        label={pendingApprovalCount > 0 ? '待审批通知' : '通知'}
        side={isNavRail ? 'right' : 'bottom'}
      >
        <Popover.Trigger
          className={`${isNavRail ? 'nav-rail-btn' : 'window-icon-btn'} approval-inbox-trigger${open ? ' is-active' : ''}`}
          aria-label={pendingApprovalCount > 0 ? '待审批通知（有待处理事项）' : '通知'}
          data-testid={isNavRail ? 'nav-rail-notifications-btn' : undefined}
        >
          <Bell size={isNavRail ? 18 : 15} strokeWidth={1.75} aria-hidden="true" />
          {pendingApprovalCount > 0 ? (
            <span className="approval-inbox-dot" aria-hidden="true">
              <span className="notification-dot needs-you" />
            </span>
          ) : null}
        </Popover.Trigger>
      </ActionTooltip>

      <Popover.Portal>
        <Popover.Positioner
          side={isNavRail ? 'right' : 'bottom'}
          align="end"
          sideOffset={isNavRail ? 10 : 8}
        >
          <Popover.Popup className="approval-inbox-popover" aria-label="待审批通知">
            <div className="approval-inbox-header">
              <span className="approval-inbox-title">待审批</span>
              <button
                type="button"
                className="approval-inbox-link"
                onClick={handleOpenLog}
              >
                审批记录
              </button>
            </div>

            {errorText ? (
              <p className="approval-inbox-error" role="alert">
                {errorText}
              </p>
            ) : null}

            {pendingItems.length === 0 ? (
              <div className="approval-inbox-empty">
                <p className="approval-inbox-empty-title">当前没有待审批事项</p>
              </div>
            ) : (
              <div className="approval-inbox-list">
                {pendingItems.map((item) => {
                  const expanded = expandedId === item.id;
                  const isAnyBusy = busyId !== null;
                  const payloadText = formatPayloadPreview(item.payload_json);
                  return (
                    <div key={item.id} className="approval-inbox-card">
                      <div className="approval-inbox-card-head">
                        <span
                          className="notification-dot needs-you"
                          aria-hidden="true"
                        />
                        <span className="approval-inbox-card-title">
                          {item.title}
                        </span>
                      </div>

                      <div className="approval-inbox-card-meta">
                        <span className="approval-inbox-action-kind">
                          {item.action_kind}
                        </span>
                        {item.risk_level === 'high' ||
                        item.risk_level === 'critical' ? (
                          <span className="approval-inbox-risk-high">高危</span>
                        ) : null}
                      </div>

                      {item.summary ? (
                        <p className="approval-inbox-summary">{item.summary}</p>
                      ) : null}

                      {expanded && payloadText ? (
                        <pre className="approval-inbox-payload">
                          {payloadText}
                        </pre>
                      ) : null}

                      <div className="approval-inbox-actions">
                        <div className="approval-inbox-actions-left">
                          {payloadText ? (
                            <button
                              type="button"
                              className="approval-inbox-text-btn"
                              onClick={() =>
                                setExpandedId(expanded ? null : item.id)
                              }
                            >
                              {expanded ? '收起参数' : '查看参数'}
                            </button>
                          ) : null}
                          {item.conversation_id && onJumpToConversation ? (
                            <button
                              type="button"
                              className="approval-inbox-text-btn"
                              onClick={() => {
                                setOpen(false);
                                if (item.conversation_id) {
                                  onJumpToConversation(item.conversation_id);
                                }
                              }}
                            >
                              查看对话
                            </button>
                          ) : null}
                        </div>

                        <div className="approval-inbox-actions-right">
                          <button
                            type="button"
                            className="approval-inbox-reject-btn"
                            disabled={isAnyBusy}
                            onClick={() => void handleDecide(item, 'reject')}
                          >
                            <X size={12} strokeWidth={2} aria-hidden="true" />
                            <span>拒绝</span>
                          </button>
                          <button
                            type="button"
                            className="approval-inbox-approve-btn"
                            disabled={isAnyBusy}
                            onClick={() => void handleDecide(item, 'approve')}
                          >
                            <Check size={12} strokeWidth={2} aria-hidden="true" />
                            <span>批准</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}

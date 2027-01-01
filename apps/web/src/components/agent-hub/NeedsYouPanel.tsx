import { useState } from 'react';
import {
  ArrowRight,
  Check,
  PanelRight,
  RefreshCw,
  ShieldAlert,
  Workflow,
  X,
} from 'lucide-react';
import type { NeedsYouResponse } from '../../api/agentHub';
import { humanizeApiError } from '../../api/client';
import { decideApproval } from '../../api/endpoints';
import type { ApprovalId, ConversationId, SpaceId } from '../../api/types';
import { useSidePaneOptional } from '../../shell/sidepane';
import { formatApprovalCopy } from '../../views/chat/approvalCopy';
import { riskLabel } from '../../views/chat/types';
import './agent-hub.css';

export interface NeedsYouPanelProps {
  readonly data: NeedsYouResponse | null;
  readonly onRefresh: () => void;
  readonly onResolved: () => void;
  readonly onOpenConversation: (id: ConversationId, spaceId?: SpaceId) => void;
  readonly onOpenWorkflows?: () => void;
}

export function NeedsYouPanel({
  data,
  onRefresh,
  onResolved,
  onOpenConversation,
  onOpenWorkflows,
}: NeedsYouPanelProps) {
  const sidePane = useSidePaneOptional();
  const [decidingId, setDecidingId] = useState<ApprovalId | null>(null);
  const [errorById, setErrorById] = useState<Record<string, string>>({});

  const approvals = data?.pending_approvals ?? [];
  const blockedWorkers = data?.blocked_workers ?? [];
  const waitingWorkflows = data?.waiting_workflows ?? [];
  const isEmpty =
    approvals.length === 0 &&
    blockedWorkers.length === 0 &&
    waitingWorkflows.length === 0;

  const handleDecide = async (
    id: ApprovalId,
    decision: 'approve' | 'reject',
  ) => {
    if (decidingId) return;
    setDecidingId(id);
    setErrorById((prev) => {
      if (!prev[id]) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
    try {
      await decideApproval(id, { decision });
      onResolved();
    } catch (err) {
      setErrorById((prev) => ({ ...prev, [id]: humanizeApiError(err) }));
    } finally {
      setDecidingId(null);
    }
  };

  return (
    <div className="agent-hub-pane" aria-label="需要我处理">
      <header className="agent-hub-pane-header">
        <div className="agent-hub-pane-title-group">
          <h2 className="agent-hub-pane-title">需要我处理</h2>
          <span className="agent-hub-pane-sub">
            汇总当前空间待拍板审批、阻塞任务与等待确认的自动化流程
          </span>
        </div>
        <button
          type="button"
          className="agent-hub-icon-btn"
          aria-label="刷新待处理列表"
          title="刷新"
          onClick={onRefresh}
        >
          <RefreshCw size={14} strokeWidth={1.75} />
        </button>
      </header>

      <div className="agent-hub-pane-scroll">
        {isEmpty ? (
          <div className="agent-hub-empty">
            <p className="agent-hub-empty-title">当前没有需要你处理的事项</p>
            <p className="agent-hub-empty-sub">
              有新的审批请求或阻塞任务时，左侧栏会自动浮现提示。
            </p>
          </div>
        ) : null}

        {approvals.length > 0 ? (
          <section className="agent-hub-section" aria-label="待审批操作">
            <h3 className="agent-hub-section-title">待审批操作</h3>
            <div className="agent-hub-card-list">
              {approvals.map((entry) => {
                const item = entry.approval;
                const copy = formatApprovalCopy({
                  title: item.title,
                  summary: item.summary,
                  actionKind: item.action_kind,
                });
                const busy = decidingId === item.id;
                const errMsg = errorById[item.id];
                const ceilingHeld = Boolean(
                  entry.allow_always_stripped || entry.held_ceiling,
                );

                return (
                  <article key={item.id} className="agent-hub-item-card">
                    <div className="agent-hub-item-head">
                      <span className="agent-hub-item-title-row">
                        <span
                          className="notification-dot needs-you"
                          aria-hidden="true"
                        />
                        <span className="agent-hub-item-title">{copy.title}</span>
                      </span>
                      <span className="agent-hub-item-meta">
                        {riskLabel(item.risk_level)}
                      </span>
                    </div>

                    {copy.summary ? (
                      <div className="agent-hub-item-well">{copy.summary}</div>
                    ) : null}

                    {ceilingHeld ? (
                      <div className="agent-hub-ceiling-note">
                        <ShieldAlert size={12} strokeWidth={1.75} aria-hidden="true" />
                        <span>
                          受跨信任域权限天花板约束，本回合仅支持单次确认
                        </span>
                      </div>
                    ) : null}

                    {errMsg ? (
                      <div className="agent-hub-inline-error" role="alert">
                        {errMsg}
                      </div>
                    ) : null}

                    <div className="agent-hub-item-footer">
                      <div className="agent-hub-item-actions">
                        <button
                          type="button"
                          className="agent-hub-btn"
                          disabled={busy}
                          onClick={() => void handleDecide(item.id, 'reject')}
                        >
                          <X size={12} strokeWidth={2} aria-hidden="true" />
                          <span>拒绝</span>
                        </button>
                        <button
                          type="button"
                          className="agent-hub-btn is-primary"
                          disabled={busy}
                          onClick={() => void handleDecide(item.id, 'approve')}
                        >
                          <Check size={12} strokeWidth={2} aria-hidden="true" />
                          <span>{busy ? '处理中…' : '允许本次'}</span>
                        </button>
                      </div>
                      {item.conversation_id ? (
                        <button
                          type="button"
                          className="agent-hub-link-btn"
                          onClick={() =>
                            onOpenConversation(item.conversation_id!, item.space_id)
                          }
                        >
                          <span>进入会话</span>
                          <ArrowRight size={12} strokeWidth={1.75} aria-hidden="true" />
                        </button>
                      ) : null}
                    </div>
                  </article>
                );
              })}
            </div>
          </section>
        ) : null}

        {blockedWorkers.length > 0 ? (
          <section className="agent-hub-section" aria-label="阻塞的后台任务">
            <h3 className="agent-hub-section-title">阻塞的后台任务</h3>
            <div className="agent-hub-card-list">
              {blockedWorkers.map((worker) => (
                <article
                  key={worker.conversation.id}
                  className="agent-hub-item-card"
                >
                  <div className="agent-hub-item-head">
                    <span className="agent-hub-item-title-row">
                      <span
                        className="notification-dot failed"
                        aria-hidden="true"
                      />
                      <span className="agent-hub-item-title">
                        {worker.conversation.title || '后台子任务'}
                      </span>
                    </span>
                  </div>
                  <div className="agent-hub-item-well">
                    {worker.blocked_reason ||
                      worker.conversation.last_message_preview ||
                      '需要你的补充信息后才能继续执行'}
                  </div>
                  <div className="agent-hub-item-footer">
                    <div className="agent-hub-item-actions">
                      <button
                        type="button"
                        className="agent-hub-btn is-primary"
                        onClick={() =>
                          onOpenConversation(
                            worker.conversation.id,
                            worker.conversation.space_id,
                          )
                        }
                      >
                        <span>进入直接插话</span>
                        <ArrowRight size={12} strokeWidth={1.75} aria-hidden="true" />
                      </button>
                      {sidePane ? (
                        <button
                          type="button"
                          className="agent-hub-btn"
                          onClick={() =>
                            sidePane.openSidePaneTab({
                              kind: 'agent_chat',
                              title: worker.conversation.title || '后台子任务',
                              uri: `fdb://${worker.conversation.space_id}/chat/${worker.conversation.id}`,
                              scope: 'session',
                              payload: {
                                conversationId: worker.conversation.id,
                                isWorker: true,
                              },
                            })
                          }
                        >
                          <PanelRight size={12} strokeWidth={1.75} aria-hidden="true" />
                          <span>副屏对照</span>
                        </button>
                      ) : null}
                    </div>
                  </div>
                </article>
              ))}
            </div>
          </section>
        ) : null}

        {waitingWorkflows.length > 0 ? (
          <section className="agent-hub-section" aria-label="等待确认的工作流">
            <h3 className="agent-hub-section-title">等待确认的工作流</h3>
            <div className="agent-hub-card-list">
              {waitingWorkflows.map((wf) => (
                <article key={wf.run_id} className="agent-hub-item-card">
                  <div className="agent-hub-item-head">
                    <span className="agent-hub-item-title-row">
                      <Workflow size={13} strokeWidth={1.75} aria-hidden="true" />
                      <span className="agent-hub-item-title">
                        工作流运行 {wf.run_id.slice(0, 8)}
                      </span>
                    </span>
                    <span className="agent-hub-item-meta">
                      {wf.trigger_source}
                    </span>
                  </div>
                  {onOpenWorkflows || sidePane ? (
                    <div className="agent-hub-item-footer">
                      {sidePane ? (
                        <button
                          type="button"
                          className="agent-hub-btn"
                          onClick={() =>
                            sidePane.openSidePaneTab({
                              kind: 'workflow_run',
                              title: `运行 ${wf.run_id.slice(0, 8)}`,
                              uri: `fdb://${sidePane.activeSpaceId ?? 'space'}/workflows/runs/${wf.run_id}`,
                              payload: { workflowRunId: wf.run_id },
                            })
                          }
                        >
                          <PanelRight size={12} strokeWidth={1.75} aria-hidden="true" />
                          <span>副屏查看</span>
                        </button>
                      ) : null}
                      {onOpenWorkflows ? (
                        <button
                          type="button"
                          className="agent-hub-link-btn"
                          onClick={onOpenWorkflows}
                        >
                          <span>前往自动化与工作流</span>
                          <ArrowRight size={12} strokeWidth={1.75} aria-hidden="true" />
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </article>
              ))}
            </div>
          </section>
        ) : null}
      </div>
    </div>
  );
}

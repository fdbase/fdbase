import { Check, Copy, RefreshCw, ShieldCheck } from 'lucide-react';
import type {
  ApprovalId,
  ApprovalRiskLevel,
  ApprovalStatus,
  ConversationId,
  SpaceId,
} from '../api/types';
import { useApprovals } from '../hooks/useApprovals';
import './approvals-view.css';

function formatTimestamp(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const mo = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${mo}-${dd} ${hh}:${mm}`;
}

function statusText(status: ApprovalStatus): string {
  switch (status) {
    case 'pending':
      return '待审批';
    case 'approved':
      return '已批准';
    case 'rejected':
      return '已拒绝';
    case 'expired':
      return '已过期';
  }
}

function riskText(level: ApprovalRiskLevel): string {
  switch (level) {
    case 'critical':
      return '极高风险';
    case 'high':
      return '高风险';
    case 'medium':
      return '中风险';
    case 'low':
      return '低风险';
  }
}

/* ==========================================================================
   Live Real-API Approvals Center
   ========================================================================== */

export interface LiveApprovalsViewProps {
  selectedApprovalId?: ApprovalId | null;
  onSelectApproval?: (id: ApprovalId | null) => void;
  spaceId?: SpaceId | null;
  onJumpToConversation?: (conversationId: ConversationId) => void;
}

export function LiveApprovalsView({
  selectedApprovalId,
  onSelectApproval,
  spaceId,
  onJumpToConversation,
}: LiveApprovalsViewProps) {
  const {
    filter,
    counts,
    filteredApprovals,
    activeApproval,
    spaceNameMap,
    note,
    setNote,
    refreshing,
    submitting,
    errorMessage,
    copiedPayload,
    formattedPayload,
    emptyMessage,
    handleFilterChange,
    handleSelect,
    handleRefresh,
    handleDecide,
    handleCopyPayload,
    handleNoteCompositionStart,
    handleNoteCompositionEnd,
    handleNoteKeyDown,
  } = useApprovals({
    selectedApprovalId,
    onSelectApproval,
    spaceId,
  });

  return (
    <div className="approvals-center">
      <div className="approvals-toolbar">
        <div
          className="approvals-segmented"
          role="tablist"
          aria-label="审批状态筛选"
        >
          {(
            [
              { id: 'pending', label: '待审批', count: counts.pending },
              { id: 'decided', label: '已处理', count: counts.decided },
              { id: 'all', label: '全部', count: counts.all },
            ] as const
          ).map((tab) => {
            const active = filter === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`approvals-seg-btn ${active ? 'is-active' : ''}`}
                onClick={() => handleFilterChange(tab.id)}
              >
                <span>{tab.label}</span>
                <span className="approvals-seg-count tabular-nums">
                  {tab.count}
                </span>
              </button>
            );
          })}
        </div>

        <button
          type="button"
          className="approvals-refresh-btn"
          onClick={() => void handleRefresh()}
          disabled={refreshing}
          aria-label="刷新审批列表"
        >
          <RefreshCw
            size={13}
            strokeWidth={1.75}
            className={refreshing ? 'is-spinning' : undefined}
          />
          <span>刷新</span>
        </button>
      </div>

      {filteredApprovals.length === 0 ? (
        <div className="approvals-empty">
          <div className="approvals-empty-icon" aria-hidden="true">
            <ShieldCheck size={22} strokeWidth={1.6} />
          </div>
          <p className="approvals-empty-title">{emptyMessage}</p>
          <p className="approvals-empty-sub">
            当 Agent 触发高风险或受控写操作时，审批请求会实时出现在这里。
          </p>
        </div>
      ) : (
        <div className="approvals-split">
          <div className="approvals-list" role="listbox" aria-label="审批列表">
            {filteredApprovals.map((item) => {
              const selected = activeApproval?.id === item.id;
              const spaceName = spaceNameMap.get(item.space_id) ?? '默认空间';
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  className={`approval-list-row ${selected ? 'is-selected' : ''}`}
                  onClick={() => handleSelect(item.id)}
                >
                  <div className="approval-row-top">
                    <span className="approval-row-title-wrap">
                      {item.status === 'pending' ? (
                        <span
                          className="approval-pending-dot"
                          aria-label="待审批"
                        />
                      ) : null}
                      <span className="approval-row-title">{item.title}</span>
                    </span>
                    <span className="approval-row-time tabular-nums">
                      {formatTimestamp(item.created_at)}
                    </span>
                  </div>

                  {item.summary ? (
                    <p className="approval-row-summary">{item.summary}</p>
                  ) : null}

                  <div className="approval-row-meta">
                    <span className={`approval-risk-pill is-${item.risk_level}`}>
                      {riskText(item.risk_level)}
                    </span>
                    <span className="approval-row-space">{spaceName}</span>
                    {item.status !== 'pending' ? (
                      <span className={`approval-row-status is-${item.status}`}>
                        {statusText(item.status)}
                      </span>
                    ) : null}
                  </div>
                </button>
              );
            })}
          </div>

          {activeApproval ? (
            <div className="approvals-detail-pane">
              <div className="approvals-container">
                <header className="approval-header">
                  <div className="approval-badges-row">
                    <span
                      className={`approval-status-badge is-${activeApproval.status}`}
                    >
                      <span className="approval-status-dot" aria-hidden="true" />
                      <span>{statusText(activeApproval.status)}</span>
                    </span>
                    <span
                      className={`approval-risk-pill is-${activeApproval.risk_level}`}
                    >
                      {riskText(activeApproval.risk_level)}
                    </span>
                  </div>
                  <h2 className="approval-title">{activeApproval.title}</h2>
                  {activeApproval.summary ? (
                    <p className="approval-subtitle">
                      {activeApproval.summary}
                    </p>
                  ) : null}
                </header>

                <section className="approval-detail-card" aria-label="审批详情">
                  <div className="approval-meta-grid">
                    <div className="approval-meta-cell">
                      <span className="approval-meta-label">所属空间</span>
                      <span className="approval-meta-value">
                        {spaceNameMap.get(activeApproval.space_id) ?? '默认空间'}
                      </span>
                    </div>
                    <div className="approval-meta-cell">
                      <span className="approval-meta-label">动作类型</span>
                      <span className="approval-meta-value approval-mono">
                        {activeApproval.action_kind}
                      </span>
                    </div>
                    <div className="approval-meta-cell">
                      <span className="approval-meta-label">发起时间</span>
                      <span className="approval-meta-value tabular-nums">
                        {formatTimestamp(activeApproval.created_at)}
                      </span>
                    </div>
                    <div className="approval-meta-cell">
                      <span className="approval-meta-label">
                        {activeApproval.decided_at ? '处理时间' : '关联会话'}
                      </span>
                      <span className="approval-meta-value tabular-nums">
                        {activeApproval.decided_at ? (
                          formatTimestamp(activeApproval.decided_at)
                        ) : activeApproval.conversation_id &&
                          onJumpToConversation ? (
                          <button
                            type="button"
                            className="approval-conv-link"
                            onClick={() =>
                              onJumpToConversation(
                                activeApproval.conversation_id!,
                              )
                            }
                          >
                            跳转至原对话
                          </button>
                        ) : (
                          '—'
                        )}
                      </span>
                    </div>
                  </div>

                  <div className="approval-payload-box">
                    <div className="approval-payload-head">
                      <span>操作参数（JSON）</span>
                      <button
                        type="button"
                        className="approval-copy-btn"
                        onClick={() => void handleCopyPayload()}
                      >
                        {copiedPayload ? (
                          <>
                            <Check size={12} strokeWidth={2} />
                            <span>已复制</span>
                          </>
                        ) : (
                          <>
                            <Copy size={12} strokeWidth={1.75} />
                            <span>复制</span>
                          </>
                        )}
                      </button>
                    </div>
                    <pre className="approval-command">
                      <code>{formattedPayload}</code>
                    </pre>
                  </div>
                </section>

                {errorMessage ? (
                  <div className="approval-error-banner" role="alert">
                    {errorMessage}
                  </div>
                ) : null}

                {activeApproval.status === 'pending' ? (
                  <section
                    className="approval-decision-box"
                    aria-label="人工裁决"
                  >
                    <textarea
                      className="approval-note-input"
                      value={note}
                      onChange={(e) => setNote(e.target.value)}
                      onCompositionStart={handleNoteCompositionStart}
                      onCompositionEnd={handleNoteCompositionEnd}
                      onKeyDown={handleNoteKeyDown}
                      placeholder="可选：填写批准或拒绝理由，将同步写入审计日志…"
                    />
                    <div className="approval-actions">
                      <button
                        type="button"
                        className="approval-btn-reject"
                        disabled={submitting !== null}
                        onClick={() => void handleDecide('reject')}
                      >
                        {submitting === 'reject' ? '提交中…' : '拒绝'}
                      </button>
                      <button
                        type="button"
                        className="approval-btn-approve"
                        disabled={submitting !== null}
                        onClick={() => void handleDecide('approve')}
                      >
                        {submitting === 'approve' ? '提交中…' : '批准'}
                      </button>
                    </div>
                  </section>
                ) : (
                  <div className="approval-resolved-note">
                    裁决记录：
                    {activeApproval.decision_note ||
                      `已标记为${statusText(activeApproval.status)}并写入审计日志。`}
                  </div>
                )}
              </div>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}

export type ApprovalsViewProps = LiveApprovalsViewProps;

export function ApprovalsView(props: ApprovalsViewProps) {
  return <LiveApprovalsView {...props} />;
}

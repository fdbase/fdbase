import { useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  AtSign,
  Check,
  CornerUpLeft,
  File,
  FileText,
  MessageSquarePlus,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Square,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import type {
  ApprovalId,
  ApprovalSummary,
  ConversationSummary,
  DocumentCitation,
  DocumentId,
} from '../api/types';
import { SourcePreviewSheet } from '../components/SourcePreviewSheet';
import {
  extractCitations,
  extractPersistedToolSteps,
  useChatCanvas,
} from '../hooks/useChatCanvas';
import type {
  DeclarativeCardAction,
  DeclarativeCardSpec,
} from '../plugins/types';
import type { NavSection } from '../shell/NavRail';
import { useAppState } from '../state/app-store';
import { MarkdownText } from './chat/MarkdownText';
import { ThinkingRow, type ToolTraceStep } from './chat/ThinkingRow';
import './chat-canvas.css';

/* ==========================================================================
   Display Formatting Helpers
   ========================================================================== */

function formatMessageTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();

  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  if (sameDay) {
    return `${hh}:${mm}`;
  }
  const mo = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${mo}-${dd} ${hh}:${mm}`;
}

function riskLabel(level: ApprovalSummary['risk_level']): string {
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

function approvalStatusLabel(status: ApprovalSummary['status']): string {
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

/* ==========================================================================
   Inline Approval Card inside Chat Stream
   ========================================================================== */

interface InlineApprovalCardProps {
  approval: ApprovalSummary;
  busy: boolean;
  error: string | null;
  onDecide: (id: ApprovalId, decision: 'approve' | 'reject') => void;
  onJumpToApprovals?: (approvalId?: ApprovalId) => void;
}

function InlineApprovalCard({
  approval,
  busy,
  error,
  onDecide,
  onJumpToApprovals,
}: InlineApprovalCardProps) {
  const isPending = approval.status === 'pending';

  return (
    <div
      className={`chat-inline-approval is-${approval.status}`}
      role="region"
      aria-label={`审批请求：${approval.title}`}
    >
      <div className="chat-inline-approval-head">
        <span className="chat-inline-approval-badge">
          <span className="chat-approval-dot" aria-hidden="true" />
          <span>{approvalStatusLabel(approval.status)}</span>
        </span>
        <span className={`chat-risk-pill is-${approval.risk_level}`}>
          {riskLabel(approval.risk_level)}
        </span>
      </div>

      <div className="chat-inline-approval-title">{approval.title}</div>
      {approval.summary ? (
        <p className="chat-inline-approval-summary">{approval.summary}</p>
      ) : null}

      {error ? (
        <div className="chat-inline-error" role="alert">
          {error}
        </div>
      ) : null}

      <div className="chat-inline-approval-footer">
        {isPending ? (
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
              <span>{busy ? '处理中…' : '批准'}</span>
            </button>
          </div>
        ) : (
          <span className="chat-inline-approval-resolved">
            {approval.decision_note ||
              `状态：${approvalStatusLabel(approval.status)}`}
          </span>
        )}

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

/* ==========================================================================
   Live Real-API ChatCanvas
   ========================================================================== */

const VALID_NAV_SECTIONS: ReadonlySet<NavSection> = new Set([
  'chat',
  'approvals',
  'kb',
  'tables',
  'calendar',
  'meetings',
  'projects',
  'workflows',
  'devstudio',
  'extensions',
  'settings',
]);

export interface LiveChatCanvasProps {
  conversation: ConversationSummary | null;
  onCreateConversation?: () => void;
  onJumpToApprovals?: (approvalId?: ApprovalId) => void;
  onOpenDocument?: (documentId: DocumentId) => void;
  onNavigateSection?: (section: NavSection) => void;
}

export function LiveChatCanvas({
  conversation,
  onCreateConversation,
  onJumpToApprovals,
  onOpenDocument,
  onNavigateSection,
}: LiveChatCanvasProps) {
  const { isPluginEnabled } = useAppState();
  const [previewCitation, setPreviewCitation] =
    useState<DocumentCitation | null>(null);

  const handleArtifactAction = (
    action: DeclarativeCardAction,
    spec: DeclarativeCardSpec,
  ) => {
    if (action.intent === 'hitl_write' || action.id.startsWith('hitl:')) {
      onJumpToApprovals?.();
      return;
    }
    if (action.id.startsWith('nav:')) {
      const target = action.id.slice('nav:'.length) as NavSection;
      if (target === 'approvals') {
        onJumpToApprovals?.();
      } else if (VALID_NAV_SECTIONS.has(target)) {
        onNavigateSection?.(target);
      }
      return;
    }
    const payloadUri =
      typeof action.payload?.uri === 'string' ? action.payload.uri : undefined;
    const candidateUri = payloadUri ?? spec.sourceUri;
    if (candidateUri && candidateUri.startsWith('fdb://')) {
      void navigator.clipboard?.writeText(candidateUri).catch(() => {});
    }
  };

  const {
    streamContainerRef,
    textareaRef,
    messages,
    loadingMessages,
    loadError,
    loadHistory,
    draft,
    replyTo,
    setReplyTo,
    handleQuoteMessage,
    isStreaming,
    streamError,
    clearStreamError,
    spaceDocs,
    citedDocs,
    removeCitedDoc,
    spaceSkills,
    activeSkill,
    setActiveSkill,
    slashOpen,
    skillPickerOpen,
    mentionOpen,
    filteredSlashOptions,
    clampedSlashIdx,
    clampedSkillIdx,
    filteredMentionDocs,
    clampedMentionIdx,
    closePopover,
    setPopoverActiveIdx,
    toggleSlashPopover,
    toggleSkillPicker,
    toggleMentionPicker,
    handleSelectSkill,
    handleSelectSlashOption,
    handleSelectMentionDoc,
    handleComposerChange,
    handleComposerCompositionStart,
    handleComposerCompositionEnd,
    handleComposerKeyDown,
    streamedToolTraces,
    messageById,
    approvalById,
    unattachedApprovals,
    decidingId,
    decideErrors,
    handleDecideInline,
    handleStopStream,
    handleSend,
    showScrollBottom,
    scrollToBottom,
    handleStreamScroll,
    modelOptions,
    currentModelSelectValue,
    handleModelSelectChange,
  } = useChatCanvas(conversation);

  if (!conversation) {
    return (
      <div className="chat-canvas chat-canvas-empty">
        <div className="chat-empty-state">
          <div className="chat-empty-icon" aria-hidden="true">
            <MessageSquarePlus size={22} strokeWidth={1.6} />
          </div>
          <h2 className="chat-empty-title">开始一段新的对话</h2>
          <p className="chat-empty-desc">
            选择左侧会话继续协作，或新建对话在当前空间内安全调用模型与审批流程。
          </p>
          {onCreateConversation ? (
            <button
              type="button"
              className="chat-empty-cta"
              onClick={onCreateConversation}
            >
              <Plus size={15} strokeWidth={2} />
              <span>新建对话</span>
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="chat-canvas">
      <div
        ref={streamContainerRef}
        className="chat-stream"
        onScroll={handleStreamScroll}
      >
        <div className="chat-stream-inner">
          {conversation.pending_approval_count > 0 ? (
            <div className="chat-approval-banner" role="status">
              <span className="chat-approval-banner-left">
                <span className="chat-approval-dot" aria-hidden="true" />
                <span>
                  待审批：
                  {conversation.pending_approval_title ||
                    `${conversation.pending_approval_count} 项操作等待确认`}
                </span>
              </span>
              {onJumpToApprovals ? (
                <button
                  type="button"
                  className="chat-approval-link"
                  onClick={() => onJumpToApprovals()}
                >
                  前往审批
                </button>
              ) : null}
            </div>
          ) : null}

          {loadingMessages && messages.length === 0 ? (
            <div className="chat-status-hint" role="status">
              正在加载会话消息…
            </div>
          ) : null}

          {loadError ? (
            <div className="chat-error-banner" role="alert">
              <span>{loadError}</span>
              <button
                type="button"
                className="chat-retry-btn"
                onClick={() => void loadHistory(conversation.id)}
              >
                <RefreshCw size={12} strokeWidth={1.75} />
                <span>重试</span>
              </button>
            </div>
          ) : null}

          {!loadingMessages && !loadError && messages.length === 0 ? (
            <div className="chat-status-hint">
              会话已就绪，输入下方消息即可开始对话。
            </div>
          ) : null}

          {messages.map((msg) => {
            const isUser = msg.role === 'user';
            const quotedMsg = msg.reply_to_id
              ? messageById.get(msg.reply_to_id)
              : undefined;
            const linkedApproval = msg.approval_id
              ? approvalById.get(msg.approval_id)
              : undefined;
            const msgCitations = extractCitations(msg.metadata_json);
            const persistedSteps = extractPersistedToolSteps(msg.metadata_json);
            const liveSteps = streamedToolTraces[msg.id];
            const msgToolSteps: ToolTraceStep[] =
              persistedSteps.length > 0
                ? persistedSteps.map((step, idx) => ({
                    ...step,
                    id: step.id ?? `${msg.id}-tool-${idx}`,
                    arguments:
                      step.arguments !== undefined
                        ? step.arguments
                        : liveSteps?.[idx]?.arguments,
                    duration_ms:
                      step.duration_ms !== undefined
                        ? step.duration_ms
                        : liveSteps?.[idx]?.duration_ms,
                  }))
                : (liveSteps ?? []);

            return (
              <article
                key={msg.id}
                className={`chat-row ${isUser ? 'is-user' : 'is-agent'}`}
              >
                <div className="chat-meta">
                  <span>{msg.author_name || (isUser ? '我' : 'Agent')}</span>
                  <span className="tabular-nums">
                    {formatMessageTime(msg.created_at)}
                  </span>
                  {msg.status === 'cancelled' ? (
                    <span className="chat-meta-tag">已停止</span>
                  ) : null}
                  {msg.status === 'failed' ? (
                    <span className="chat-meta-tag is-failed">失败</span>
                  ) : null}
                  {msg.content.trim().length > 0 ? (
                    <button
                      type="button"
                      className="chat-quote-btn"
                      onClick={() =>
                        handleQuoteMessage({
                          messageId: msg.id,
                          author: msg.author_name || (isUser ? '我' : 'Agent'),
                          excerpt: msg.content
                            .replace(/\s+/g, ' ')
                            .slice(0, 90),
                        })
                      }
                    >
                      <CornerUpLeft size={12} strokeWidth={1.75} />
                      <span>引用</span>
                    </button>
                  ) : null}
                </div>

                <div
                  className={`chat-bubble ${isUser ? 'is-user' : 'is-agent'}`}
                >
                  {quotedMsg ? (
                    <div className="chat-quote-block">
                      <span className="chat-quote-author">
                        回复 {quotedMsg.author_name}
                      </span>
                      <span className="chat-quote-excerpt">
                        {quotedMsg.content.replace(/\s+/g, ' ').slice(0, 100)}
                      </span>
                    </div>
                  ) : msg.reply_to_id ? (
                    <div className="chat-quote-block">
                      <span className="chat-quote-author">引用消息</span>
                    </div>
                  ) : null}

                  {!isUser && msgToolSteps.length > 0 ? (
                    <ThinkingRow
                      steps={msgToolSteps}
                      isStreaming={msg.status === 'streaming'}
                    />
                  ) : null}

                  {msg.content ? (
                    isUser ? (
                      <p className="chat-text">{msg.content}</p>
                    ) : (
                      <MarkdownText
                        content={msg.content}
                        onArtifactAction={handleArtifactAction}
                      />
                    )
                  ) : msg.status === 'streaming' &&
                    msgToolSteps.length === 0 ? (
                    <span
                      className="chat-streaming-indicator"
                      aria-label="正在生成"
                    >
                      <span className="chat-streaming-dot" />
                      <span className="chat-streaming-dot" />
                      <span className="chat-streaming-dot" />
                    </span>
                  ) : null}

                  {linkedApproval ? (
                    <InlineApprovalCard
                      approval={linkedApproval}
                      busy={decidingId === linkedApproval.id}
                      error={decideErrors[linkedApproval.id] ?? null}
                      onDecide={(id, decision) =>
                        void handleDecideInline(id, decision)
                      }
                      onJumpToApprovals={onJumpToApprovals}
                    />
                  ) : null}
                </div>

                {msgCitations.length > 0 ? (
                  <div
                    className={`chat-citation-row ${isUser ? 'is-user' : 'is-agent'}`}
                    aria-label="引用的知识库文档"
                  >
                    {msgCitations.map((citation) => (
                      <button
                        key={citation.document_id}
                        type="button"
                        className="chat-citation-pill"
                        title={citation.excerpt || citation.title}
                        onClick={() => {
                          if (isPluginEnabled('core.refinery')) {
                            setPreviewCitation(citation);
                          } else {
                            onOpenDocument?.(citation.document_id);
                          }
                        }}
                      >
                        <FileText
                          size={11}
                          strokeWidth={1.75}
                          aria-hidden="true"
                        />
                        <span>{citation.title}</span>
                      </button>
                    ))}
                  </div>
                ) : null}
              </article>
            );
          })}

          {unattachedApprovals.map((item) => (
            <div key={item.id} className="chat-unattached-approval">
              <InlineApprovalCard
                approval={item}
                busy={decidingId === item.id}
                error={decideErrors[item.id] ?? null}
                onDecide={(id, decision) =>
                  void handleDecideInline(id, decision)
                }
                onJumpToApprovals={onJumpToApprovals}
              />
            </div>
          ))}
        </div>
      </div>

      {showScrollBottom ? (
        <div className="chat-scroll-bottom-wrap">
          <button
            type="button"
            className="chat-scroll-bottom-btn"
            onClick={() => scrollToBottom('smooth')}
          >
            <ArrowDown size={13} strokeWidth={2} />
            <span>回到底部</span>
          </button>
        </div>
      ) : null}

      <div className="composer-region">
        <div className="composer-shell">
          {slashOpen ? (
            <div
              className="composer-mention-popover"
              role="listbox"
              aria-label="选择斜杠命令或 Agent 工具"
            >
              <div className="composer-mention-header">
                <span>空间技能与斜杠命令</span>
                <button
                  type="button"
                  className="composer-reply-close"
                  aria-label="关闭命令选择器"
                  onClick={closePopover}
                >
                  <X size={12} strokeWidth={1.75} />
                </button>
              </div>
              {filteredSlashOptions.length === 0 ? (
                <div className="composer-mention-empty">
                  没有匹配的技能、命令或工具
                </div>
              ) : (
                <div className="composer-mention-list">
                  {filteredSlashOptions.map((opt, idx) => {
                    const isActive = idx === clampedSlashIdx;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        role="option"
                        aria-selected={isActive}
                        className={`composer-mention-item${isActive ? ' is-active' : ''}`}
                        onMouseEnter={() => setPopoverActiveIdx(idx)}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          handleSelectSlashOption(opt);
                        }}
                      >
                        <span
                          className="composer-mention-icon"
                          aria-hidden="true"
                        >
                          {opt.skill ? (
                            <Sparkles size={13} strokeWidth={1.75} />
                          ) : opt.isBuiltin ? (
                            <ShieldCheck size={13} strokeWidth={1.75} />
                          ) : (
                            <Wrench size={13} strokeWidth={1.75} />
                          )}
                        </span>
                        <span className="composer-mention-body">
                          <span className="composer-slash-title-row">
                            <span className="composer-slash-cmd">
                              {opt.display}
                            </span>
                            <span
                              className={`composer-slash-badge is-${opt.riskLevel}`}
                            >
                              {opt.badge}
                            </span>
                          </span>
                          <span className="composer-mention-excerpt">
                            {opt.description}
                          </span>
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          ) : null}

          {skillPickerOpen ? (
            <div
              className="composer-mention-popover"
              role="listbox"
              aria-label="选择当前空间技能"
            >
              <div className="composer-mention-header">
                <span>当前空间技能 (SKILL.md)</span>
                <button
                  type="button"
                  className="composer-reply-close"
                  aria-label="关闭技能选择器"
                  onClick={closePopover}
                >
                  <X size={12} strokeWidth={1.75} />
                </button>
              </div>
              {spaceSkills.length === 0 ? (
                <div className="composer-mention-empty">
                  当前空间暂无已启用的技能，可前往「扩展中心 → 空间技能」创建
                </div>
              ) : (
                <div className="composer-mention-list">
                  {spaceSkills.map((skill, idx) => {
                    const isActive = idx === clampedSkillIdx;
                    return (
                      <button
                        key={skill.id}
                        type="button"
                        role="option"
                        aria-selected={isActive}
                        className={`composer-mention-item${isActive ? ' is-active' : ''}`}
                        onMouseEnter={() => setPopoverActiveIdx(idx)}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          handleSelectSkill(skill, draft.trim() === '/');
                        }}
                      >
                        <span
                          className="composer-mention-icon"
                          aria-hidden="true"
                        >
                          <Sparkles size={13} strokeWidth={1.75} />
                        </span>
                        <span className="composer-mention-body">
                          <span className="composer-slash-title-row">
                            <span className="composer-slash-cmd">
                              /{skill.slug}
                            </span>
                            <span className="composer-slash-badge is-read_only">
                              {skill.name}
                            </span>
                          </span>
                          {skill.description ? (
                            <span className="composer-mention-excerpt">
                              {skill.description}
                            </span>
                          ) : null}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          ) : null}

          {mentionOpen ? (
            <div
              className="composer-mention-popover"
              role="listbox"
              aria-label="选择要引用的知识库文档"
            >
              <div className="composer-mention-header">
                <span>引用当前空间知识库文档</span>
                <button
                  type="button"
                  className="composer-reply-close"
                  aria-label="关闭文档选择器"
                  onClick={closePopover}
                >
                  <X size={12} strokeWidth={1.75} />
                </button>
              </div>
              {filteredMentionDocs.length === 0 ? (
                <div className="composer-mention-empty">
                  {spaceDocs.length === 0
                    ? '当前空间暂无可引用的知识库文档'
                    : '没有匹配的知识库文档'}
                </div>
              ) : (
                <div className="composer-mention-list">
                  {filteredMentionDocs.slice(0, 8).map((doc, idx) => {
                    const isActive = idx === clampedMentionIdx;
                    return (
                      <button
                        key={doc.id}
                        type="button"
                        role="option"
                        aria-selected={isActive}
                        className={`composer-mention-item${isActive ? ' is-active' : ''}`}
                        onMouseEnter={() => setPopoverActiveIdx(idx)}
                        onMouseDown={(e) => {
                          e.preventDefault();
                          handleSelectMentionDoc(doc);
                        }}
                      >
                        <span
                          className="composer-mention-icon"
                          aria-hidden="true"
                        >
                          {doc.kind === 'markdown' ? (
                            <FileText size={13} strokeWidth={1.75} />
                          ) : (
                            <File size={13} strokeWidth={1.75} />
                          )}
                        </span>
                        <span className="composer-mention-body">
                          <span className="composer-mention-title">
                            {doc.title}
                          </span>
                          {doc.excerpt ? (
                            <span className="composer-mention-excerpt">
                              {doc.excerpt}
                            </span>
                          ) : null}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          ) : null}

          {streamError ? (
            <div className="composer-error-bar" role="alert">
              <ShieldAlert size={13} strokeWidth={1.75} />
              <span>{streamError}</span>
              <button
                type="button"
                className="composer-reply-close"
                onClick={clearStreamError}
                aria-label="关闭错误提示"
              >
                <X size={12} strokeWidth={1.75} />
              </button>
            </div>
          ) : null}

          {replyTo ? (
            <div className="composer-reply-preview">
              <span className="composer-reply-text">
                引用 {replyTo.author}：{replyTo.excerpt}
              </span>
              <button
                type="button"
                className="composer-reply-close"
                onClick={() => setReplyTo(null)}
                aria-label="取消引用"
              >
                <X size={13} strokeWidth={1.75} />
              </button>
            </div>
          ) : null}

          {activeSkill || citedDocs.length > 0 ? (
            <div
              className="composer-citation-chips"
              aria-label="已附加技能与引用文档"
            >
              {activeSkill ? (
                <span className="composer-skill-chip">
                  <Sparkles size={11} strokeWidth={1.75} aria-hidden="true" />
                  <span className="composer-skill-chip-slug">
                    /{activeSkill.slug}
                  </span>
                  <span className="composer-citation-chip-title">
                    {activeSkill.name}
                  </span>
                  <button
                    type="button"
                    className="composer-citation-chip-remove"
                    aria-label={`移除技能 /${activeSkill.slug}`}
                    onClick={() => setActiveSkill(null)}
                  >
                    <X size={11} strokeWidth={2} />
                  </button>
                </span>
              ) : null}
              {citedDocs.map((doc) => (
                <span key={doc.id} className="composer-citation-chip">
                  <span className="composer-citation-at" aria-hidden="true">
                    @
                  </span>
                  <span className="composer-citation-chip-title">
                    {doc.title}
                  </span>
                  <button
                    type="button"
                    className="composer-citation-chip-remove"
                    aria-label={`移除引用 ${doc.title}`}
                    onClick={() => removeCitedDoc(doc.id)}
                  >
                    <X size={11} strokeWidth={2} />
                  </button>
                </span>
              ))}
            </div>
          ) : null}

          <textarea
            ref={textareaRef}
            className="composer-textarea"
            rows={1}
            value={draft}
            placeholder="输入消息，输入 / 调用工具或审批，@ 引用知识库文档，Enter 发送…"
            onChange={handleComposerChange}
            onCompositionStart={handleComposerCompositionStart}
            onCompositionEnd={handleComposerCompositionEnd}
            onKeyDown={handleComposerKeyDown}
          />

          <div className="composer-toolbar">
            <div className="composer-toolbar-left">
              <button
                type="button"
                className={`composer-attach-btn${slashOpen ? ' is-active' : ''}`}
                aria-label="调用工具或命令"
                aria-expanded={slashOpen}
                title="斜杠命令与 Agent 工具 (/)"
                onClick={toggleSlashPopover}
              >
                <Terminal size={14} strokeWidth={1.75} />
              </button>

              <button
                type="button"
                className={`composer-attach-btn${skillPickerOpen || activeSkill ? ' is-active' : ''}`}
                aria-label="选用空间技能"
                aria-expanded={skillPickerOpen}
                title="选用空间技能 (/)"
                onClick={toggleSkillPicker}
              >
                <Sparkles size={14} strokeWidth={1.75} />
              </button>

              <button
                type="button"
                className={`composer-attach-btn${mentionOpen ? ' is-active' : ''}`}
                aria-label="引用知识库文档"
                aria-expanded={mentionOpen}
                title="引用知识库文档 (@)"
                onClick={toggleMentionPicker}
              >
                <AtSign size={14} strokeWidth={1.75} />
              </button>

              {modelOptions.length > 0 ? (
                <select
                  className="composer-model-select"
                  aria-label="选择模型"
                  value={currentModelSelectValue}
                  onChange={(e) => handleModelSelectChange(e.target.value)}
                >
                  <option value="">默认模型</option>
                  {modelOptions.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              ) : (
                <span className="composer-model-pill">
                  {conversation.model_override || '默认模型'}
                </span>
              )}
              <span className="composer-hint">
                Enter 发送 · Shift+Enter 换行
              </span>
            </div>

            <div className="composer-toolbar-right">
              {isStreaming ? (
                <button
                  type="button"
                  className="composer-stop-btn"
                  onClick={() => void handleStopStream()}
                >
                  <Square size={11} strokeWidth={2.2} />
                  <span>停止</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="composer-send-btn"
                  disabled={draft.trim().length === 0}
                  onClick={() => void handleSend()}
                >
                  <span>发送</span>
                  <ArrowUp size={13} strokeWidth={2} />
                </button>
              )}
            </div>
          </div>
        </div>
      </div>

      {previewCitation ? (
        <SourcePreviewSheet
          open={Boolean(previewCitation)}
          onOpenChange={(open) => {
            if (!open) setPreviewCitation(null);
          }}
          spaceId={previewCitation.space_id}
          sourceUri={`fdb://${previewCitation.space_id}/kb/doc/${previewCitation.document_id}`}
          title={previewCitation.title}
          fallbackContent={previewCitation.excerpt}
          highlightExcerpt={previewCitation.excerpt}
          onOpenSource={
            onOpenDocument
              ? () => {
                  const docId = previewCitation.document_id;
                  setPreviewCitation(null);
                  onOpenDocument(docId);
                }
              : undefined
          }
        />
      ) : null}
    </div>
  );
}

export type ChatCanvasProps = LiveChatCanvasProps;

export function ChatCanvas(props: ChatCanvasProps) {
  return <LiveChatCanvas {...props} />;
}

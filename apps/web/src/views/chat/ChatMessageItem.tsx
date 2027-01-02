import { memo, useCallback, useRef, useState, type KeyboardEvent } from 'react';
import { Check, CornerUpLeft, FileText, MessageSquareQuote, MessagesSquare, Pencil, RotateCcw, Undo2, X } from 'lucide-react';
import { createImeCompositionGuard } from '../../lib/ime';
import type {
  ApprovalId, ApprovalSummary, ConversationSummary, DocumentCitation, DocumentId, MessageId, MessageView,
} from '../../api/types';
import {
  MemoryBookkeepingSlot,
  MemoryCitationsSlot,
  MemoryMessageSaveSlot,
} from '../../components/chat/MemoryChatSlotBridge';
import { partitionToolSteps } from '../../components/chat/memoryInlineHelpers';
import { CommAvatar, CommChannelGlyph } from '../../shell/CommAvatar';
import {
  extractCitations,
  extractPersistedThinking,
  extractPersistedToolSteps,
  type LiveToolTraceStep,
  type MessageThinkingState,
  type QuoteTarget,
} from '../../hooks/useChatCanvas';
import type {
  DeclarativeCardAction,
  DeclarativeCardSpec,
} from '../../plugins/types';
import type { NavSection } from '../../shell/NavRail';
import { InlineApprovalCard } from './InlineApprovalCard';
import { MarkdownText } from './MarkdownText';
import type { ToolTraceStep } from './ThinkingRow';
import { TurnProcessSection } from './ToolGroupBlock';
import {
  formatMessageTime,
  formatTimeDivider,
  type SplitPaneArtifact,
} from './types';

export interface ChatMessageItemProps {
  readonly message: MessageView;
  readonly conversation: ConversationSummary;
  readonly showTimeDivider: boolean;
  readonly quotedMsg?: MessageView;
  readonly linkedApproval?: ApprovalSummary;
  readonly liveToolSteps?: readonly LiveToolTraceStep[];
  readonly liveThinking?: MessageThinkingState;
  readonly decidingId: ApprovalId | null;
  readonly decideError: string | null;
  readonly isAnyStreaming: boolean;
  readonly canRegenerate: boolean;
  readonly onQuote: (target: QuoteTarget) => void;
  readonly onOpenThread?: (message: MessageView) => void;
  readonly onEditAndResend: (messageId: MessageId, nextContent: string) => void;
  readonly onRewind?: (messageId: MessageId) => void;
  readonly onRegenerate: (assistantMessageId: MessageId) => void;
  readonly onDecideApproval: (id: ApprovalId, decision: 'approve' | 'reject') => void;
  readonly onJumpToApprovals?: (approvalId?: ApprovalId) => void;
  readonly onArtifactAction: (action: DeclarativeCardAction, spec: DeclarativeCardSpec) => void;
  readonly onOpenFdbUri: (uri: string, label?: string) => void;
  readonly onOpenCitation: (citation: DocumentCitation) => void;
  readonly onOpenSplitPane: (artifact: SplitPaneArtifact) => void;
  readonly onNavigateFdbUri?: (sourceUri: string) => void;
  readonly onOpenDocument?: (documentId: DocumentId) => void;
  readonly onNavigateSection?: (section: NavSection) => void;
}

export const ChatMessageItem = memo(function ChatMessageItem({
  message: msg, conversation, showTimeDivider, quotedMsg, linkedApproval,
  liveToolSteps, liveThinking, decidingId, decideError, isAnyStreaming,
  canRegenerate, onQuote, onOpenThread, onEditAndResend, onRewind, onRegenerate, onDecideApproval,
  onJumpToApprovals, onArtifactAction, onOpenFdbUri, onOpenCitation, onOpenSplitPane,
  onNavigateFdbUri, onOpenDocument, onNavigateSection,
}: ChatMessageItemProps) {
  const [editDraft, setEditDraft] = useState<string | null>(null);
  const editImeGuardRef = useRef(createImeCompositionGuard());

  const isUser = msg.role === 'user';
  const isInternalOnly = msg.visibility === 'internal_only';
  const msgCitations = extractCitations(msg.metadata_json);
  const persistedSteps = extractPersistedToolSteps(msg.metadata_json);
  const persistedThinking = extractPersistedThinking(msg.metadata_json);
  const thinkingContent = liveThinking?.content || persistedThinking?.content || '';
  const thinkingIsStreaming = Boolean(liveThinking?.isStreaming);
  const thinkingElapsedMs = liveThinking?.elapsedMs ?? persistedThinking?.elapsedMs;

  const msgToolSteps: ToolTraceStep[] =
    persistedSteps.length > 0
      ? persistedSteps.map((step, idx) => ({
          ...step,
          id: step.id ?? `${msg.id}-tool-${idx}`,
          arguments:
            step.arguments !== undefined
              ? step.arguments
              : liveToolSteps?.[idx]?.arguments,
          duration_ms:
            step.duration_ms !== undefined
              ? step.duration_ms
              : liveToolSteps?.[idx]?.duration_ms,
        }))
      : [...(liveToolSteps ?? [])];
  const { visibleSteps, bookkeepingSteps } = partitionToolSteps(msgToolSteps);

  const senderName =
    msg.author_name || (isUser ? '我' : conversation.agent_name || '助手');

  const commitEdit = () => {
    if (editDraft === null) return;
    const trimmed = editDraft.trim();
    if (!trimmed) return;
    setEditDraft(null);
    onEditAndResend(msg.id, trimmed);
  };

  const handlePreviewDiff = useCallback(
    (payload: { path: string; diff: string; language?: string }) => {
      onOpenSplitPane({
        kind: 'diff',
        id: `${msg.id}-${payload.path}`,
        path: payload.path,
        diff: payload.diff,
        language: payload.language,
      });
    },
    [msg.id, onOpenSplitPane],
  );

  const handleEditKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (editImeGuardRef.current.shouldBlockKeyEvent(e)) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      setEditDraft(null);
      return;
    }
    if (e.key === 'Enter' && !e.altKey && (e.metaKey || e.ctrlKey || !e.shiftKey)) {
      e.preventDefault();
      commitEdit();
    }
  };

  const handleQuoteSelf = () =>
    onQuote({ messageId: msg.id, author: senderName, excerpt: msg.content.replace(/\s+/g, ' ').slice(0, 90) });
  const threadBtn = onOpenThread ? (
    <button type="button" className="chat-quote-btn" data-open-thread-btn={msg.id} aria-label="展开子话题讨论" onClick={() => onOpenThread(msg)}>
      <MessagesSquare size={12} strokeWidth={1.75} /><span>讨论</span>
    </button>
  ) : null;

  return (
    <div className="chat-turn-group" data-history-row="">
      {showTimeDivider ? (
        <div className="chat-time-divider tabular-nums">
          {formatTimeDivider(msg.created_at)}
        </div>
      ) : null}

      <article className={`chat-row ${isUser ? 'is-user' : 'is-agent'}`}>
        {isUser ? (
          <div className="chat-meta is-user-meta">
            {msg.content.trim().length > 0 && editDraft === null ? (
              <>
                <button
                  type="button"
                  className="chat-quote-btn"
                  disabled={isAnyStreaming}
                  onClick={() => setEditDraft(msg.content)}
                >
                  <Pencil size={11} strokeWidth={1.75} />
                  <span>编辑并重发</span>
                </button>
                {onRewind ? (
                  <button
                    type="button"
                    className="chat-quote-btn"
                    disabled={isAnyStreaming}
                    onClick={() => onRewind(msg.id)}
                    data-rewind-btn={msg.id}
                  >
                    <Undo2 size={11} strokeWidth={1.75} />
                    <span>回滚到此</span>
                  </button>
                ) : null}
                <button type="button" className="chat-quote-btn" onClick={handleQuoteSelf}>
                  <CornerUpLeft size={12} strokeWidth={1.75} /><span>引用</span>
                </button>
                {threadBtn}
              </>
            ) : null}
            <MemoryMessageSaveSlot spaceId={conversation.space_id} conversationId={conversation.id} messageId={msg.id} content={msg.content} />
            <span className="chat-meta-time tabular-nums">{formatMessageTime(msg.created_at)}</span>
            <CommChannelGlyph protocol={msg.protocol} adapterId={msg.adapter_id} />
          </div>
        ) : (
          <div className="chat-meta is-agent-meta">
            <CommAvatar kind="agent" seed={senderName || conversation.id} label={senderName} size="sm" thinking={msg.status === 'streaming'} />
            <span className="chat-meta-author">{senderName}</span>
            <span className="chat-meta-time tabular-nums">{formatMessageTime(msg.created_at)}</span>
            <CommChannelGlyph protocol={msg.protocol} adapterId={msg.adapter_id} />
            {msg.status === 'cancelled' ? <span className="chat-meta-tag">已停止</span> : null}
            {msg.status === 'failed' ? <span className="chat-meta-tag is-failed">失败</span> : null}
            {msg.content.trim().length > 0 ? (
              <>
                <button type="button" className="chat-quote-btn" onClick={handleQuoteSelf}>
                  <CornerUpLeft size={12} strokeWidth={1.75} /><span>引用</span>
                </button>
                {threadBtn}
              </>
            ) : null}
            {canRegenerate && msg.status !== 'streaming' ? (
              <button
                type="button"
                className="chat-quote-btn"
                disabled={isAnyStreaming}
                onClick={() => onRegenerate(msg.id)}
              >
                <RotateCcw size={11} strokeWidth={1.75} />
                <span>重新生成</span>
              </button>
            ) : null}
            <MemoryMessageSaveSlot
              spaceId={conversation.space_id}
              conversationId={conversation.id}
              messageId={msg.id}
              content={msg.content}
            />
            <MemoryCitationsSlot
              metadata={msg.metadata_json}
              onNavigateFdbUri={onNavigateFdbUri}
              onOpenDocument={onOpenDocument}
              onNavigateSection={onNavigateSection}
            />
          </div>
        )}

        <div
          className={`chat-bubble ${isUser ? 'is-user' : 'is-agent'}${isInternalOnly ? ' is-internal-only' : ''}`}
          data-message-visibility={msg.visibility ?? 'public'}
        >
          {quotedMsg ? (
            <div className="chat-quote-block">
              <MessageSquareQuote
                size={12}
                strokeWidth={1.75}
                className="chat-quote-icon"
                aria-hidden="true"
              />
              <span className="chat-quote-excerpt truncate">
                “{quotedMsg.content.replace(/\s+/g, ' ').slice(0, 100)}”
              </span>
            </div>
          ) : msg.reply_to_id ? (
            <div className="chat-quote-block">
              <MessageSquareQuote
                size={12}
                strokeWidth={1.75}
                className="chat-quote-icon"
                aria-hidden="true"
              />
              <span className="chat-quote-excerpt truncate">引用消息</span>
            </div>
          ) : null}

          {!isUser ? (
            <TurnProcessSection
              turnKey={msg.id}
              conversationId={conversation.id}
              isStreaming={msg.status === 'streaming'}
              thinkingContent={thinkingContent}
              thinkingIsStreaming={thinkingIsStreaming}
              thinkingElapsedMs={thinkingElapsedMs}
              steps={visibleSteps}
              onPreviewDiff={handlePreviewDiff}
            />
          ) : null}
          {!isUser ? <MemoryBookkeepingSlot steps={bookkeepingSteps} /> : null}

          {isUser && editDraft !== null ? (
            <div className="chat-edit-box">
              <textarea
                className="chat-edit-textarea"
                rows={3}
                value={editDraft}
                aria-label="编辑消息并重发"
                onChange={(e) => setEditDraft(e.target.value)}
                onCompositionStart={() => editImeGuardRef.current.onCompositionStart()}
                onCompositionEnd={() => editImeGuardRef.current.onCompositionEnd()}
                onKeyDown={handleEditKeyDown}
                autoFocus
              />
              <div className="chat-edit-actions">
                <button
                  type="button"
                  className="chat-approval-btn-reject"
                  onClick={() => setEditDraft(null)}
                >
                  <X size={12} strokeWidth={1.75} />
                  <span>取消</span>
                </button>
                <button
                  type="button"
                  className="chat-approval-btn-approve"
                  disabled={!editDraft.trim()}
                  onClick={commitEdit}
                >
                  <Check size={12} strokeWidth={2} />
                  <span>保存并重发</span>
                </button>
              </div>
            </div>
          ) : msg.content ? (
            isUser ? (
              /```/.test(msg.content) ? (
                <MarkdownText content={msg.content} allowArtifacts={false} />
              ) : (
                <p className="chat-text">{msg.content}</p>
              )
            ) : (
              <MarkdownText
                content={msg.content}
                isStreaming={msg.status === 'streaming'}
                onArtifactAction={onArtifactAction}
                onOpenFdbUri={onOpenFdbUri}
                onPreviewDiff={handlePreviewDiff}
              />
            )
          ) : msg.status === 'streaming' &&
            visibleSteps.length === 0 &&
            !thinkingContent &&
            !thinkingIsStreaming ? (
            <span className="chat-streaming-indicator" aria-label="正在生成">
              <span className="chat-streaming-dot" />
              <span className="chat-streaming-dot" />
              <span className="chat-streaming-dot" />
            </span>
          ) : null}

          {linkedApproval ? (
            <InlineApprovalCard
              approval={linkedApproval}
              busy={decidingId === linkedApproval.id}
              error={decideError}
              onDecide={onDecideApproval}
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
                onClick={() => onOpenCitation(citation)}
              >
                <FileText size={11} strokeWidth={1.75} aria-hidden="true" />
                <span>{citation.title}</span>
              </button>
            ))}
          </div>
        ) : null}
      </article>
    </div>
  );
});

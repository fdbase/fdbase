import { Fragment, type RefObject } from 'react';
import { ArrowDown, RefreshCw } from 'lucide-react';
import type {
  ApprovalId,
  ApprovalSummary,
  ConversationSummary,
  DocumentCitation,
  DocumentId,
  MessageId,
  MessageView,
} from '../../api/types';
import { MemoryDreamStreamSlot } from '../../components/chat/MemoryChatSlotBridge';
import type {
  LiveToolTraceStep,
  MessageThinkingState,
  QuoteTarget,
} from '../../hooks/useChatCanvas';
import type {
  DeclarativeCardAction,
  DeclarativeCardSpec,
} from '../../plugins/types';
import type { NavSection } from '../../shell/NavRail';
import type { LocalRunPermissionItem, LocalRunTurn } from '../chat-local-harness';
import { formatApprovalCopy } from './approvalCopy';
import { ChatCompactionDivider } from './ChatCompactionDivider';
import { ChatThreadWelcome } from './ChatEmptyState';
import { ChatMessageItem } from './ChatMessageItem';
import { buildMergedChatTimeline } from './chatSessionHelpers';
import { InlineApprovalCard } from './InlineApprovalCard';
import { LocalRunTurnView } from './LocalRunTurnView';
import { SelectionQuoteToolbar, type SelectionQuotePayload } from './SelectionQuoteToolbar';
import {
  extractCompactionFromMetadata,
  formatTimeDivider,
  shouldShowTimeDivider,
  type CompactionDividerEntry,
  type DiffDecisionStatus,
  type SplitPaneArtifact,
} from './types';

export interface ChatMessageListProps {
  readonly streamContainerRef: RefObject<HTMLDivElement | null>;
  readonly conversation: ConversationSummary;
  readonly messages: readonly MessageView[];
  readonly loadingMessages: boolean;
  readonly loadError: string | null;
  readonly hasMoreHistory?: boolean;
  readonly loadingOlderHistory?: boolean;
  readonly olderHistoryError?: string | null;
  readonly compactionDividers: readonly CompactionDividerEntry[];
  readonly localTurns: readonly LocalRunTurn[];
  readonly unattachedApprovals: readonly ApprovalSummary[];
  readonly messageById: ReadonlyMap<MessageId, MessageView>;
  readonly approvalById: ReadonlyMap<ApprovalId, ApprovalSummary>;
  readonly streamedToolTraces: Readonly<Record<MessageId, LiveToolTraceStep[]>>;
  readonly streamedThinking: Readonly<Record<MessageId, MessageThinkingState>>;
  readonly decidingId: ApprovalId | null;
  readonly decideErrors: Readonly<Record<ApprovalId, string>>;
  readonly diffDecisions: Readonly<Record<string, DiffDecisionStatus>>;
  readonly isAnyStreaming: boolean;
  readonly showScrollBottom: boolean;
  readonly onStreamScroll: () => void;
  readonly onScrollToBottom: () => void;
  readonly onRetryLoad: () => void;
  readonly onLoadOlderHistory?: () => void;
  readonly onPickStarter: (prompt: string) => void;
  readonly onQuote: (target: QuoteTarget) => void;
  readonly onOpenThread?: (message: MessageView) => void;
  readonly onQuoteSelection?: (payload: SelectionQuotePayload) => void;
  readonly onEditAndResend: (messageId: MessageId, nextContent: string) => void;
  readonly onRewind?: (messageId: MessageId) => void;
  readonly onRegenerate: (assistantMessageId: MessageId) => void;
  readonly onDecideApproval: (id: ApprovalId, decision: 'approve' | 'reject') => void;
  readonly onRespondLocalPermission: (
    runId: string,
    permission: LocalRunPermissionItem,
    decision: 'allow_once' | 'deny',
  ) => void;
  readonly onJumpToApprovals?: (approvalId?: ApprovalId) => void;
  readonly onArtifactAction: (
    action: DeclarativeCardAction,
    spec: DeclarativeCardSpec,
  ) => void;
  readonly onOpenFdbUri: (uri: string, label?: string) => void;
  readonly onOpenCitation: (citation: DocumentCitation) => void;
  readonly onOpenSplitPane: (artifact: SplitPaneArtifact) => void;
  readonly onNavigateFdbUri?: (sourceUri: string) => void;
  readonly onOpenDocument?: (documentId: DocumentId) => void;
  readonly onNavigateSection?: (section: NavSection) => void;
}

export function ChatMessageList({
  streamContainerRef, conversation, messages, loadingMessages, loadError,
  hasMoreHistory = false, loadingOlderHistory = false, olderHistoryError = null,
  compactionDividers, localTurns, unattachedApprovals, messageById, approvalById,
  streamedToolTraces, streamedThinking, decidingId, decideErrors, diffDecisions,
  isAnyStreaming, showScrollBottom, onStreamScroll, onScrollToBottom, onRetryLoad,
  onLoadOlderHistory, onPickStarter, onQuote, onOpenThread, onQuoteSelection, onEditAndResend,
  onRewind, onRegenerate, onDecideApproval, onRespondLocalPermission, onJumpToApprovals,
  onArtifactAction, onOpenFdbUri, onOpenCitation, onOpenSplitPane, onNavigateFdbUri,
  onOpenDocument, onNavigateSection,
}: ChatMessageListProps) {
  const bannerCopy =
    conversation.pending_approval_count > 0 && conversation.pending_approval_title
      ? formatApprovalCopy({ title: conversation.pending_approval_title })
      : null;

  const messageIdSet = new Set(messages.map((m) => m.id));
  const serverCompactionsByMsgId = new Map<MessageId, CompactionDividerEntry>();
  const renderedServerSummaries = new Set<string>();
  for (const msg of messages) {
    const serverCompaction = extractCompactionFromMetadata(
      msg.metadata_json,
      msg.id,
      msg.created_at,
    );
    if (serverCompaction) {
      serverCompactionsByMsgId.set(msg.id, serverCompaction);
      renderedServerSummaries.add(serverCompaction.summary.trim());
    }
  }
  for (const entry of compactionDividers) {
    if (entry.source === 'server' && entry.afterMessageId && messageIdSet.has(entry.afterMessageId)) {
      renderedServerSummaries.add(entry.summary.trim());
    }
  }
  const seenTrailingServerKeys = new Set<string>();
  const trailingDividers = compactionDividers.filter((entry) => {
    if (entry.afterMessageId && messageIdSet.has(entry.afterMessageId)) {
      return false;
    }
    if (entry.source === 'server') {
      if (!entry.afterMessageId && renderedServerSummaries.has(entry.summary.trim())) {
        return false;
      }
      const dedupKey = entry.afterMessageId
        ? `anchor:${entry.afterMessageId}`
        : `summary:${entry.createdAt}:${entry.summary.trim()}`;
      if (seenTrailingServerKeys.has(dedupKey)) return false;
      seenTrailingServerKeys.add(dedupKey);
    }
    return true;
  });

  const timeline = buildMergedChatTimeline(messages, localTurns);
  let seenPrecedingUser = false;

  return (
    <div className="chat-stream-stage">
      <div
        ref={streamContainerRef}
        className="chat-stream"
        onScroll={onStreamScroll}
      >
        <div className="chat-stream-inner">
          {(hasMoreHistory || loadingOlderHistory) && onLoadOlderHistory ? (
            <div className="chat-load-older-wrap">
              <button
                type="button"
                className="chat-load-older-btn"
                disabled={loadingOlderHistory}
                onClick={onLoadOlderHistory}
              >
                {loadingOlderHistory ? '正在加载更早消息…' : '加载更早消息'}
              </button>
              {olderHistoryError ? (
                <span className="chat-inline-error" role="alert">
                  {olderHistoryError}
                </span>
              ) : null}
            </div>
          ) : null}
          {conversation.pending_approval_count > 0 ? (
            <div className="chat-approval-banner" role="status">
              <span className="chat-approval-banner-left">
                <span className="chat-approval-dot" aria-hidden="true" />
                <span className="truncate">
                  待审批：
                  {bannerCopy
                    ? bannerCopy.title
                    : `${conversation.pending_approval_count} 项操作等待确认`}
                </span>
                {bannerCopy?.toolName ? (
                  <code className="chat-approval-tool-code">
                    {bannerCopy.toolName}
                  </code>
                ) : null}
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

          {loadingMessages && messages.length === 0 && localTurns.length === 0 ? (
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
                onClick={onRetryLoad}
              >
                <RefreshCw size={12} strokeWidth={1.75} />
                <span>重试</span>
              </button>
            </div>
          ) : null}

          {!loadingMessages &&
          !loadError &&
          messages.length === 0 &&
          localTurns.length === 0 ? (
            <ChatThreadWelcome
              conversation={conversation}
              onPickStarter={onPickStarter}
            />
          ) : null}

          {timeline.map((entry, index) => {
            const prevCreatedAt = index > 0 ? timeline[index - 1]?.createdAt : undefined;
            const showDivider = shouldShowTimeDivider(prevCreatedAt, entry.createdAt);

            if (entry.kind === 'local_turn') {
              const turn = entry.turn;
              return (
                <Fragment key={turn.runId}>
                  {showDivider ? (
                    <div className="chat-time-divider tabular-nums">
                      {formatTimeDivider(turn.createdAt)}
                    </div>
                  ) : null}
                  <LocalRunTurnView
                    turn={turn}
                    diffDecisions={diffDecisions}
                    onRespondPermission={onRespondLocalPermission}
                    onArtifactAction={onArtifactAction}
                    onOpenFdbUri={onOpenFdbUri}
                    onOpenSplitPane={onOpenSplitPane}
                  />
                </Fragment>
              );
            }

            const msg = entry.message;
            const serverCompaction = serverCompactionsByMsgId.get(msg.id) ?? null;
            const serverDividerFromList = serverCompaction
              ? null
              : (compactionDividers.find(
                  (div) =>
                    div.source === 'server' && div.afterMessageId === msg.id,
                ) ?? null);
            const dividerAbove = serverCompaction ?? serverDividerFromList;
            const localDividersBelow = compactionDividers.filter(
              (div) =>
                div.source === 'local' && div.afterMessageId === msg.id,
            );
            const hasPrecedingUser = seenPrecedingUser;
            if (msg.role === 'user' && msg.content.trim().length > 0) {
              seenPrecedingUser = true;
            }
            const isLegacySystemCompactionOnly =
              msg.role === 'system' &&
              msg.content.trim().length === 0 &&
              Boolean(serverCompaction);

            return (
              <Fragment key={msg.id}>
                {dividerAbove ? (
                  <ChatCompactionDivider entry={dividerAbove} />
                ) : null}
                {!isLegacySystemCompactionOnly ? (() => {
                  const itemNode = (
                    <ChatMessageItem
                      message={msg}
                      conversation={conversation}
                      showTimeDivider={showDivider}
                      quotedMsg={msg.reply_to_id ? messageById.get(msg.reply_to_id) : undefined}
                      linkedApproval={msg.approval_id ? approvalById.get(msg.approval_id) : undefined}
                      liveToolSteps={streamedToolTraces[msg.id]}
                      liveThinking={streamedThinking[msg.id]}
                      decidingId={decidingId}
                      decideError={msg.approval_id ? (decideErrors[msg.approval_id] ?? null) : null}
                      isAnyStreaming={isAnyStreaming}
                      canRegenerate={msg.role === 'assistant' && hasPrecedingUser}
                      onQuote={onQuote}
                      onOpenThread={onOpenThread}
                      onEditAndResend={onEditAndResend}
                      onRewind={onRewind}
                      onRegenerate={onRegenerate}
                      onDecideApproval={onDecideApproval}
                      onJumpToApprovals={onJumpToApprovals}
                      onArtifactAction={onArtifactAction}
                      onOpenFdbUri={onOpenFdbUri}
                      onOpenCitation={onOpenCitation}
                      onOpenSplitPane={onOpenSplitPane}
                      onNavigateFdbUri={onNavigateFdbUri}
                      onOpenDocument={onOpenDocument}
                      onNavigateSection={onNavigateSection}
                    />
                  );
                  return msg.role === 'assistant' ? (
                    <div className="chat-msg-assistant" data-message-id={msg.id}>
                      {itemNode}
                    </div>
                  ) : itemNode;
                })() : null}
                {localDividersBelow.map((div) => (
                  <ChatCompactionDivider key={div.id} entry={div} />
                ))}
              </Fragment>
            );
          })}

          {trailingDividers.map((div) => (
            <ChatCompactionDivider key={div.id} entry={div} />
          ))}

          {unattachedApprovals.map((item) => (
            <div key={item.id} className="chat-unattached-approval">
              <InlineApprovalCard
                approval={item}
                busy={decidingId === item.id}
                error={decideErrors[item.id] ?? null}
                onDecide={onDecideApproval}
                onJumpToApprovals={onJumpToApprovals}
              />
            </div>
          ))}
          <MemoryDreamStreamSlot spaceId={conversation.space_id} />
        </div>
      </div>

      {onQuoteSelection ? (
        <SelectionQuoteToolbar
          containerRef={streamContainerRef}
          onQuoteSelection={onQuoteSelection}
        />
      ) : null}

      {showScrollBottom ? (
        <div className="chat-scroll-bottom-wrap">
          <button
            type="button"
            className="chat-scroll-bottom-btn"
            onClick={onScrollToBottom}
          >
            <ArrowDown size={13} strokeWidth={2} />
            <span>回到底部</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}

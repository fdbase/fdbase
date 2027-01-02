import { useCallback, useEffect, useRef, useState, type ChangeEvent, type KeyboardEvent } from 'react';
import { humanizeApiError } from '../api/client';
import type {
  ApprovalId, ConversationId, ConversationSummary, DocumentId, MessageId, MessageView, TableId,
} from '../api/types';
import type { QueuedComposerMessage } from '../hooks/streamCoalescer';
import { useChatCanvas } from '../hooks/useChatCanvas';
import type { NavSection } from '../shell/NavRail';
import { CommParticipantsDialog } from '../shell/CommParticipantsDialog';
import { buildSidePaneDescriptorForArtifact, useSidePaneOptional } from '../shell/sidepane';
import { useAppConversations, useAppWorkspace } from '../state/app-store';
import { ChatArtifactSplitPane } from './chat/ChatArtifactSplitPane';
import { ChatComposerPanel } from './chat/ChatComposerPanel';
import { ChatEmptyState } from './chat/ChatEmptyState';
import { ChatHeader } from './chat/ChatHeader';
import { ChatMessageList } from './chat/ChatMessageList';
import { ChatSessionSidebar } from './chat/ChatSessionSidebar';
import { ChatThreadDrawer } from './chat/ChatThreadDrawer';
import { sharedComposerHistoryStore } from './chat/composerHistoryStore';
import { ChatDropzoneOverlay } from './chat/SelectionReferenceChip';
import type { LocalRunPermissionItem } from './chat-local-harness';
import type { SplitPaneArtifact } from './chat/types';
import { useChatAttachments } from './chat/useChatAttachments';
import { useChatSessionController } from './chat/useChatSessionController';
import { useExecutorHotSwitch } from './chat/useExecutorHotSwitch';
import {
  buildLocalContextAttachment, combineComposerContextBlocks, formatClipboardChipsContext,
  formatSelectionQuotesPrefix, useComposerExtrasState, type ComposerSyntheticChangeEvent,
} from './chat/zcodeComposerHelpers';
import './chat-canvas.css';
import './chat/chat-p02.css';
import './chat/chat-composer-zcode.css';

export interface LiveChatCanvasProps {
  conversation: ConversationSummary | null;
  onCreateConversation?: () => void;
  onSelectConversation?: (id: ConversationId) => void;
  onJumpToApprovals?: (approvalId?: ApprovalId) => void;
  onOpenDocument?: (documentId: DocumentId) => void;
  onOpenTable?: (tableId: TableId) => void;
  onNavigateSection?: (section: NavSection) => void;
  onNavigateFdbUri?: (sourceUri: string) => void;
}

export function LiveChatCanvas({
  conversation, onCreateConversation, onSelectConversation, onJumpToApprovals,
  onOpenDocument, onOpenTable, onNavigateSection, onNavigateFdbUri,
}: LiveChatCanvasProps) {
  const { activeSpaceId, spaces } = useAppWorkspace();
  const { conversations } = useAppConversations();
  const sidePane = useSidePaneOptional();
  const attachmentsCtrl = useChatAttachments(conversation?.id ?? null);
  const submittingRef = useRef(false);
  const pendingSteerRef = useRef(false);
  const pendingSteerContextRef = useRef('');
  const [submitPhase, setSubmitPhase] = useState<'idle' | 'submitting'>('idle');
  const [stoppedPrompt, setStoppedPrompt] = useState<string | null>(null);
  const [activeThreadRoot, setActiveThreadRoot] = useState<MessageView | null>(null);
  const [participantsTarget, setParticipantsTarget] = useState<ConversationSummary | null>(null);

  const chat = useChatCanvas(conversation, {
    onLocalSlashCommand: (action) => {
      if (action === 'new') onCreateConversation?.();
      else if (action === 'compact') session.triggerLocalCompaction(chat.messages);
      else if (action === 'clear') {
        chat.clearLocalView(); attachmentsCtrl.clearAttachments(); extras.clearAllExtras(); session.clearLocalTurnsForConversation();
      } else if (action === 'search') session.openSessionSearch();
    },
    onMessageSent: (text) => session.maybeAutoTitleConversation(text),
    onCompactionRecord: (record) => session.appendServerCompaction(record),
  });

  const extras = useComposerExtrasState(conversation?.id ?? null, chat.textareaRef);

  const session = useChatSessionController({
    conversation, draft: chat.draft, textareaRef: chat.textareaRef,
    handleComposerChange: chat.handleComposerChange,
    scrollToBottom: chat.scrollToBottom, scrollToBottomIfPinned: chat.scrollToBottomIfPinned,
    onCreateConversation, onSelectConversation, onJumpToApprovals,
    onOpenDocument, onOpenTable, onNavigateSection, onNavigateFdbUri,
  });

  const executorSwitch = useExecutorHotSwitch({
    conversation, onModelSelectChange: chat.handleModelSelectChange,
    onSelectEngine: session.setSelectedEngine, onSelectCwd: session.setSelectedCwd,
    onReasoningEffortChange: chat.setReasoningEffort, onPermissionModeChange: extras.setPermissionMode,
  });

  useEffect(() => { pendingSteerRef.current = false; pendingSteerContextRef.current = ''; setStoppedPrompt(null); setActiveThreadRoot(null); setParticipantsTarget(null); }, [conversation?.id]);

  const handleQueueMessage = useCallback(() => {
    const extraBlocks = combineComposerContextBlocks(
      formatSelectionQuotesPrefix(extras.selectionQuotes),
      formatClipboardChipsContext(extras.clipboardChips),
    );
    const hasContent =
      chat.draft.trim().length > 0 || attachmentsCtrl.attachments.length > 0 || extraBlocks.length > 0;
    if (!hasContent) return;
    const queuedAttachments =
      attachmentsCtrl.attachments.length > 0 ? attachmentsCtrl.takeAttachmentsForQueue() : undefined;
    if (chat.draft.trim()) sharedComposerHistoryStore.pushPrompt(chat.draft);
    chat.handleQueueDraft(queuedAttachments, extraBlocks || undefined);
    extras.clearAllExtras();
  }, [attachmentsCtrl, chat, extras]);

  const handleSubmitMessage = useCallback(async () => {
    if (submittingRef.current) return;
    setStoppedPrompt(null);
    const savedClipboard = extras.clipboardChips;
    const savedQuotes = extras.selectionQuotes;
    const steerExtra = pendingSteerContextRef.current;
    pendingSteerContextRef.current = '';
    const extraBlocks = combineComposerContextBlocks(
      steerExtra,
      formatSelectionQuotesPrefix(savedQuotes),
      formatClipboardChipsContext(savedClipboard),
    );
    if (chat.draft.trim()) sharedComposerHistoryStore.pushPrompt(chat.draft);

    if (session.isLocalEngineSelected) {
      const localAttachments = extraBlocks
        ? [...attachmentsCtrl.attachments, buildLocalContextAttachment(extraBlocks)]
        : attachmentsCtrl.attachments;
      await session.handleSendLocalRun({
        attachments: localAttachments, citedResources: chat.citedResources,
        activeSkill: chat.activeSkill, replyTo: chat.replyTo,
        onClearContext: () => {
          attachmentsCtrl.clearAttachments();
          extras.clearAllExtras();
          chat.clearComposerContext();
        },
      });
      return;
    }
    if (chat.isStreaming) {
      handleQueueMessage();
      return;
    }
    submittingRef.current = true;
    setSubmitPhase('submitting');
    const restoreChips = () => extras.restoreExtras(savedClipboard, savedQuotes);
    try {
      const prepared = await attachmentsCtrl.prepareAttachmentsForSend(conversation?.space_id ?? null);
      if (prepared.failedUploads.length > 0) {
        const message = prepared.failedUploads.map((i) => `附件「${i.name}」上传失败：${i.reason}`).join('；');
        chat.reportStreamError(message);
        restoreChips();
        return;
      }
      extras.clearAllExtras();
      await chat.handleSend({
        extraContext: combineComposerContextBlocks(extraBlocks, prepared.contextBlock),
        extraDocIds: prepared.uploadedDocIds,
        attachments: prepared.attachments,
        workspaceRefs: prepared.workspaceRefs,
        onSendFailed: restoreChips,
      });
    } catch (err) {
      restoreChips();
      chat.reportStreamError(humanizeApiError(err));
    } finally {
      submittingRef.current = false;
      setSubmitPhase('idle');
    }
  }, [attachmentsCtrl, chat, conversation?.space_id, extras, handleQueueMessage, session]);

  useEffect(() => {
    if (!chat.isStreaming && pendingSteerRef.current) {
      pendingSteerRef.current = false;
      void handleSubmitMessage();
    }
  }, [chat.isStreaming, handleSubmitMessage]);

  const handleSteerSubmit = useCallback(() => {
    pendingSteerRef.current = true;
    void chat.handleStopStream();
  }, [chat]);

  const handleSteerQueued = useCallback(
    (item: QueuedComposerMessage) => {
      chat.handleRemoveQueued(item.id);
      const payload = item.payload as { readonly rawText?: string; readonly extraContext?: string } | undefined;
      const steerText = payload?.rawText ?? item.text;
      pendingSteerContextRef.current = payload?.extraContext ?? '';
      chat.handleComposerChange({
        target: { value: steerText, selectionStart: steerText.length },
        suppressPopovers: true,
      } as ComposerSyntheticChangeEvent as ChangeEvent<HTMLTextAreaElement>);
      pendingSteerRef.current = true;
      void chat.handleStopStream();
    },
    [chat],
  );

  const handleTextareaKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (chat.slashOpen || chat.skillPickerOpen || chat.mentionOpen) {
      chat.handleComposerKeyDown(e);
    }
  };

  const handleEditAndResend = useCallback((msgId: MessageId, content: string) => void chat.editAndResendMessage(msgId, content), [chat]);
  const handleRewindMessage = useCallback((msgId: MessageId) => void chat.rewindToMessage(msgId), [chat]);
  const handleRegenerate = useCallback((msgId: MessageId) => void chat.regenerateAssistantMessage(msgId), [chat]);
  const handleStopWithRecall = useCallback(() => {
    const lastUser = [...chat.messages].reverse().find((m) => m.role === 'user' && m.content.trim());
    const lastLocal = session.conversationLocalTurns[session.conversationLocalTurns.length - 1];
    const recallText = session.isLocalEngineSelected ? (lastLocal?.prompt ?? lastUser?.content ?? '') : (lastUser?.content ?? '');
    if (recallText.trim()) setStoppedPrompt(recallText);
    void (session.isLocalEngineSelected ? session.handleStopLocalRun() : chat.handleStopStream());
  }, [chat, session]);
  const handleDecideApproval = useCallback((id: ApprovalId, decision: 'approve' | 'reject') => void chat.handleDecideInline(id, decision), [chat]);
  const handleRespondLocalPermission = useCallback(
    (runId: string, perm: LocalRunPermissionItem, decision: 'allow_once' | 'deny') =>
      void session.handleRespondLocalPermission(runId, perm, decision), [session],
  );
  const handleScrollToBottomSmooth = useCallback(() => chat.scrollToBottom('smooth'), [chat]);
  const handleRetryLoad = useCallback(() => { if (conversation?.id) void chat.loadHistory(conversation.id); }, [chat, conversation?.id]);
  const handleLoadOlderHistory = useCallback(() => void chat.loadOlderHistory(), [chat]);

  const handleOpenSplitArtifact = useCallback(
    (artifact: SplitPaneArtifact) => {
      if (!sidePane) { session.setSplitPaneArtifact(artifact); return; }
      sidePane.openSidePaneTab(buildSidePaneDescriptorForArtifact(artifact, { activeSpaceId, activeConversationId: conversation?.id ?? null }));
    },
    [activeSpaceId, conversation?.id, session, sidePane],
  );

  if (!conversation) {
    const activeSpaceName = spaces.find((s) => s.id === activeSpaceId)?.name ?? spaces[0]?.name ?? '本地工作区';
    return <ChatEmptyState activeSpaceName={activeSpaceName} startingStarterId={session.startingStarterId} onLaunchStarter={(starter) => void session.handleLaunchStarter(starter)} onCreateConversation={onCreateConversation} />;
  }

  const isAnyStreaming = session.isLocalEngineSelected ? session.activeLocalRunId !== null : chat.isStreaming;
  const activeError = session.localRunError || chat.streamError;

  return (
    <div
      className={`chat-canvas${session.splitPaneArtifact ? ' has-split-pane' : ''}`}
      onDragEnter={attachmentsCtrl.handleDragEnter}
      onDragOver={attachmentsCtrl.handleDragOver}
      onDragLeave={attachmentsCtrl.handleDragLeave}
      onDrop={attachmentsCtrl.handleDrop}
    >
      <ChatDropzoneOverlay visible={attachmentsCtrl.isDragOver} />

      <ChatSessionSidebar
        open={session.sessionSearchOpen}
        spaceId={conversation.space_id}
        conversations={conversations}
        activeConversationId={conversation.id}
        onSelectConversation={(id) => { onSelectConversation?.(id); session.closeSessionSearch(); }}
        onCreateConversation={onCreateConversation}
        onClose={session.closeSessionSearch}
      />

      <div className="chat-main-column">
        <ChatHeader
          conversation={conversation} sessionSearchOpen={session.sessionSearchOpen} hasSidePane={Boolean(sidePane)}
          onToggleSessionSearch={() => (session.sessionSearchOpen ? session.closeSessionSearch() : session.openSessionSearch())}
          onOpenParticipants={() => setParticipantsTarget(conversation)} onOpenSidePane={sidePane?.openNewTab}
        />
        <ChatMessageList
          streamContainerRef={chat.streamContainerRef} conversation={conversation} messages={chat.messages}
          loadingMessages={chat.loadingMessages} loadError={chat.loadError} hasMoreHistory={chat.hasMoreHistory}
          loadingOlderHistory={chat.loadingOlderHistory} olderHistoryError={chat.olderHistoryError}
          compactionDividers={session.compactionDividers} localTurns={session.conversationLocalTurns}
          unattachedApprovals={chat.unattachedApprovals} messageById={chat.messageById} approvalById={chat.approvalById}
          streamedToolTraces={chat.streamedToolTraces} streamedThinking={chat.streamedThinking}
          decidingId={chat.decidingId} decideErrors={chat.decideErrors} diffDecisions={session.diffDecisions}
          isAnyStreaming={isAnyStreaming} showScrollBottom={chat.showScrollBottom}
          onStreamScroll={chat.handleStreamScroll} onScrollToBottom={handleScrollToBottomSmooth}
          onRetryLoad={handleRetryLoad} onLoadOlderHistory={handleLoadOlderHistory}
          onPickStarter={session.fillComposerDraft} onQuote={chat.handleQuoteMessage}
          onOpenThread={setActiveThreadRoot}
          onQuoteSelection={extras.addSelectionQuote} onEditAndResend={handleEditAndResend}
          onRewind={handleRewindMessage} onRegenerate={handleRegenerate}
          onDecideApproval={handleDecideApproval} onRespondLocalPermission={handleRespondLocalPermission}
          onJumpToApprovals={onJumpToApprovals} onArtifactAction={session.handleArtifactAction}
          onOpenFdbUri={session.handleOpenFdbUri} onOpenCitation={session.handleOpenCitation}
          onOpenSplitPane={handleOpenSplitArtifact} onNavigateFdbUri={onNavigateFdbUri}
          onOpenDocument={onOpenDocument} onNavigateSection={onNavigateSection}
        />

        <ChatComposerPanel
          conversation={conversation}
          textareaRef={chat.textareaRef}
          draft={chat.draft}
          isAnyStreaming={isAnyStreaming}
          isSubmitting={submitPhase === 'submitting'}
          isDragOver={attachmentsCtrl.isDragOver}
          hasSplitPane={Boolean(session.splitPaneArtifact)}
          isLocalEngineSelected={session.isLocalEngineSelected}
          activeHarnessLabel={session.activeHarness?.label}
          selectedEngine={session.selectedEngine}
          desktop={session.desktop}
          localHarnesses={session.localHarnesses}
          trustedFolders={session.trustedFolders}
          selectedCwd={session.selectedCwd}
          onPickCwd={() => void session.handlePickCwd()}
          composerMenu={session.composerMenu}
          onComposerMenuChange={session.setComposerMenu}
          gatewayModels={chat.gatewayModels}
          currentModelSelectValue={chat.currentModelSelectValue}
          recentModelKeys={chat.recentModelKeys}
          onModelSelectChange={chat.handleModelSelectChange}
          reasoningEffort={chat.reasoningEffort}
          supportedEffortLevels={chat.supportedEffortLevels}
          onReasoningEffortChange={chat.setReasoningEffort}
          switchingExecutor={executorSwitch.switchingExecutor}
          executorNotice={executorSwitch.executorNotice}
          onClearExecutorNotice={executorSwitch.clearExecutorNotice}
          onSwitchExecutor={(payload) => void executorSwitch.handleSwitchExecutor(payload)}
          recalledInterruptedPrompt={stoppedPrompt}
          onConsumeInterruptedPrompt={() => setStoppedPrompt(null)}
          usedTokens={chat.usedTokens}
          contextWindow={chat.contextWindow}
          queuedMessages={chat.queuedMessages}
          onRemoveQueued={chat.handleRemoveQueued}
          onClearQueued={chat.handleClearQueued}
          onSteerQueued={handleSteerQueued}
          onSteerSubmit={handleSteerSubmit}
          clipboardChips={extras.clipboardChips}
          onAddClipboardChip={extras.addClipboardChip}
          onRemoveClipboardChip={extras.removeClipboardChip}
          selectionQuotes={extras.selectionQuotes}
          onRemoveSelectionQuote={extras.removeSelectionQuote}
          permissionMode={extras.permissionMode}
          onPermissionModeChange={extras.setPermissionMode}
          slashOpen={chat.slashOpen}
          skillPickerOpen={chat.skillPickerOpen}
          mentionOpen={chat.mentionOpen}
          filteredSlashOptions={chat.filteredSlashOptions}
          clampedSlashIdx={chat.clampedSlashIdx}
          spaceSkills={chat.spaceSkills}
          clampedSkillIdx={chat.clampedSkillIdx}
          filteredMentionResources={chat.filteredMentionResources}
          totalResourceCount={chat.spaceResources.length}
          clampedMentionIdx={chat.clampedMentionIdx}
          onHoverPopoverIdx={chat.setPopoverActiveIdx}
          onSelectSlashOption={chat.handleSelectSlashOption}
          onSelectSkill={chat.handleSelectSkill}
          onSelectMentionResource={chat.handleSelectMentionResource}
          onClosePopover={chat.closePopover}
          onToggleMentionPicker={chat.toggleMentionPicker}
          onToggleSkillPicker={chat.toggleSkillPicker}
          onToggleSlashPopover={chat.toggleSlashPopover}
          activeError={activeError}
          onClearError={() => { session.setLocalRunError(null); chat.clearStreamError(); }}
          attachmentNotice={attachmentsCtrl.attachmentNotice}
          onClearAttachmentNotice={attachmentsCtrl.clearAttachmentNotice}
          voiceStatus={session.voiceStatus}
          voiceNotice={session.voiceNotice}
          onClearVoiceNotice={() => session.setVoiceNotice(null)}
          onVoiceClick={() => void session.handleVoiceClick()}
          sessionSearchOpen={session.sessionSearchOpen}
          onToggleSessionSearch={() => session.sessionSearchOpen ? session.closeSessionSearch() : session.openSessionSearch()}
          replyTo={chat.replyTo}
          onClearReplyTo={() => chat.setReplyTo(null)}
          activeSkill={chat.activeSkill}
          onClearActiveSkill={() => chat.setActiveSkill(null)}
          citedResources={chat.citedResources}
          onRemoveCitedResource={chat.removeCitedResource}
          attachments={attachmentsCtrl.attachments}
          onAddFiles={(files) => void attachmentsCtrl.addFiles(files)}
          onPasteImage={(file) => void attachmentsCtrl.addFiles([file])}
          onRemoveAttachment={attachmentsCtrl.removeAttachment}
          onChange={chat.handleComposerChange}
          onPaste={attachmentsCtrl.handlePaste}
          onCompositionStart={chat.handleComposerCompositionStart}
          onCompositionEnd={chat.handleComposerCompositionEnd}
          onKeyDown={handleTextareaKeyDown}
          onSubmit={() => void handleSubmitMessage()}
          onQueueSubmit={handleQueueMessage}
          onStop={handleStopWithRecall}
        />
      </div>

      {activeThreadRoot ? <ChatThreadDrawer conversationId={conversation.id} rootMessage={activeThreadRoot} onClose={() => setActiveThreadRoot(null)} /> : null}
      <CommParticipantsDialog conversation={participantsTarget} onClose={() => setParticipantsTarget(null)} />
      {!sidePane ? (
        <ChatArtifactSplitPane artifact={session.splitPaneArtifact} diffDecisions={session.diffDecisions} onDecideDiff={session.handleDecideDiff} onOpenDocument={onOpenDocument} onOpenTable={onOpenTable} onClose={() => session.setSplitPaneArtifact(null)} />
      ) : null}
    </div>
  );
}

export type ChatCanvasProps = LiveChatCanvasProps;
export function ChatCanvas(props: ChatCanvasProps) { return <LiveChatCanvas {...props} />; }

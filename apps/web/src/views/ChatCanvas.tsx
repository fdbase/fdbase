import type { KeyboardEvent } from 'react';
import type {
  ApprovalId,
  ConversationId,
  ConversationSummary,
  DocumentId,
  TableId,
} from '../api/types';
import { useChatCanvas } from '../hooks/useChatCanvas';
import type { NavSection } from '../shell/NavRail';
import { useAppConversations, useAppWorkspace } from '../state/app-store';
import { ChatArtifactSplitPane } from './chat/ChatArtifactSplitPane';
import { ChatDropOverlay } from './chat/ChatAttachmentStrip';
import { ChatComposerPanel } from './chat/ChatComposerPanel';
import { ChatEmptyState } from './chat/ChatEmptyState';
import { ChatMessageList } from './chat/ChatMessageList';
import { ChatSessionSidebar } from './chat/ChatSessionSidebar';
import { useChatAttachments } from './chat/useChatAttachments';
import { useChatSessionController } from './chat/useChatSessionController';
import './chat-canvas.css';
import './chat/chat-p02.css';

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
  conversation,
  onCreateConversation,
  onSelectConversation,
  onJumpToApprovals,
  onOpenDocument,
  onOpenTable,
  onNavigateSection,
  onNavigateFdbUri,
}: LiveChatCanvasProps) {
  const { activeSpaceId, spaces, isPluginEnabled } = useAppWorkspace();
  const { conversations } = useAppConversations();
  const attachmentsCtrl = useChatAttachments(conversation?.id ?? null);

  const chat = useChatCanvas(conversation, {
    onLocalSlashCommand: (action) => {
      if (action === 'new') {
        onCreateConversation?.();
      } else if (action === 'compact') {
        session.triggerLocalCompaction(chat.messages);
      } else if (action === 'clear') {
        chat.clearLocalView();
        attachmentsCtrl.clearAttachments();
        session.clearLocalTurnsForConversation();
      } else if (action === 'search') {
        session.openSessionSearch();
      }
    },
    onMessageSent: (text) => {
      session.maybeAutoTitleConversation(text);
    },
    onCompactionRecord: (record) => {
      session.appendServerCompaction(record);
    },
  });

  const session = useChatSessionController({
    conversation,
    draft: chat.draft,
    textareaRef: chat.textareaRef,
    handleComposerChange: chat.handleComposerChange,
    scrollToBottom: chat.scrollToBottom,
    onCreateConversation,
    onJumpToApprovals,
    onOpenDocument,
    onOpenTable,
    onNavigateSection,
    onNavigateFdbUri,
  });

  const handleSubmitMessage = async () => {
    if (session.isLocalEngineSelected) {
      await session.handleSendLocalRun();
      return;
    }
    const prepared = await attachmentsCtrl.prepareAttachmentsForSend(
      conversation?.space_id ?? null,
    );
    await chat.handleSend({
      extraContext: prepared.contextBlock,
      extraDocIds: prepared.uploadedDocIds,
      attachments: prepared.attachments,
      workspaceRefs: prepared.workspaceRefs,
    });
  };

  const handleTextareaKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (
      session.isLocalEngineSelected &&
      !chat.slashOpen &&
      !chat.skillPickerOpen &&
      !chat.mentionOpen &&
      e.key === 'Enter' &&
      !e.shiftKey
    ) {
      e.preventDefault();
      void session.handleSendLocalRun();
      return;
    }
    if (
      !chat.slashOpen &&
      !chat.skillPickerOpen &&
      !chat.mentionOpen &&
      e.key === 'Enter' &&
      !e.shiftKey &&
      attachmentsCtrl.attachments.length > 0
    ) {
      e.preventDefault();
      void handleSubmitMessage();
      return;
    }
    chat.handleComposerKeyDown(e);
  };

  if (!conversation) {
    const activeSpaceName =
      spaces.find((s) => s.id === activeSpaceId)?.name ??
      spaces[0]?.name ??
      '本地工作区';
    const botsAvailable =
      isPluginEnabled('core.bots') && Boolean(onNavigateSection);

    return (
      <ChatEmptyState
        activeSpaceName={activeSpaceName}
        startingStarterId={session.startingStarterId}
        botsAvailable={botsAvailable}
        onLaunchStarter={(starter) => void session.handleLaunchStarter(starter)}
        onCreateConversation={onCreateConversation}
        onOpenBots={() => onNavigateSection?.('bots')}
      />
    );
  }

  const isAnyStreaming = session.isLocalEngineSelected
    ? session.activeLocalRunId !== null
    : chat.isStreaming;
  const activeError = session.localRunError || chat.streamError;

  return (
    <div
      className={`chat-canvas${session.splitPaneArtifact ? ' has-split-pane' : ''}`}
      onDragEnter={attachmentsCtrl.handleDragEnter}
      onDragOver={attachmentsCtrl.handleDragOver}
      onDragLeave={attachmentsCtrl.handleDragLeave}
      onDrop={attachmentsCtrl.handleDrop}
    >
      <ChatSessionSidebar
        open={session.sessionSearchOpen}
        spaceId={conversation.space_id}
        conversations={conversations}
        activeConversationId={conversation.id}
        onSelectConversation={(id) => {
          onSelectConversation?.(id);
          session.closeSessionSearch();
        }}
        onCreateConversation={onCreateConversation}
        onClose={session.closeSessionSearch}
      />

      <div className="chat-main-column">
        <ChatDropOverlay visible={attachmentsCtrl.isDragOver} />

        <ChatMessageList
          streamContainerRef={chat.streamContainerRef}
          conversation={conversation}
          messages={chat.messages}
          loadingMessages={chat.loadingMessages}
          loadError={chat.loadError}
          compactionDividers={session.compactionDividers}
          localTurns={session.conversationLocalTurns}
          unattachedApprovals={chat.unattachedApprovals}
          messageById={chat.messageById}
          approvalById={chat.approvalById}
          streamedToolTraces={chat.streamedToolTraces}
          streamedThinking={chat.streamedThinking}
          decidingId={chat.decidingId}
          decideErrors={chat.decideErrors}
          diffDecisions={session.diffDecisions}
          isAnyStreaming={isAnyStreaming}
          showScrollBottom={chat.showScrollBottom}
          onStreamScroll={chat.handleStreamScroll}
          onScrollToBottom={() => chat.scrollToBottom('smooth')}
          onRetryLoad={() => void chat.loadHistory(conversation.id)}
          onPickStarter={session.fillComposerDraft}
          onQuote={chat.handleQuoteMessage}
          onEditAndResend={(msgId, content) =>
            void chat.editAndResendMessage(msgId, content)
          }
          onRegenerate={(msgId) => void chat.regenerateAssistantMessage(msgId)}
          onDecideApproval={(id, decision) =>
            void chat.handleDecideInline(id, decision)
          }
          onRespondLocalPermission={(runId, perm, decision) =>
            void session.handleRespondLocalPermission(runId, perm, decision)
          }
          onJumpToApprovals={onJumpToApprovals}
          onArtifactAction={session.handleArtifactAction}
          onOpenFdbUri={session.handleOpenFdbUri}
          onOpenCitation={session.handleOpenCitation}
          onOpenSplitPane={session.setSplitPaneArtifact}
          onNavigateFdbUri={onNavigateFdbUri}
          onOpenDocument={onOpenDocument}
          onNavigateSection={onNavigateSection}
        />

        <ChatComposerPanel
          conversation={conversation}
          textareaRef={chat.textareaRef}
          draft={chat.draft}
          isAnyStreaming={isAnyStreaming}
          isLocalEngineSelected={session.isLocalEngineSelected}
          activeHarnessLabel={session.activeHarness?.label}
          selectedEngine={session.selectedEngine}
          desktop={session.desktop}
          localHarnesses={session.localHarnesses}
          engineOptions={session.engineOptions}
          onSelectEngine={session.setSelectedEngine}
          trustedFolders={session.trustedFolders}
          selectedCwd={session.selectedCwd}
          onSelectCwd={session.setSelectedCwd}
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
          usedTokens={chat.usedTokens}
          contextWindow={chat.contextWindow}
          queuedMessages={chat.queuedMessages}
          onRemoveQueued={chat.handleRemoveQueued}
          onClearQueued={chat.handleClearQueued}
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
          onClearError={() => {
            session.setLocalRunError(null);
            chat.clearStreamError();
          }}
          voiceStatus={session.voiceStatus}
          voiceNotice={session.voiceNotice}
          onClearVoiceNotice={() => session.setVoiceNotice(null)}
          onVoiceClick={() => void session.handleVoiceClick()}
          sessionSearchOpen={session.sessionSearchOpen}
          onToggleSessionSearch={() =>
            session.sessionSearchOpen
              ? session.closeSessionSearch()
              : session.openSessionSearch()
          }
          replyTo={chat.replyTo}
          onClearReplyTo={() => chat.setReplyTo(null)}
          activeSkill={chat.activeSkill}
          onClearActiveSkill={() => chat.setActiveSkill(null)}
          citedResources={chat.citedResources}
          onRemoveCitedResource={chat.removeCitedResource}
          attachments={attachmentsCtrl.attachments}
          onAddFiles={(files) => void attachmentsCtrl.addFiles(files)}
          onRemoveAttachment={attachmentsCtrl.removeAttachment}
          onChange={chat.handleComposerChange}
          onPaste={attachmentsCtrl.handlePaste}
          onCompositionStart={chat.handleComposerCompositionStart}
          onCompositionEnd={chat.handleComposerCompositionEnd}
          onKeyDown={handleTextareaKeyDown}
          onSubmit={() => void handleSubmitMessage()}
          onQueueSubmit={chat.handleQueueDraft}
          onStop={() =>
            void (session.isLocalEngineSelected
              ? session.handleStopLocalRun()
              : chat.handleStopStream())
          }
        />
      </div>

      <ChatArtifactSplitPane
        artifact={session.splitPaneArtifact}
        diffDecisions={session.diffDecisions}
        onDecideDiff={session.handleDecideDiff}
        onOpenDocument={onOpenDocument}
        onOpenTable={onOpenTable}
        onClose={() => session.setSplitPaneArtifact(null)}
      />
    </div>
  );
}

export type ChatCanvasProps = LiveChatCanvasProps;

export function ChatCanvas(props: ChatCanvasProps) {
  return <LiveChatCanvas {...props} />;
}

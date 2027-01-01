import { useCallback, useMemo, useRef } from 'react';
import {
  Clock,
  Cloud,
  Laptop,
  ListTodo,
  PanelRight,
  X,
} from 'lucide-react';
import { formatHarnessEngineLabel } from '../api/bots';
import { CodyncAvatar } from '../components/codync-avatar';
import { useBotsWorkbench } from '../hooks/useBotsWorkbench';
import { ActionTooltip } from '../primitives';
import { BotComposer } from './bots/BotComposer';
import { BotInspectorDrawer } from './bots/BotInspectorDrawer';
import { BotsRosterSidebar } from './bots/BotsRosterSidebar';
import { BotThreadStream } from './bots/BotThreadStream';
import { CreateBotDialog, CreateRoomDialog } from './bots/CreateBotDialog';
import './chat-canvas.css';
import './bots-matrix-view.css';

export function BotsMatrixView() {
  const wb = useBotsWorkbench();
  const composerTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  const focusComposer = useCallback(() => {
    window.requestAnimationFrame(() => {
      composerTextareaRef.current?.focus();
    });
  }, []);

  const participantBots = useMemo(() => {
    if (wb.activeThread) {
      const idSet = new Set(wb.activeThread.participant_bot_ids);
      const matched = wb.bots.filter((b) => idSet.has(b.id));
      return matched.length > 0 ? matched : wb.bots.filter((b) => b.enabled);
    }
    return wb.activeBot ? [wb.activeBot] : wb.bots.filter((b) => b.enabled);
  }, [wb.activeThread, wb.activeBot, wb.bots]);

  if (!wb.activeSpaceId) {
    return (
      <div className="bots-view-empty">
        请先选择工作空间
      </div>
    );
  }

  const isDirectMode =
    (!wb.activeThread && Boolean(wb.activeBot)) ||
    (Boolean(wb.activeThread) && wb.activeThread!.participant_bot_ids.length === 1);

  const headerTitle = wb.activeThread
    ? wb.activeThread.title
    : wb.activeBot
      ? wb.activeBot.display_name
      : '协作工作台';

  const headerSeed = wb.activeThread
    ? wb.activeThread.title || wb.activeThread.id
    : wb.activeBot
      ? wb.activeBot.handle || wb.activeBot.id
      : 'workspace-room';

  const headerVariant = wb.activeThread ? 'room' : 'bot';

  const composerDisabled = !wb.activeThread && !wb.activeBot;
  const composerPlaceholder = isDirectMode
    ? `发消息给 ${wb.activeBot?.display_name ?? headerTitle}…`
    : wb.activeThread
      ? '输入消息，@ 提及同事…'
      : '选择或创建房间 / 同事…';

  const targetBotForBadge = wb.activeBot ?? wb.inspectedBot;
  const activeLocalBinding =
    wb.harnessStatus?.bot_id === targetBotForBadge?.id
      ? wb.harnessStatus?.local_harness_binding ?? targetBotForBadge?.local_harness_binding ?? null
      : targetBotForBadge?.local_harness_binding ?? null;
  const badgeNodeOnline =
    wb.harnessStatus?.bot_id === targetBotForBadge?.id
      ? wb.harnessStatus.node_online
      : false;
  const targetBadgeLabel = activeLocalBinding
    ? `本机 · ${formatHarnessEngineLabel(activeLocalBinding.harness)}${activeLocalBinding.compute_node_id ? ` @ ${activeLocalBinding.compute_node_id}` : ''}`
    : targetBotForBadge
      ? `云端 · ${formatHarnessEngineLabel(targetBotForBadge.harness_engine ?? targetBotForBadge.model_hint)}`
      : null;
  const targetBadgeHint = activeLocalBinding
    ? badgeNodeOnline
      ? '本机算力节点在线，将优先在本机 Harness 执行'
      : activeLocalBinding.fallback_to_cloud
        ? '本机节点暂未在线，触发时将自动回退云端执行'
        : '本机节点暂未在线，且已禁用云端回退'
    : '当前由服务端云端引擎执行';

  return (
    <div className="bots-view">
      <BotsRosterSidebar
        spaceName={wb.activeSpaceName}
        desktop={wb.desktop}
        bots={wb.bots}
        threads={wb.threads}
        onDutyBotIds={wb.onDutyBotIds}
        dotByBotId={wb.dotByBotId}
        dotByThreadId={wb.dotByThreadId}
        activeTarget={wb.activeTarget}
        searchQuery={wb.searchQuery}
        loading={wb.phase === 'loading'}
        onSearchChange={wb.setSearchQuery}
        onSelectThread={wb.selectThread}
        onSelectBot={wb.selectBot}
        onOpenCreateBot={() => wb.setDialogMode('create-bot')}
        onOpenCreateRoom={() => wb.setDialogMode('create-room')}
      />

      <main className="bots-main">
        <header className="bots-main-header">
          <div className="bots-header-identity">
            <CodyncAvatar seed={headerSeed} size="sm" variant={headerVariant} />
            <div className="bots-header-text">
              <h2 className="bots-header-title truncate">{headerTitle}</h2>
              {participantBots.length > 0 ? (
                <div className="bots-header-participants">
                  {participantBots.slice(0, 4).map((bot) => (
                    <span key={bot.id} className="bots-header-handle">
                      @{bot.handle}
                    </span>
                  ))}
                  {participantBots.length > 4 ? (
                    <span className="bots-header-handle tabular-nums">
                      +{participantBots.length - 4}
                    </span>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>

          <div className="bots-header-actions">
            {targetBadgeLabel ? (
              <ActionTooltip label={targetBadgeHint} side="bottom">
                <button
                  type="button"
                  className={`bots-target-badge${activeLocalBinding ? ' is-local' : ''}`}
                  onClick={() => wb.setInspectorMode('bot')}
                  aria-label={`当前执行目标：${targetBadgeLabel}`}
                >
                  {activeLocalBinding ? (
                    <Laptop size={12} strokeWidth={1.75} aria-hidden="true" />
                  ) : (
                    <Cloud size={12} strokeWidth={1.75} aria-hidden="true" />
                  )}
                  <span className="truncate">{targetBadgeLabel}</span>
                  {activeLocalBinding ? (
                    <span
                      className={`bots-status-dot ${
                        badgeNodeOnline
                          ? 'is-online'
                          : activeLocalBinding.fallback_to_cloud
                            ? 'is-waiting'
                            : 'is-failed'
                      }`}
                      aria-hidden="true"
                    />
                  ) : null}
                </button>
              </ActionTooltip>
            ) : null}
            <ActionTooltip label="定时与事件值班" side="bottom">
              <button
                type="button"
                className={`bots-circle-btn${wb.inspectorMode === 'triggers' ? ' is-active' : ''}`}
                aria-label="定时与事件值班"
                aria-pressed={wb.inspectorMode === 'triggers'}
                onClick={() => wb.toggleInspector('triggers')}
              >
                <Clock size={15} strokeWidth={1.75} />
              </button>
            </ActionTooltip>

            <ActionTooltip label="协作派活" side="bottom">
              <button
                type="button"
                className={`bots-circle-btn${wb.inspectorMode === 'tasks' ? ' is-active' : ''}`}
                aria-label="协作派活"
                aria-pressed={wb.inspectorMode === 'tasks'}
                onClick={() => wb.toggleInspector('tasks')}
              >
                <ListTodo size={15} strokeWidth={1.75} />
              </button>
            </ActionTooltip>

            <ActionTooltip label="同事设定与权限" side="bottom">
              <button
                type="button"
                className={`bots-circle-btn${wb.inspectorMode === 'bot' ? ' is-active' : ''}`}
                aria-label="同事设定与权限"
                aria-pressed={wb.inspectorMode === 'bot'}
                onClick={() => wb.toggleInspector('bot')}
              >
                <PanelRight size={15} strokeWidth={1.75} />
              </button>
            </ActionTooltip>
          </div>
        </header>

        <div className="bots-workspace-body">
          <div className="bots-stage">
            {wb.error ? (
              <div className="bots-error-banner" role="alert">
                <span>{wb.error}</span>
                <button
                  type="button"
                  className="bots-close-btn"
                  aria-label="关闭错误提示"
                  onClick={() => wb.setError(null)}
                >
                  <X size={13} strokeWidth={1.75} />
                </button>
              </div>
            ) : null}

            <BotThreadStream
              activeThread={wb.activeThread}
              activeBot={wb.activeBot}
              bots={wb.bots}
              messages={wb.messages}
              streamingDrafts={wb.streamingDrafts}
              sending={wb.phase === 'sending'}
              onStartDirectChat={focusComposer}
              onOpenCreateRoom={() => wb.setDialogMode('create-room')}
              onOpenCreateBot={() => wb.setDialogMode('create-bot')}
              onQuoteMessage={wb.setQuotedMessage}
              onApprovalResolved={wb.handleApprovalResolved}
            />

            <BotComposer
              bots={participantBots.length > 0 ? participantBots : wb.bots}
              isDirectMode={isDirectMode}
              textareaRef={composerTextareaRef}
              disabled={composerDisabled}
              sending={wb.phase === 'sending' || wb.streamingDrafts.length > 0}
              placeholder={composerPlaceholder}
              quotedMessage={wb.quotedMessage}
              onClearQuote={() => wb.setQuotedMessage(null)}
              onSend={wb.handleSendMessage}
              onStop={wb.handleStopSending}
              models={wb.gatewayModels}
              selectedModelKey={wb.selectedModelKey}
              recentModelKeys={wb.recentModelKeys}
              onModelChange={wb.handleSelectModelKey}
              reasoningEffort={wb.reasoningEffort}
              supportedEffortLevels={wb.supportedEffortLevels}
              onReasoningEffortChange={wb.setReasoningEffort}
              contextWindow={wb.activeContextWindow}
              queuedMessages={wb.queuedMessages}
              onQueueMessage={wb.handleQueueMessage}
              onRemoveQueued={wb.handleRemoveQueued}
              onClearQueued={wb.handleClearQueued}
            />
          </div>

          <BotInspectorDrawer
            mode={wb.inspectorMode}
            bots={wb.bots}
            inspectedBot={wb.inspectedBot}
            bindings={wb.bindings}
            harnessStatus={wb.harnessStatus}
            teamTasks={wb.teamTasks}
            triggers={wb.triggers}
            runsByTriggerId={wb.runsByTriggerId}
            loadingRunsId={wb.loadingRunsId}
            runningTriggerId={wb.runningTriggerId}
            triggerError={wb.triggerError}
            onClearTriggerError={wb.clearTriggerError}
            engineOptions={wb.botEngineOptions}
            saving={wb.phase === 'saving' || wb.savingTrigger}
            onClose={() => wb.setInspectorMode('closed')}
            onSwitchMode={(mode) => wb.setInspectorMode(mode)}
            onSelectInspectedBot={wb.setInspectedBotId}
            onUpdateBot={wb.handleUpdateBot}
            onUpdateHarnessBinding={wb.handleUpdateHarnessBinding}
            onUpsertBinding={wb.handleUpsertBinding}
            onCreateTeamTask={wb.handleCreateTeamTask}
            onCreateTrigger={wb.handleCreateTrigger}
            onToggleTrigger={wb.handleToggleTrigger}
            onDeleteTrigger={wb.handleDeleteTrigger}
            onRunTrigger={wb.handleRunTrigger}
            onLoadRuns={wb.handleLoadRuns}
          />
        </div>
      </main>

      <CreateBotDialog
        open={wb.dialogMode === 'create-bot'}
        saving={wb.phase === 'saving'}
        engineOptions={wb.botEngineOptions}
        availableNodes={wb.harnessStatus?.available_nodes}
        onOpenChange={(open) => wb.setDialogMode(open ? 'create-bot' : 'closed')}
        onSubmit={wb.handleCreateBot}
      />

      <CreateRoomDialog
        open={wb.dialogMode === 'create-room'}
        saving={wb.phase === 'saving'}
        bots={wb.bots}
        onOpenChange={(open) =>
          wb.setDialogMode(open ? 'create-room' : 'closed')
        }
        onSubmit={wb.handleCreateRoom}
      />
    </div>
  );
}

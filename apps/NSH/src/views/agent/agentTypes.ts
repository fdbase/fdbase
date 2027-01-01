/**
 * Shared types for the Agent Workbench store, inspector tabs, HITL/AskUserQuestion,
 * checkpoint summaries, and session diagnostics.
 */
import type { Accessor, Signal } from "nsh";
import type {
  ApprovalItem,
  BotItem,
  ChatMessage,
  ConversationItem,
  EdgeEventEnvelope,
  EffectiveRuntimeSnapshot,
  ExecutionPermissionMode,
  FallbackProfile,
  GatewayModelItem,
  GitDiscardOptions,
  GitStatusInfo,
  HarnessAgentInfo,
  ReasoningEffortLevel,
  UsageLimitInfo,
  WorktreeAuditReport,
  WorktreeInfo,
} from "../../lib/types";
import type { AskUserQuestionRequest } from "./AskUserQuestionCard";
import type { AssetPreviewTarget } from "./AssetPreviewPane";
import type { TurnDiagnosticMetric } from "./SessionDiagnosticsPane";
import type { TimelineMarkerKind } from "./TimelineMarkerDivider";
import type { TurnChangedFileEntry } from "./TurnFileSummaryCard";
import type {
  QueuedMessageItem,
  StreamRecoveryErrorInfo,
  UnifiedToolStep,
} from "./zcodeChatModel";

export interface PendingPermissionRequest {
  requestId: string;
  runId: string;
  toolName: string;
  title: string;
  payloadPreview: string;
  riskLevel: "low" | "medium" | "high";
  status: "pending" | "submitting" | "approve_once" | "allow_workspace" | "deny";
  error?: string | null;
  isLive?: boolean;
}

export type PermissionDecision = "approve_once" | "allow_workspace" | "deny";

export type FixedInspectorTab = "diff" | "terminal" | "worktrees";
export type DynamicInspectorTab = "preview" | "bg_tasks" | "subagent" | "diagnostics" | "runtime";
export type InspectorTab = FixedInspectorTab | DynamicInspectorTab;

export interface DiffFileEntry {
  path: string;
  kind: "staged" | "modified" | "untracked";
  status?: string;
}

export interface PendingMessageJump {
  conversationId: string;
  messageId: string;
  seq: number;
}

export interface TimelineMarkerItem {
  id: string;
  afterMessageId: string | null;
  kind: TimelineMarkerKind;
  label?: string;
  timestamp: string;
}

export interface TurnCheckpointEntry {
  checkpointId: string;
  files: TurnChangedFileEntry[];
}

export interface SavedScrollPosition {
  index: number;
  offset: number;
  atBottom: boolean;
}

export interface FallbackNotice {
  fromEngine: string;
  toEngine: string;
  reason: string;
}

export interface SelectionReferenceItem {
  id: string;
  messageId: string;
  senderLabel: string;
  excerpt: string;
  fullText: string;
  fromSelection: boolean;
}

export interface EdgeEventApplyResult {
  messages: ChatMessage[];
  permissions: PendingPermissionRequest[];
  finished: boolean;
  diffPatch?: string;
  usageUpdated?: boolean;
  fallbackNotice?: FallbackNotice;
  streamError?: StreamRecoveryErrorInfo;
  runtimeSnapshot?: EffectiveRuntimeSnapshot;
  configChangedEpoch?: number;
  questionRequest?: AskUserQuestionRequest;
}

export interface AgentWorkbenchStore {
  conversations: Signal<ConversationItem[]>;
  activeConversationId: Signal<string>;
  pinnedConversationIds: Signal<string[]>;
  runningConversationIds: Signal<string[]>;
  bots: Signal<BotItem[]>;
  selectedEngineId: Signal<string>;
  harnesses: Signal<HarnessAgentInfo[]>;
  gatewayModels: Signal<GatewayModelItem[]>;
  selectedModelId: Signal<string | null>;
  recentModelIds: Signal<string[]>;
  reasoningEffort: Signal<ReasoningEffortLevel>;
  permissionMode: Signal<ExecutionPermissionMode>;
  memoryHubEnabled: Signal<boolean>;
  queuedMessages: Signal<QueuedMessageItem[]>;
  queuePaused: Signal<boolean>;
  selectionReferences: Signal<SelectionReferenceItem[]>;
  contextUsedTokens: Signal<number>;
  messages: Signal<ChatMessage[]>;
  timelineMarkers: Signal<TimelineMarkerItem[]>;
  turnCheckpoints: Signal<Record<string, TurnCheckpointEntry>>;
  turnMetrics: Signal<TurnDiagnosticMetric[]>;
  pendingPermissions: Signal<PendingPermissionRequest[]>;
  pendingQuestions: Signal<AskUserQuestionRequest[]>;
  serverApprovals: Signal<ApprovalItem[]>;
  editingMessage: Signal<ChatMessage | null>;
  streamError: Signal<StreamRecoveryErrorInfo | null>;
  sseConnectionState: Signal<"connected" | "reconnecting" | "offline">;
  sseReconnectAttempt: Signal<number>;
  streaming: Signal<boolean>;
  activeRunId: Signal<string | null>;
  effectiveRuntime: Signal<EffectiveRuntimeSnapshot | null>;
  loadingRuntime: Signal<boolean>;
  staleConfigEpoch: Signal<number | null>;
  repoRoot: Signal<string>;
  terminalCwd: Signal<string>;
  pendingTerminalInsert: Signal<{ seq: number; command: string } | null>;
  gitStatus: Signal<GitStatusInfo | null>;
  selectedDiffPath: Signal<string | null>;
  selectedDiffKind: Signal<DiffFileEntry["kind"] | null>;
  diffThreadId: Signal<string | null>;
  worktrees: Signal<WorktreeInfo[]>;
  worktreeAudit: Signal<WorktreeAuditReport | null>;
  loadingWorktreeAudit: Signal<boolean>;
  activeWorktreeThreadId: Signal<string | null>;
  diffPatch: Signal<string>;
  diffLayout: Signal<"split" | "unified">;
  diffStats: Signal<{ added: number; deleted: number }>;
  fallbackProfiles: Signal<FallbackProfile[]>;
  usageLimits: Signal<UsageLimitInfo[]>;
  voiceDictationActive: Signal<boolean>;
  voiceDictationTranscript: Signal<{ seq: number; text: string } | null>;
  threadError: Signal<string | null>;
  inspectorOpen: Signal<boolean>;
  inspectorTab: Signal<InspectorTab>;
  openDynamicTabs: Signal<DynamicInspectorTab[]>;
  previewTarget: Signal<AssetPreviewTarget | null>;
  selectedBgTaskId: Signal<string | null>;
  inspectedSubagent: Signal<UnifiedToolStep | null>;
  loadingThreads: Signal<boolean>;
  loadingOlderMessages?: Signal<boolean>;
  hasMoreMessages?: Signal<boolean>;
  loadingDiff: Signal<boolean>;
  loadingWorktrees: Signal<boolean>;
  compacting: Signal<boolean>;
  pendingJumpMessage: Signal<PendingMessageJump | null>;
  invertedMessages: Accessor<ChatMessage[]>;
  activeConversation: Accessor<ConversationItem | null>;
  availableHarnesses: Accessor<HarnessAgentInfo[]>;
  selectedModel: Accessor<GatewayModelItem | null>;
  supportedEffortLevels: Accessor<ReasoningEffortLevel[]>;
  selectedEngineLabel: Accessor<string>;
  diffFiles: Accessor<DiffFileEntry[]>;
  loadAll(): Promise<void>;
  loadThreads(): Promise<void>;
  loadGatewayModels(): Promise<void>;
  selectGatewayModel(model: GatewayModelItem): void;
  selectEngine(engineId: string): void;
  cycleReasoningEffort(): void;
  setPermissionMode(mode: ExecutionPermissionMode): void;
  enqueueMessage(promptText: string): void;
  removeQueuedMessage(id: string): void;
  reorderQueuedMessage(fromIndex: number, toIndex: number): void;
  editQueuedMessage(id: string, text: string): void;
  promoteQueuedMessage(id: string): void;
  toggleQueuePaused(): void;
  addSelectionReference(item: SelectionReferenceItem): boolean;
  removeSelectionReference(id: string): void;
  clearSelectionReferences(): void;
  selectConversation(id: string): Promise<void>;
  jumpToConversationMessage(convId: string, messageId?: string): Promise<void>;
  clearPendingJumpMessage(): void;
  loadOlderMessages?(): Promise<boolean>;
  flushPendingDeletes?(): void;
  switchAdjacentConversation(direction: "prev" | "next"): Promise<void>;
  createNewThread(title?: string): Promise<ConversationItem | null>;
  renameThread(id: string, title: string): Promise<void>;
  togglePinThread(id: string): void;
  deleteThread(id: string): void;
  batchDeleteThreads(ids: string[]): { deleted: number; skippedRunning: number };
  exportThreadsMarkdown(ids: string[]): Promise<string>;
  setStreamAwayFromBottom(away: boolean): void;
  saveScrollPosition(convId: string, pos: SavedScrollPosition): void;
  getScrollPosition(convId: string): SavedScrollPosition | null;
  sendPrompt(promptText: string): Promise<void>;
  startEditMessage(msg: ChatMessage): void;
  cancelEditMessage(): void;
  submitEditedMessage(newContent: string): Promise<void>;
  regenerateMessage(messageId?: string): Promise<void>;
  retryLastTurn(): Promise<void>;
  continuePartialReply(): Promise<void>;
  switchToBackupModel(): boolean;
  compactContext(): Promise<void>;
  steerActiveRun(promptText: string): Promise<void>;
  cancelActiveRun(): Promise<void>;
  respondPermission(requestId: string, decision: PermissionDecision, note?: string): Promise<void>;
  decideServerApproval(approval: ApprovalItem, decision: "approved" | "rejected"): Promise<void>;
  submitQuestionAnswer(requestId: string, answers: Record<string, string[]>): Promise<void>;
  toggleVoiceDictation(): Promise<void>;
  dispatchVoiceDictation(transcript: string): Promise<string | null>;
  onVoiceTranscript(listener: (text: string) => void): () => void;
  loadWorktrees(): Promise<void>;
  auditWorktrees(): Promise<void>;
  createWorktree(threadId: string, baseRef?: string, carryChanges?: boolean): Promise<void>;
  cleanupWorktree(threadId: string, force?: boolean): Promise<void>;
  cleanupOrphanWorktrees(): Promise<void>;
  loadDiff(
    threadId?: string | null,
    filePath?: string | null,
    fileKind?: DiffFileEntry["kind"] | null,
  ): Promise<void>;
  stageFiles(paths?: string[]): Promise<void>;
  unstageFiles(paths?: string[]): Promise<void>;
  discardFiles(opts: GitDiscardOptions): Promise<void>;
  commitStaged(message: string): Promise<boolean>;
  openWorktreeInTerminal(worktreePath: string): void;
  sendCodeToTerminal(code: string): void;
  saveCodeAsPage(code: string, language?: string): Promise<void>;
  openFilePreview(relPath: string, line?: number | null, endLine?: number | null): void;
  openBackgroundTask(taskId?: string | null): void;
  openSubagentInspector(step: UnifiedToolStep): void;
  openDiagnosticsInspector(): void;
  openRuntimeInspector(): Promise<void>;
  inspectEffectiveRuntime(): Promise<EffectiveRuntimeSnapshot | null>;
  reconnectForConfigEpoch(): Promise<void>;
  closeDynamicDockTab(tab: DynamicInspectorTab): void;
  loadLimitsAndFallback(): Promise<void>;
  handleEdgeEvent(ev: EdgeEventEnvelope): void;
  dispose(): void;
}

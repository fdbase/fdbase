/**
 * Unified context compaction state machine, real workspace Diff accept/discard actions,
 * partial-staging-safe `computeDiffFiles`, native speech dictation, and edge event handling
 * extracted from `agentState.ts` (`<= 400L`).
 */
import { type Accessor, type Signal } from "nsh";
import { resolvedLocale, t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { pushToast } from "../../lib/store";
import type {
  ChatMessage,
  ConversationItem,
  EffectiveRuntimeSnapshot,
  GitDiscardOptions,
  GitStatusInfo,
} from "../../lib/types";
import { buildCompactionSummary } from "./agentAssetOps";
import { type ConvIsolationRegistry } from "./agentConvIsolation";
import { createAgentEdgeEventHandler } from "./agentEdgeEvents";
import type { DiffFileEntry, PendingPermissionRequest } from "./agentTypes";
import type { AskUserQuestionRequest } from "./AskUserQuestionCard";
import {
  appendCompactionRecord,
  type CompactionRecord,
  isCompactionMessage,
} from "./edgeEventReducer";
import type { StreamRecoveryErrorInfo } from "./zcodeChatModel";

/**
 * Maps `gitStatus` into DiffFileEntry items while preserving BOTH `staged` and `modified`
 * entries for partially staged files (deduped by `${kind}:${path}`, never swallowing unstaged edits).
 */
export function computeDiffFiles(st: GitStatusInfo | null): DiffFileEntry[] {
  if (!st || !st.isGitRepo) return [];
  const seen = new Set<string>();
  const out: DiffFileEntry[] = [];
  const unwrap = (item: unknown): { path: string; status?: string } | null => {
    if (typeof item === "string" && item.trim()) return { path: item };
    if (item && typeof item === "object" && "path" in item) {
      const rec = item as { path?: unknown; status?: unknown };
      if (typeof rec.path === "string" && rec.path.trim()) {
        return { path: rec.path, status: typeof rec.status === "string" ? rec.status : undefined };
      }
    }
    return null;
  };
  for (const [list, kind, def] of [
    [(st.staged ?? []) as unknown[], "staged", "S"],
    [(st.unstaged ?? []) as unknown[], "modified", "M"],
    [(st.untracked ?? []) as unknown[], "untracked", "U"],
  ] as const) {
    for (const raw of list) {
      const entry = unwrap(raw);
      if (!entry) continue;
      const dedupeKey = `${kind}:${entry.path}`;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        out.push({ path: entry.path, kind, status: entry.status ?? def });
      }
    }
  }
  return out;
}

export interface AgentDiffAndCompactionOpsContext {
  activeConversationId: Signal<string>;
  activeConversation: Accessor<ConversationItem | null>;
  messages: Signal<ChatMessage[]>;
  compacting: Signal<boolean>;
  repoRoot: Signal<string>;
  diffThreadId: Signal<string | null>;
  selectedDiffPath: Signal<string | null>;
  selectedDiffKind: Signal<DiffFileEntry["kind"] | null>;
  diffFiles: Accessor<DiffFileEntry[]>;
  diffPatch: Signal<string>;
  voiceDictationActive: Signal<boolean>;
  activeRunId: Signal<string | null>;
  streaming: Signal<boolean>;
  streamStartedAt: Signal<number | null>;
  effectiveRuntime: Signal<EffectiveRuntimeSnapshot | null>;
  staleConfigEpoch: Signal<number | null>;
  pendingPermissions: Signal<PendingPermissionRequest[]>;
  pendingQuestions: Signal<AskUserQuestionRequest[]>;
  streamError: Signal<StreamRecoveryErrorInfo | null>;
  localTranscripts: Map<string, ChatMessage[]>;
  endedRunIds: Set<string>;
  convIsolation: ConvIsolationRegistry;
  getActiveRunConversationId: () => string | null;
  setActiveRunConversationId: (id: string | null) => void;
  markConvRunning: (convId: string, running: boolean) => void;
  persistLocalMessages: (convId: string, list: ChatMessage[]) => void;
  drainNextQueuedMessage: () => void;
  workspaceOps: {
    loadDiff: (
      threadId?: string | null,
      filePath?: string | null,
      fileKind?: DiffFileEntry["kind"] | null,
    ) => Promise<void>;
    stageFiles: (paths?: string[]) => Promise<void>;
    unstageFiles: (paths?: string[]) => Promise<void>;
    discardFiles: (opts: GitDiscardOptions) => Promise<void>;
    cleanupWorktree: (threadId: string, force?: boolean) => Promise<void>;
    loadLimitsAndFallback: () => Promise<void>;
    dispatchVoiceDictation: (transcript: string) => Promise<string | null>;
    handleVoiceDispatchedEvent: (prompt: string) => void;
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createAgentDiffAndCompactionOps(ctx: AgentDiffAndCompactionOpsContext) {
  let activeSpeechGeneration = 0;
  const isEn = () => resolvedLocale() === "en";

  /**
   * Single unified context compaction entry point (used by both `/compact` and `ContextUsagePopover`).
   * Inserts a local summary divider record and NEVER fabricates a synthetic `used * 0.35` token drop.
   */
  const compactActiveConversation = async (): Promise<CompactionRecord | null> => {
    if (ctx.compacting()) return null;
    const convId = ctx.activeConversationId();
    const regular = ctx.messages().filter((m) => !isCompactionMessage(m));
    if (!convId || regular.length === 0) {
      pushToast({ title: t("agent.context.emptyToast"), severity: "neutral" });
      return null;
    }
    ctx.compacting.set(true);
    try {
      const next = appendCompactionRecord(ctx.messages(), {
        conversationId: convId,
        summary: buildCompactionSummary(regular, isEn()),
        compactedCount: regular.length,
      });
      ctx.messages.set(next.messages);
      ctx.persistLocalMessages(convId, next.messages);
      pushToast({
        title: t("agent.context.localSummaryToast", { count: regular.length }),
        severity: "neutral",
      });
      return next.record;
    } finally {
      ctx.compacting.set(false);
    }
  };

  const compactContext = async (): Promise<void> => {
    await compactActiveConversation();
  };

  const acceptCurrentDiff = async () => {
    const wtId = ctx.diffThreadId();
    if (wtId) {
      await ctx.workspaceOps.loadDiff(wtId, null, null);
      pushToast({
        title: isEn() ? "Worktree diff refreshed" : "已刷新工作树差异",
        severity: "success",
      });
      return;
    }
    const selPath = ctx.selectedDiffPath();
    const selKind = ctx.selectedDiffKind();
    const entries = ctx.diffFiles();
    if (selPath) {
      const hasUnstagedForPath = entries.some(
        (f) => f.path === selPath && f.kind !== "staged",
      );
      if (selKind !== "staged" && hasUnstagedForPath) {
        await ctx.workspaceOps.stageFiles([selPath]);
        pushToast({
          title: isEn() ? `Staged ${selPath}` : `已暂存变更：${selPath}`,
          severity: "success",
        });
        return;
      }
      await ctx.workspaceOps.loadDiff(null, selPath, selKind);
      pushToast({
        title: isEn() ? "Diff refreshed (file already staged)" : "已刷新差异（该文件已暂存）",
        severity: "neutral",
      });
      return;
    }
    const hasUnstagedOrUntracked = entries.some((f) => f.kind !== "staged");
    if (hasUnstagedOrUntracked) {
      await ctx.workspaceOps.stageFiles();
      pushToast({
        title: isEn() ? "Staged all workspace changes" : "已暂存当前工作区全部变更",
        severity: "success",
      });
      return;
    }
    await ctx.workspaceOps.loadDiff();
    pushToast({
      title: isEn() ? "Diff refreshed (changes already staged)" : "已刷新差异（变更均已暂存）",
      severity: "neutral",
    });
  };

  const rejectCurrentDiff = async () => {
    const wtId = ctx.diffThreadId();
    if (wtId) {
      await ctx.workspaceOps.cleanupWorktree(wtId, true);
      await ctx.workspaceOps.loadDiff(null, null, null);
      pushToast({
        title: isEn() ? "Worktree changes discarded" : "已清理该 Worktree 变更",
        severity: "neutral",
      });
      return;
    }
    const root = ctx.repoRoot().trim();
    const selPath = ctx.selectedDiffPath();
    const selKind = ctx.selectedDiffKind();
    const entries = ctx.diffFiles();

    if (selPath) {
      const matched =
        (selKind ? entries.find((f) => f.path === selPath && f.kind === selKind) : null) ??
        entries.find((f) => f.path === selPath && f.kind !== "staged") ??
        entries.find((f) => f.path === selPath);
      if (matched?.kind === "staged" && root) {
        await nativeBridge.gitUnstage(root, [selPath]).catch(() => undefined);
      }
      await ctx.workspaceOps.discardFiles({
        paths: [selPath],
        includeUntracked: matched?.kind === "untracked",
      });
      pushToast({
        title: isEn() ? `Discarded changes in ${selPath}` : `已撤销 ${selPath} 的工作区变更`,
        severity: "neutral",
      });
      return;
    }

    const hasModified = entries.some((f) => f.kind === "modified");
    const hasUntracked = entries.some((f) => f.kind === "untracked");
    const hasStaged = entries.some((f) => f.kind === "staged");
    if (hasStaged && !hasModified && !hasUntracked && root) {
      await nativeBridge.gitUnstage(root).catch(() => undefined);
    }
    await ctx.workspaceOps.discardFiles({
      includeUntracked: hasUntracked && !hasModified && !hasStaged,
    });
    pushToast({
      title: isEn() ? "Workspace changes discarded" : "已撤销当前工作区变更",
      severity: "neutral",
    });
  };

  const emitVoiceTranscript = (text: string) => {
    ctx.workspaceOps.handleVoiceDispatchedEvent(text);
  };

  const toggleVoiceDictation = async () => {
    // Decoupled from `edge-audio` meeting recording: uses native `speechDictation*` exclusively.
    if (ctx.voiceDictationActive()) {
      try {
        const stopped = await nativeBridge.speechDictationStop();
        const finalText = typeof stopped?.transcript === "string" ? stopped.transcript.trim() : "";
        if (finalText) emitVoiceTranscript(finalText);
      } catch {
        await nativeBridge.speechDictationCancel().catch(() => undefined);
      } finally {
        activeSpeechGeneration += 1;
        ctx.voiceDictationActive.set(false);
      }
      return;
    }

    let nativeSpeechReady = false;
    try {
      const speechStatus = await nativeBridge.speechDictationStatus();
      nativeSpeechReady = Boolean(speechStatus?.available);
    } catch {
      nativeSpeechReady = false;
    }

    if (!nativeSpeechReady) {
      pushToast({
        title: t("agent.voiceStartA11y"),
        description: t("agent.voice.unavailable"),
        severity: "warning",
      });
      return;
    }

    try {
      const started = await nativeBridge.speechDictationStart();
      activeSpeechGeneration = started.generation || activeSpeechGeneration + 1;
      ctx.voiceDictationActive.set(true);
    } catch (err) {
      ctx.voiceDictationActive.set(false);
      pushToast({
        title: t("agent.err.micFailed"),
        description: errorMessage(err),
        severity: "danger",
      });
    }
  };

  const handleEdgeEvent = createAgentEdgeEventHandler({
    activeConversationId: ctx.activeConversationId,
    activeConversation: ctx.activeConversation,
    messages: ctx.messages,
    diffPatch: ctx.diffPatch,
    voiceDictationActive: ctx.voiceDictationActive,
    activeRunId: ctx.activeRunId,
    streaming: ctx.streaming,
    streamStartedAt: ctx.streamStartedAt,
    effectiveRuntime: ctx.effectiveRuntime,
    staleConfigEpoch: ctx.staleConfigEpoch,
    pendingPermissions: ctx.pendingPermissions,
    pendingQuestions: ctx.pendingQuestions,
    streamError: ctx.streamError,
    localTranscripts: ctx.localTranscripts,
    endedRunIds: ctx.endedRunIds,
    convIsolation: ctx.convIsolation,
    getActiveSpeechGeneration: () => activeSpeechGeneration,
    getActiveRunConversationId: ctx.getActiveRunConversationId,
    setActiveRunConversationId: ctx.setActiveRunConversationId,
    markConvRunning: ctx.markConvRunning,
    persistLocalMessages: ctx.persistLocalMessages,
    drainNextQueuedMessage: ctx.drainNextQueuedMessage,
    emitVoiceTranscript,
    dispatchVoiceDictation: ctx.workspaceOps.dispatchVoiceDictation,
    handleVoiceDispatchedEvent: ctx.workspaceOps.handleVoiceDispatchedEvent,
    loadLimitsAndFallback: ctx.workspaceOps.loadLimitsAndFallback,
  });

  return {
    compactActiveConversation,
    compactContext,
    acceptCurrentDiff,
    rejectCurrentDiff,
    toggleVoiceDictation,
    handleEdgeEvent,
  };
}

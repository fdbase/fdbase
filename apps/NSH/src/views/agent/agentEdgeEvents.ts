/**
 * Local edge-event dispatcher extracted from `agentDiffAndCompactionOps.ts` (`<= 170L`).
 */
import { type Accessor, batch, type Signal } from "nsh";
import { t } from "../../lib/i18n";
import { pushToast, recordConversationActivity, unregisterActiveLocalRun } from "../../lib/store";
import type {
  ChatMessage,
  ConversationItem,
  EdgeEventEnvelope,
  EffectiveRuntimeSnapshot,
} from "../../lib/types";
import { type ConvIsolationRegistry, shouldIgnoreEdgeEventForRun } from "./agentConvIsolation";
import { applyEdgeEventToMessages } from "./agentEdgeReducer";
import type { PendingPermissionRequest } from "./agentTypes";
import type { AskUserQuestionRequest } from "./AskUserQuestionCard";
import type { StreamRecoveryErrorInfo } from "./zcodeChatModel";

export interface AgentEdgeEventHandlerContext {
  activeConversationId: Signal<string>;
  activeConversation: Accessor<ConversationItem | null>;
  messages: Signal<ChatMessage[]>;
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
  getActiveSpeechGeneration: () => number;
  getActiveRunConversationId: () => string | null;
  setActiveRunConversationId: (id: string | null) => void;
  markConvRunning: (convId: string, running: boolean) => void;
  persistLocalMessages: (convId: string, list: ChatMessage[]) => void;
  drainNextQueuedMessage: () => void;
  emitVoiceTranscript: (text: string) => void;
  dispatchVoiceDictation: (transcript: string) => Promise<string | null>;
  handleVoiceDispatchedEvent: (prompt: string) => void;
  loadLimitsAndFallback: () => Promise<void>;
}

export function createAgentEdgeEventHandler(ctx: AgentEdgeEventHandlerContext) {
  return (ev: EdgeEventEnvelope) => {
    const activeSpeechGen = ctx.getActiveSpeechGeneration();
    if (ev.event_type === "speech_dictation_partial" || ev.event_type === "speech_dictation_final") {
      const evGen = typeof ev.payload?.generation === "number" ? ev.payload.generation : -1;
      if (!ctx.voiceDictationActive() || (activeSpeechGen > 0 && evGen !== activeSpeechGen)) return;
      const text = String(ev.payload?.text ?? "").trim();
      if (text && ev.event_type === "speech_dictation_final") ctx.emitVoiceTranscript(text);
      return;
    }
    if (ev.event_type === "speech_dictation_stopped" || ev.event_type === "speech_dictation_error") {
      const evGen = typeof ev.payload?.generation === "number" ? ev.payload.generation : -1;
      if (activeSpeechGen > 0 && evGen >= 0 && evGen !== activeSpeechGen) return;
      ctx.voiceDictationActive.set(false);
      if (ev.event_type === "speech_dictation_error") {
        const msg = String(ev.payload?.message ?? t("agent.voice.unavailable"));
        pushToast({ title: t("agent.voiceStartA11y"), description: msg, severity: "warning" });
      }
      return;
    }
    if (ev.event_type === "voice_dictation_transcript" || ev.event_type === "asr_transcript") {
      const raw = String(ev.payload?.transcript ?? ev.payload?.text ?? "").trim();
      if (raw) void ctx.dispatchVoiceDictation(raw);
      return;
    }
    if (ev.event_type === "voice_dictation_dispatched") {
      ctx.handleVoiceDispatchedEvent(String(ev.payload?.prompt ?? ev.payload?.transcript ?? "").trim());
      return;
    }
    if (shouldIgnoreEdgeEventForRun(ev, ctx.activeRunId(), ctx.endedRunIds)) return;

    const payloadConvId =
      typeof ev.payload?.conversationId === "string" && ev.payload.conversationId.trim()
        ? ev.payload.conversationId.trim()
        : "";
    const targetConvId = payloadConvId || ctx.getActiveRunConversationId() || ctx.activeConversationId();
    const isActiveConv = !targetConvId || targetConvId === ctx.activeConversationId();
    const baseMessages = isActiveConv ? ctx.messages() : (ctx.localTranscripts.get(targetConvId) ?? []);
    const basePerms = isActiveConv
      ? ctx.pendingPermissions()
      : ctx.convIsolation.get(targetConvId).pendingPermissions;
    const applied = applyEdgeEventToMessages(baseMessages, basePerms, ev, targetConvId);

    batch(() => {
      if (applied.runtimeSnapshot) ctx.effectiveRuntime.set(applied.runtimeSnapshot);
      if (applied.configChangedEpoch !== undefined) {
        const curEpoch = ctx.effectiveRuntime()?.configEpoch ?? 0;
        if (ctx.activeRunId() && applied.configChangedEpoch > curEpoch) {
          ctx.staleConfigEpoch.set(applied.configChangedEpoch);
        }
      }
      if (applied.questionRequest) {
        const qReq = applied.questionRequest;
        if (isActiveConv) {
          ctx.pendingQuestions.update((prev) =>
            prev.some((q) => q.requestId === qReq.requestId) ? prev : [...prev, qReq],
          );
        } else {
          ctx.convIsolation.update(targetConvId, (prev) => ({
            ...prev,
            pendingQuestions: prev.pendingQuestions.some((q) => q.requestId === qReq.requestId)
              ? prev.pendingQuestions
              : [...prev.pendingQuestions, qReq],
          }));
        }
      }
      if (applied.messages !== baseMessages) {
        if (isActiveConv) ctx.messages.set(applied.messages);
        if (targetConvId) ctx.persistLocalMessages(targetConvId, applied.messages);
      }
      if (applied.permissions !== basePerms) {
        if (isActiveConv) ctx.pendingPermissions.set(applied.permissions);
        else {
          ctx.convIsolation.update(targetConvId, (prev) => ({
            ...prev,
            pendingPermissions: applied.permissions,
          }));
        }
      }
      if (applied.diffPatch) ctx.diffPatch.set(applied.diffPatch);
      if (applied.streamError) {
        if (isActiveConv) ctx.streamError.set(applied.streamError);
        else {
          ctx.convIsolation.update(targetConvId, (prev) => ({
            ...prev,
            streamError: applied.streamError!,
          }));
        }
      }
      if (applied.finished) {
        const doneRunId = ctx.activeRunId();
        if (doneRunId) unregisterActiveLocalRun(doneRunId);
        if (isActiveConv) ctx.streaming.set(false);
        ctx.streamStartedAt.set(null);
        ctx.activeRunId.set(null);
        ctx.setActiveRunConversationId(null);
        if (targetConvId) ctx.markConvRunning(targetConvId, false);
      }
    });

    if (applied.finished) {
      if (targetConvId) {
        recordConversationActivity({
          conversationId: targetConvId,
          title: ctx.activeConversation()?.title,
          severity: applied.streamError ? "failed" : "unread",
        });
      }
      ctx.drainNextQueuedMessage();
    }

    if (applied.fallbackNotice) {
      pushToast({
        title: t("agent.fallback.switched", {
          from: applied.fallbackNotice.fromEngine || "primary",
          to: applied.fallbackNotice.toEngine || "fallback",
        }),
        description: applied.fallbackNotice.reason || undefined,
        severity: "warning",
      });
      void ctx.loadLimitsAndFallback();
    } else if (applied.usageUpdated) {
      void ctx.loadLimitsAndFallback();
    }
  };
}

import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from "react";

import { ApiError, api } from "@/api";
import type { ToneModelParams } from "@/components/ui/model-switcher";
import type { ToneMentionChip, TonePromptAttachment } from "@/components/ui/prompt-composer";
import { toneToast } from "@/components/ui/toaster";
import {
  type DesktopDiscoveredCliAgent,
  type DesktopLocalRunEvent,
  getDesktopBridge,
} from "@/lib/desktop-bridge";
import { formatHumanError } from "@/lib/human-error";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import type { AgentApprovalMode, MessageView, RoomOrchestrationMode, TaskMode } from "@/types";

import type {
  ActiveChat,
  ActiveLocalRunState,
  BackendKind,
  HubRetryIntent,
  PrimaryRoomMode,
} from "./hub-types";
import { normalizeConversationMessage, sessionToActiveChat } from "./hub-utils";

export interface UseHubSubmitOptions {
  activeChat: ActiveChat | null;
  setActiveChat: Dispatch<SetStateAction<ActiveChat | null>>;
  backendKind: BackendKind;
  setBackendKind: Dispatch<SetStateAction<BackendKind>>;
  selectedSpaceId: string | undefined;
  selectedSpaceSlug: string;
  activeProjectId: string | null;
  taskMode: TaskMode;
  prompt: string;
  setPrompt: Dispatch<SetStateAction<string>>;
  submitting: boolean;
  setSubmitting: Dispatch<SetStateAction<boolean>>;
  setError: Dispatch<SetStateAction<string | null>>;
  setRetryIntent: Dispatch<SetStateAction<HubRetryIntent | null>>;
  selectedMentions: Array<ToneMentionChip & { uri: string }>;
  setSelectedMentions: Dispatch<SetStateAction<Array<ToneMentionChip & { uri: string }>>>;
  composerAttachments: Array<TonePromptAttachment & { uri: string }>;
  setComposerAttachments: Dispatch<SetStateAction<Array<TonePromptAttachment & { uri: string }>>>;
  disabledContextIds: ReadonlySet<string>;
  setContextPickerOpen: Dispatch<SetStateAction<boolean>>;
  activeModelValue: string;
  modelExplicitlySelected: boolean;
  modelParams: ToneModelParams;
  selectedAgentProfileId: string;
  approvalMode: AgentApprovalMode;
  isMultiAiRoomTurn: boolean;
  roomMode: PrimaryRoomMode;
  selectedAgentSlugs: string[];
  inDesktop: boolean;
  execTarget: string;
  selectedWorkDir: string;
  desktopNodeSlug: string | null;
  desktopHarnesses: DesktopDiscoveredCliAgent[];
  activeLocalRunRef: MutableRefObject<ActiveLocalRunState | null>;
  mainOwnsLocalSync: boolean;
  setPendingLocalPermission: Dispatch<SetStateAction<DesktopLocalRunEvent | null>>;
  flushLocalRunSync: (
    run: ActiveLocalRunState,
    phase: "checkpoint" | "final",
    status: "running" | "completed" | "failed" | "aborted",
    errText?: string,
  ) => Promise<void>;
  attachEventStream: (chatId: string, kind: BackendKind, afterSeq: number) => void;
  loadChatList: () => Promise<void>;
  onActiveConversationChange?: (convId: string | null) => void;
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
}

export function useHubSubmit({
  activeChat,
  setActiveChat,
  backendKind,
  setBackendKind,
  selectedSpaceId,
  selectedSpaceSlug,
  activeProjectId,
  taskMode,
  prompt,
  setPrompt,
  submitting,
  setSubmitting,
  setError,
  setRetryIntent,
  selectedMentions,
  setSelectedMentions,
  composerAttachments,
  setComposerAttachments,
  disabledContextIds,
  setContextPickerOpen,
  activeModelValue,
  modelExplicitlySelected,
  modelParams,
  selectedAgentProfileId,
  approvalMode,
  isMultiAiRoomTurn,
  roomMode,
  selectedAgentSlugs,
  inDesktop,
  execTarget,
  selectedWorkDir,
  desktopNodeSlug,
  desktopHarnesses,
  activeLocalRunRef,
  mainOwnsLocalSync,
  setPendingLocalPermission,
  flushLocalRunSync,
  attachEventStream,
  loadChatList,
  onActiveConversationChange,
  t,
}: UseHubSubmitOptions) {
  const handleSubmit = useCallback(
    async (overrideText?: string) => {
      const baseText = (overrideText ?? prompt).trim();
      const skillPrefixes = overrideText
        ? []
        : selectedMentions
            .filter((m) => m.kind === "skill" && !disabledContextIds.has(`mention:${m.id}`))
            .map((m) => (m.label.startsWith("/") ? m.label : `/${m.label}`))
            .filter((cmd) => !baseText.includes(cmd));
      const attachedUris = overrideText
        ? []
        : Array.from(
            new Set([
              ...selectedMentions
                .filter((m) => m.kind !== "skill" && !disabledContextIds.has(`mention:${m.id}`))
                .map((m) => m.uri),
              ...composerAttachments
                .filter((a) => !disabledContextIds.has(`att:${a.id}`))
                .map((a) => a.uri),
            ]),
          ).filter((uri) => uri && !baseText.includes(uri));
      const text = [...skillPrefixes, baseText, ...attachedUris].filter(Boolean).join("\n").trim();
      if (!text || submitting) return;
      setSubmitting(true);
      setError(null);
      setRetryIntent(null);
      let optimisticId: string | null = null;
      let targetChatId: string | null = null;
      const effectiveModelAlias =
        activeModelValue && (activeModelValue !== "default" || modelExplicitlySelected)
          ? activeModelValue
          : undefined;
      const effectiveAgentProfileId =
        !isMultiAiRoomTurn && selectedAgentProfileId ? selectedAgentProfileId : undefined;
      const effectiveTemperature =
        typeof modelParams.temperature === "number" && modelParams.temperature !== 0.7
          ? modelParams.temperature
          : undefined;
      const effectiveReasoningEffort = modelParams.reasoning ? "high" : undefined;

      try {
        let target = activeChat;
        if (!target || target.spaceSlug !== selectedSpaceSlug) {
          if (backendKind === "conversations") {
            try {
              const created = await api.createConversation({
                space_id: selectedSpaceId,
                space_slug: selectedSpaceSlug,
                project_id: activeProjectId || undefined,
                title: text.slice(0, 48),
                kind: isMultiAiRoomTurn ? "room" : "dm",
                mode: isMultiAiRoomTurn ? roomMode : "direct",
              });
              target = {
                id: created.id,
                backend: "conversations",
                spaceSlug: created.space_slug || selectedSpaceSlug,
                projectId: created.project_id || activeProjectId || undefined,
                title: created.title || text.slice(0, 48),
                mode: taskMode,
                status: created.status || "active",
                lastSeq: created.last_seq ?? 0,
                messages: [],
                isRoom: isMultiAiRoomTurn,
              };
              setActiveChat(target);
              onActiveConversationChange?.(target.id);
              attachEventStream(target.id, "conversations", target.lastSeq);
            } catch (err) {
              if (err instanceof ApiError && err.status === 404) {
                setBackendKind("sessions");
                const created = await api.createSession({
                  space_slug: selectedSpaceSlug,
                  mode: taskMode,
                  model_pattern: effectiveModelAlias,
                });
                target = sessionToActiveChat(created);
                setActiveChat(target);
                onActiveConversationChange?.(target.id);
                attachEventStream(target.id, "sessions", 0);
              } else {
                throw err;
              }
            }
          } else {
            const created = await api.createSession({
              space_slug: selectedSpaceSlug,
              mode: taskMode,
              model_pattern: effectiveModelAlias,
            });
            target = sessionToActiveChat(created);
            setActiveChat(target);
            onActiveConversationChange?.(target.id);
            attachEventStream(target.id, "sessions", 0);
          }
        }

        targetChatId = target.id;
        if (!overrideText) {
          setPrompt("");
          setSelectedMentions([]);
          setComposerAttachments([]);
        }
        setContextPickerOpen(false);

        if (target.backend === "conversations" && isMultiAiRoomTurn) {
          optimisticId = `local-${Date.now()}`;
          const localMsgId = optimisticId;
          setActiveChat((prev) =>
            prev && prev.id === target.id
              ? {
                  ...prev,
                  status: "running",
                  messages: [
                    ...prev.messages,
                    {
                      id: localMsgId,
                      role: "user",
                      content: text,
                      status: "done",
                      created_at: new Date().toISOString(),
                    },
                  ],
                }
              : prev,
          );
          const prevSeq = target.lastSeq ?? 0;
          const turnRes = await api.runConversationRoomTurn(target.id, {
            content: text,
            mode: roomMode as RoomOrchestrationMode,
            mentions: selectedAgentSlugs,
          });
          const refreshed = await api.listConversationMessages(target.id, prevSeq).catch(() => []);
          const normalized = refreshed.map(normalizeConversationMessage);
          const inlineReplies: MessageView[] = (turnRes.replies ?? []).map((rep, idx) => ({
            id: `room-reply-${Date.now()}-${idx}`,
            role: "assistant",
            sender_name: rep.agent_name || rep.agent_slug,
            content: rep.content ?? "",
            status: rep.error ? "error" : "done",
            error: rep.error,
            created_at: new Date().toISOString(),
          }));

          setActiveChat((prev) => {
            if (!prev || prev.id !== target.id) return prev;
            const out = prev.messages.filter((m) => m.id !== localMsgId);
            const byId = new Map<string, number>();
            const bySeq = new Map<number, number>();
            out.forEach((m, i) => {
              byId.set(m.id, i);
              if (typeof m.seq === "number" && m.seq > 0) bySeq.set(m.seq, i);
            });
            for (const m of normalized) {
              const idx =
                byId.get(m.id) ??
                (typeof m.seq === "number" && m.seq > 0 ? bySeq.get(m.seq) : undefined);
              if (idx !== undefined) out[idx] = m;
              else {
                const nextIdx = out.length;
                out.push(m);
                byId.set(m.id, nextIdx);
                if (typeof m.seq === "number" && m.seq > 0) bySeq.set(m.seq, nextIdx);
              }
            }
            const nextMessages = normalized.length > 0 ? out : [...prev.messages, ...inlineReplies];
            const maxSeq = normalized.reduce((acc, m) => Math.max(acc, m.seq ?? 0), prev.lastSeq);
            return { ...prev, status: "idle", lastSeq: maxSeq, messages: nextMessages };
          });

          if (turnRes.circuit_tripped) {
            toneToast.info(t("hub.room.circuitTripped"));
          } else {
            toneToast.success(
              t("hub.room.turnDoneToast", {
                count: turnRes.replies?.length || selectedAgentSlugs.length,
              }),
            );
          }
        } else if (
          target.backend === "conversations" &&
          inDesktop &&
          execTarget.startsWith("local:")
        ) {
          const bridge = getDesktopBridge();
          const activeLocal = activeLocalRunRef.current;
          if (
            activeLocal &&
            !activeLocal.settled &&
            activeLocal.conversationId === target.id &&
            bridge &&
            typeof bridge.steerLocalRun === "function"
          ) {
            try {
              await api.sendConversationMessage(target.id, {
                content: text,
                mode: taskMode,
                streaming_behavior: "steer",
                engine: activeLocal.engine,
                execution_locality: "desktop_local",
                billing_mode: activeLocal.billingMode,
                work_dir: selectedWorkDir || undefined,
                compute_node_slug: desktopNodeSlug || undefined,
              });
            } catch {
              // Proceed with local steer even if server steer persist returns conflict/offline.
            }
            await bridge.steerLocalRun(activeLocal.runId, text);
            setActiveChat((prev) =>
              prev && prev.id === target.id
                ? {
                    ...prev,
                    messages: [
                      ...prev.messages,
                      {
                        id: `local-steer-${Date.now()}`,
                        role: "user",
                        content: text,
                        status: "done",
                        created_at: new Date().toISOString(),
                      },
                    ],
                  }
                : prev,
            );
            toneToast.info(t("hub.exec.steeredToast"));
          } else {
            const engineId = execTarget.slice("local:".length);
            const selectedHarness = desktopHarnesses.find((h) => h.id === engineId);
            const isByokOnly = Boolean(selectedHarness?.capabilities.includes("byok_api_key_only"));
            const billingMode = isByokOnly ? "byok_api" : "byos_subscription";
            const desktopBillingMode = isByokOnly ? "byok" : "byos_local";
            optimisticId = `local-${Date.now()}`;
            const localMsgId = optimisticId;
            setActiveChat((prev) =>
              prev && prev.id === target.id
                ? {
                    ...prev,
                    status: "running",
                    messages: [
                      ...prev.messages,
                      {
                        id: localMsgId,
                        role: "user",
                        content: text,
                        status: "done",
                        created_at: new Date().toISOString(),
                      },
                    ],
                  }
                : prev,
            );

            const sendRes = await api.sendConversationMessage(target.id, {
              content: text,
              mode: taskMode,
              model_alias: effectiveModelAlias,
              engine: engineId,
              execution_locality: "desktop_local",
              billing_mode: billingMode,
              work_dir: selectedWorkDir || undefined,
              compute_node_slug: desktopNodeSlug || undefined,
            });
            const runId = sendRes?.run?.id || `local-run-${Date.now()}`;
            const leaseEpoch =
              typeof sendRes?.run?.runner_meta?.lease_epoch === "number"
                ? sendRes.run.runner_meta.lease_epoch
                : 1;
            const externalMessageId = `local-msg-${runId}`;
            const localRun: ActiveLocalRunState = {
              runId,
              conversationId: target.id,
              engine: engineId,
              billingMode,
              leaseEpoch,
              externalMessageId,
              contentMd: "",
              thinking: "",
              toolCalls: [],
              lastCheckpointAt: Date.now(),
              lastCheckpointLen: 0,
              settled: false,
            };
            activeLocalRunRef.current = localRun;
            setActiveChat((prev) =>
              prev && prev.id === target.id
                ? {
                    ...prev,
                    status: "running",
                    messages: [
                      ...prev.messages,
                      {
                        id: externalMessageId,
                        role: "assistant",
                        content: "",
                        status: "streaming",
                        created_at: new Date().toISOString(),
                      },
                    ],
                  }
                : prev,
            );

            if (!bridge || typeof bridge.startLocalRun !== "function") {
              localRun.settled = true;
              activeLocalRunRef.current = null;
              throw new Error("Desktop local runner bridge unavailable");
            }
            try {
              const started = await bridge.startLocalRun({
                runId,
                conversationId: target.id,
                engine: engineId,
                prompt: text,
                cwd: selectedWorkDir || undefined,
                billingMode: desktopBillingMode,
                leaseEpoch,
                externalMessageId,
              });
              if (started?.externalSessionId) {
                localRun.externalSessionId = started.externalSessionId;
              }
            } catch (startErr) {
              localRun.settled = true;
              if (activeLocalRunRef.current?.runId === runId) activeLocalRunRef.current = null;
              const errMsg = formatHumanError(startErr, t, "hub.sendFailed").message;
              void flushLocalRunSync(localRun, "final", "failed", errMsg);
              throw startErr;
            }
          }
        } else if (target.backend === "conversations") {
          optimisticId = `local-${Date.now()}`;
          const localMsgId = optimisticId;
          setActiveChat((prev) =>
            prev && prev.id === target.id
              ? {
                  ...prev,
                  status: "running",
                  messages: [
                    ...prev.messages,
                    {
                      id: localMsgId,
                      role: "user",
                      content: text,
                      status: "done",
                      created_at: new Date().toISOString(),
                    },
                  ],
                }
              : prev,
          );
          const prevSeq = target.lastSeq ?? 0;
          const sendRes = await api.sendConversationMessage(target.id, {
            content: text,
            mode: taskMode,
            model_alias: effectiveModelAlias,
            agent_profile_id: effectiveAgentProfileId,
            approval_mode: approvalMode,
            temperature: effectiveTemperature,
            reasoning_effort: effectiveReasoningEffort,
            streaming_behavior: target.status === "running" ? "steer" : undefined,
          });
          const runManifest = sendRes?.run?.context_manifest;
          const refreshed = await api.listConversationMessages(target.id, prevSeq);
          const normalized = refreshed.map(normalizeConversationMessage);
          setActiveChat((prev) => {
            if (!prev || prev.id !== target.id) return prev;
            const maxSeq = normalized.reduce((acc, m) => Math.max(acc, m.seq ?? 0), prev.lastSeq);
            const lastNormalized = normalized[normalized.length - 1];
            const runStatus = (sendRes?.run?.status ?? sendRes?.status ?? "").toLowerCase();
            const alreadySettled =
              runStatus === "completed" ||
              runStatus === "done" ||
              runStatus === "idle" ||
              runStatus === "failed" ||
              runStatus === "aborted" ||
              (lastNormalized?.role === "assistant" &&
                lastNormalized.status !== "streaming" &&
                lastNormalized.content.trim().length > 0);
            const inFlightAssistant = alreadySettled
              ? undefined
              : prev.messages.find((m) => m.role === "assistant" && m.status === "streaming");
            let merged = prev.messages;
            if (normalized.length > 0) {
              const out = prev.messages.filter((m) => m.id !== localMsgId);
              const byId = new Map<string, number>();
              const bySeq = new Map<number, number>();
              out.forEach((m, i) => {
                byId.set(m.id, i);
                if (typeof m.seq === "number" && m.seq > 0) bySeq.set(m.seq, i);
              });
              for (const m of normalized) {
                const idx =
                  byId.get(m.id) ??
                  (typeof m.seq === "number" && m.seq > 0 ? bySeq.get(m.seq) : undefined);
                if (idx !== undefined) out[idx] = m;
                else {
                  const nextIdx = out.length;
                  out.push(m);
                  byId.set(m.id, nextIdx);
                  if (typeof m.seq === "number" && m.seq > 0) bySeq.set(m.seq, nextIdx);
                }
              }
              merged =
                inFlightAssistant && !out.some((m) => m.id === inFlightAssistant.id)
                  ? [...out, inFlightAssistant]
                  : out;
            }
            if (runManifest && merged.length > 0) {
              merged = merged.map((m, idx) =>
                idx === merged.length - 1 && m.role === "assistant" && !m.contextManifest
                  ? { ...m, contextManifest: runManifest }
                  : m,
              );
            }
            return {
              ...prev,
              status: alreadySettled ? (runStatus === "failed" ? "error" : "idle") : prev.status,
              lastSeq: maxSeq,
              latestManifest: runManifest ?? prev.latestManifest,
              messages: merged,
            };
          });
        } else {
          const updated = await api.sendMessage(
            target.id,
            text,
            target.status === "running" ? "steer" : undefined,
          );
          setActiveChat(sessionToActiveChat(updated));
        }

        void loadChatList();
      } catch (err) {
        if (!overrideText) setPrompt((prev) => (prev.trim() ? prev : text));
        if (targetChatId) {
          setActiveChat((prev) =>
            prev && prev.id === targetChatId
              ? {
                  ...prev,
                  status: "error",
                  messages: optimisticId
                    ? prev.messages.filter((m) => m.id !== optimisticId)
                    : prev.messages,
                }
              : prev,
          );
        }
        setError(formatHumanError(err, t, "hub.sendFailed").message);
        setRetryIntent({ kind: "submit", text });
      } finally {
        setSubmitting(false);
      }
    },
    [
      activeChat,
      activeLocalRunRef,
      activeModelValue,
      activeProjectId,
      approvalMode,
      attachEventStream,
      backendKind,
      composerAttachments,
      desktopHarnesses,
      desktopNodeSlug,
      disabledContextIds,
      execTarget,
      flushLocalRunSync,
      inDesktop,
      isMultiAiRoomTurn,
      loadChatList,
      modelExplicitlySelected,
      modelParams.reasoning,
      modelParams.temperature,
      onActiveConversationChange,
      prompt,
      roomMode,
      selectedAgentProfileId,
      selectedAgentSlugs,
      selectedMentions,
      selectedSpaceId,
      selectedSpaceSlug,
      selectedWorkDir,
      setActiveChat,
      setBackendKind,
      setComposerAttachments,
      setContextPickerOpen,
      setError,
      setPrompt,
      setRetryIntent,
      setSelectedMentions,
      setSubmitting,
      submitting,
      t,
      taskMode,
    ],
  );

  const handleAbort = useCallback(async () => {
    if (!activeChat) return;
    try {
      const localRun = activeLocalRunRef.current;
      if (localRun && !localRun.settled && localRun.conversationId === activeChat.id) {
        localRun.settled = true;
        activeLocalRunRef.current = null;
        setPendingLocalPermission((prev) => (prev?.runId === localRun.runId ? null : prev));
        const bridge = getDesktopBridge();
        if (bridge && typeof bridge.cancelLocalRun === "function") {
          await bridge.cancelLocalRun(localRun.runId);
        }
        setActiveChat((prev) =>
          prev && prev.id === activeChat.id
            ? {
                ...prev,
                status: "aborted",
                messages: prev.messages.map((m) =>
                  m.id === localRun.externalMessageId ? { ...m, status: "aborted" } : m,
                ),
              }
            : prev,
        );
        if (!mainOwnsLocalSync) void flushLocalRunSync(localRun, "final", "aborted");
        toneToast.info(t("hub.abortedToast"));
        return;
      }
      if (activeChat.backend === "conversations" && (activeChat.isRoom || isMultiAiRoomTurn)) {
        await api.stopRoomTurn(activeChat.id);
        setActiveChat((prev) =>
          prev && prev.id === activeChat.id ? { ...prev, status: "aborted" } : prev,
        );
        toneToast.info(t("hub.room.stoppedToast"));
      } else if (activeChat.backend === "conversations") {
        await api.abortConversation(activeChat.id);
        toneToast.info(t("hub.abortedToast"));
      } else {
        await api.abortSession(activeChat.id);
        toneToast.info(t("hub.abortedToast"));
      }
    } catch (err) {
      setError(formatHumanError(err, t, "hub.abortFailed").message);
    }
  }, [
    activeChat,
    activeLocalRunRef,
    flushLocalRunSync,
    isMultiAiRoomTurn,
    mainOwnsLocalSync,
    setActiveChat,
    setError,
    setPendingLocalPermission,
    t,
  ]);

  const handleRegenerateFromIndex = useCallback(
    (assistantIdx: number) => {
      if (!activeChat || submitting) return;
      for (let i = assistantIdx - 1; i >= 0; i -= 1) {
        const m = activeChat.messages[i];
        if (m.role === "user" && m.content.trim()) {
          void handleSubmit(m.content);
          return;
        }
      }
    },
    [activeChat, handleSubmit, submitting],
  );

  return { handleSubmit, handleAbort, handleRegenerateFromIndex };
}

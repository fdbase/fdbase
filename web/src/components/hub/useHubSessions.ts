import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react";

import { ApiError, api, isAbortError } from "@/api";
import { hubStreamingStore } from "@/components/hub/streaming-store";
import { toneToast } from "@/components/ui/toaster";
import {
  type DesktopDiscoveredCliAgent,
  type DesktopLocalRunEvent,
  type DesktopLocalRunSyncStatus,
  type DesktopPermissionDecision,
  getDesktopBridge,
  hasDesktopMethod,
  isFDBaseDesktop,
  shouldSkipMirroredLocalSseEvent,
} from "@/lib/desktop-bridge";
import { formatHumanError } from "@/lib/human-error";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import { type LeaderStreamState, openLeaderEventStream } from "@/lib/sse-leader";
import type { ConversationRecord, MessageView, RunContextManifest, ToolCallView } from "@/types";

import {
  STREAM_EVENTS,
  type ActiveChat,
  type ActiveLocalRunState,
  type BackendKind,
  type ChatListItem,
  type HubRetryIntent,
} from "./hub-types";
import {
  applyStreamEvent,
  conversationToListItem,
  normalizeConversationMessage,
  normalizeTaskMode,
  preserveStreamedMetaOnSnapshot,
  sessionToActiveChat,
} from "./hub-utils";

export interface UseHubSessionsOptions {
  selectedSpaceId: string | undefined;
  selectedSpaceSlug: string;
  initialConversationId?: string | null;
  onInitialConversationHandled?: () => void;
  onActiveConversationChange?: (convId: string | null) => void;
  onSelectSpace: (slug: string) => void;
  onAuthRevoked?: () => void;
  tRef: MutableRefObject<(key: TranslationKey, vars?: Record<string, string | number>) => string>;
  setActiveProjectId: Dispatch<SetStateAction<string | null>>;
  setError: Dispatch<SetStateAction<string | null>>;
  setRetryIntent: Dispatch<SetStateAction<HubRetryIntent | null>>;
  setMobileInboxOpen: Dispatch<SetStateAction<boolean>>;
  setMobileStage: Dispatch<SetStateAction<"list" | "chat">>;
  setThreadSearchQuery: Dispatch<SetStateAction<string>>;
}

export function useHubSessions({
  selectedSpaceId,
  selectedSpaceSlug,
  initialConversationId,
  onInitialConversationHandled,
  onActiveConversationChange,
  onSelectSpace,
  onAuthRevoked,
  tRef,
  setActiveProjectId,
  setError,
  setRetryIntent,
  setMobileInboxOpen,
  setMobileStage,
  setThreadSearchQuery,
}: UseHubSessionsOptions) {
  const [backendKind, setBackendKind] = useState<BackendKind>("conversations");
  const [chatList, setChatList] = useState<ChatListItem[]>([]);
  const [loadedSpaceKey, setLoadedSpaceKey] = useState<string | null>(null);
  const [activeChat, setActiveChat] = useState<ActiveChat | null>(null);
  const [streamState, setStreamState] = useState<LeaderStreamState>("open");

  const closeStreamRef = useRef<(() => void) | null>(null);
  const streamingTailPlaceholderChatRef = useRef<string | null>(null);
  const thinkingStartedAtRef = useRef<Map<string, number>>(new Map());

  // Desktop local harness discovery & sync
  const inDesktop = isFDBaseDesktop();
  const [desktopHarnesses, setDesktopHarnesses] = useState<DesktopDiscoveredCliAgent[]>([]);
  const [desktopAllowedRoots, setDesktopAllowedRoots] = useState<string[]>([]);
  const [desktopNodeSlug, setDesktopNodeSlug] = useState<string | null>(null);
  const [execTarget, setExecTarget] = useState<string>("cloud");
  const [selectedWorkDir, setSelectedWorkDir] = useState<string>("");
  const [execPickerOpen, setExecPickerOpen] = useState(false);
  const [pendingLocalPermission, setPendingLocalPermission] = useState<DesktopLocalRunEvent | null>(
    null,
  );
  const [respondingPermission, setRespondingPermission] = useState(false);
  const [localSyncStatus, setLocalSyncStatus] = useState<DesktopLocalRunSyncStatus | null>(null);
  const activeLocalRunRef = useRef<ActiveLocalRunState | null>(null);
  const mainOwnsLocalSync = hasDesktopMethod("onLocalRunSyncStatus");

  const currentSpaceKey = `${selectedSpaceId ?? ""}:${selectedSpaceSlug}`;
  const loadingList = loadedSpaceKey !== currentSpaceKey;

  const loadChatList = useCallback(async () => {
    try {
      const convs = await api.listConversations({
        spaceId: selectedSpaceId,
        spaceSlug: selectedSpaceSlug,
      });
      setBackendKind("conversations");
      setChatList(convs.map((c) => conversationToListItem(c, selectedSpaceSlug)));
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        try {
          const res = await api.listSessions(selectedSpaceSlug);
          setBackendKind("sessions");
          setChatList(
            (res.items ?? []).map((s) => ({
              id: s.id,
              backend: "sessions",
              spaceSlug: s.space_slug,
              title: s.title,
              mode: normalizeTaskMode(s.mode),
              status: s.status,
              lastSeq: s.last_seq ?? 0,
              sourceKind: "internal",
              isRoom: false,
              updatedAt: s.updated_at || s.created_at,
            })),
          );
        } catch {
          // Offline fallback handled cleanly.
        }
      }
    }
  }, [selectedSpaceId, selectedSpaceSlug]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const key = `${selectedSpaceId ?? ""}:${selectedSpaceSlug}`;
    const run = async () => {
      try {
        const convs = await api.listConversations({
          spaceId: selectedSpaceId,
          spaceSlug: selectedSpaceSlug,
          signal: controller.signal,
        });
        if (!active) return;
        setBackendKind("conversations");
        setChatList(convs.map((c) => conversationToListItem(c, selectedSpaceSlug)));
      } catch (err) {
        if (!active || isAbortError(err)) return;
        if (err instanceof ApiError && err.status === 404) {
          try {
            const res = await api.listSessions(selectedSpaceSlug, { signal: controller.signal });
            if (!active) return;
            setBackendKind("sessions");
            setChatList(
              (res.items ?? []).map((s) => ({
                id: s.id,
                backend: "sessions",
                spaceSlug: s.space_slug,
                title: s.title,
                mode: normalizeTaskMode(s.mode),
                status: s.status,
                lastSeq: s.last_seq ?? 0,
                sourceKind: "internal",
                isRoom: false,
                updatedAt: s.updated_at || s.created_at,
              })),
            );
          } catch {
            // Offline fallback handled cleanly.
          }
        } else {
          setError(formatHumanError(err, tRef.current, "hub.loadConvFailed").message);
          setRetryIntent({ kind: "list" });
        }
      } finally {
        if (active) setLoadedSpaceKey(key);
      }
    };
    void run();
    return () => {
      active = false;
      controller.abort();
    };
  }, [selectedSpaceId, selectedSpaceSlug, setError, setRetryIntent, tRef]);

  const flushPendingDeltas = useCallback((targetChatId?: string) => {
    const chatId = targetChatId || hubStreamingStore.getSnapshot().chatId;
    if (!chatId) return;
    const flushed = hubStreamingStore.flushForCommit(chatId);
    if (!flushed) return;
    setActiveChat((prev) => {
      if (!prev || prev.id !== chatId) return prev;
      let msgs = prev.messages;
      if (flushed.thinking) {
        msgs = applyStreamEvent(
          msgs,
          "thinking_delta",
          { delta: flushed.thinking },
          thinkingStartedAtRef.current,
        );
      }
      if (flushed.content) {
        msgs = applyStreamEvent(
          msgs,
          "text_delta",
          { delta: flushed.content },
          thinkingStartedAtRef.current,
        );
      }
      const nextSeq = Math.max(prev.lastSeq, flushed.lastSeq);
      if (msgs === prev.messages && nextSeq === prev.lastSeq) return prev;
      return {
        ...prev,
        lastSeq: nextSeq,
        messages: msgs,
      };
    });
  }, []);

  const attachEventStream = useCallback(
    (chatId: string, kind: BackendKind, afterSeq: number) => {
      flushPendingDeltas();
      hubStreamingStore.reset();
      streamingTailPlaceholderChatRef.current = null;
      closeStreamRef.current?.();
      setStreamState("connecting");
      const basePath =
        kind === "conversations"
          ? `/api/v1/conversations/${encodeURIComponent(chatId)}/events`
          : `/api/v1/sessions/${encodeURIComponent(chatId)}/events`;
      const buildUrl = (seq: number) => `${basePath}?after_seq=${seq}`;

      const syncSnapshot = async () => {
        try {
          if (kind === "conversations") {
            const msgs = await api.listConversationMessages(chatId);
            const normalized = msgs.map(normalizeConversationMessage);
            setActiveChat((prev) => {
              if (!prev || prev.id !== chatId) return prev;
              const merged = preserveStreamedMetaOnSnapshot(prev.messages, normalized);
              const maxSeq = merged.reduce((acc, m) => Math.max(acc, m.seq ?? 0), prev.lastSeq);
              return { ...prev, lastSeq: maxSeq, messages: merged };
            });
          } else {
            const latest = await api.getSession(chatId);
            setActiveChat(sessionToActiveChat(latest));
          }
          void loadChatList();
        } catch {
          // Ignore transient refresh error.
        }
      };

      const syncListStatus = (nextStatus: string) => {
        setChatList((prev) =>
          prev.map((item) =>
            item.id === chatId
              ? { ...item, status: nextStatus, updatedAt: new Date().toISOString() }
              : item,
          ),
        );
      };

      closeStreamRef.current = openLeaderEventStream({
        channelKey: `${kind}:${chatId}`,
        url: buildUrl(afterSeq),
        initialSeq: afterSeq,
        getUrl: buildUrl,
        events: STREAM_EVENTS,
        onAuthRevoked,
        onStateChange: (nextState) => {
          setStreamState(nextState);
        },
        onReconnect: () => {
          void syncSnapshot();
        },
        onEvent: (eventName, rawData) => {
          try {
            const parsed = JSON.parse(rawData) as Record<string, unknown>;
            const envType = typeof parsed.type === "string" ? parsed.type : eventName;
            const envData =
              parsed.data && typeof parsed.data === "object"
                ? (parsed.data as Record<string, unknown>)
                : parsed;
            const envSeq = typeof parsed.seq === "number" ? parsed.seq : 0;

            if (
              shouldSkipMirroredLocalSseEvent(activeLocalRunRef.current, chatId, envType, envData)
            ) {
              if (envSeq > 0) {
                setActiveChat((prev) =>
                  prev && prev.id === chatId
                    ? { ...prev, lastSeq: Math.max(prev.lastSeq, envSeq) }
                    : prev,
                );
              }
              return;
            }

            const isHighFreqDelta =
              envType === "text_delta" || envType === "delta" || envType === "thinking_delta";
            if (isHighFreqDelta) {
              const deltaText = String(envData.delta ?? envData.text ?? "");
              if (deltaText) {
                // O(1) streaming path: push deltas only to hubStreamingStore (0 HubView root re-renders)
                if (streamingTailPlaceholderChatRef.current !== chatId) {
                  streamingTailPlaceholderChatRef.current = chatId;
                  setActiveChat((prev) => {
                    if (!prev || prev.id !== chatId) return prev;
                    const last = prev.messages[prev.messages.length - 1];
                    if (last && last.role === "assistant" && last.status === "streaming") {
                      return prev;
                    }
                    const placeholder: MessageView = {
                      id: `stream-${Date.now()}`,
                      role: "assistant",
                      content: "",
                      status: "streaming",
                      created_at: new Date().toISOString(),
                    };
                    return {
                      ...prev,
                      status: "running",
                      messages: [...prev.messages, placeholder],
                    };
                  });
                }
                if (envType === "thinking_delta") {
                  hubStreamingStore.pushThinkingDelta(chatId, deltaText, envSeq);
                } else {
                  hubStreamingStore.pushTextDelta(chatId, deltaText, envSeq);
                }
              }
              return;
            }

            flushPendingDeltas(chatId);
            streamingTailPlaceholderChatRef.current = null;

            let resolvedStatusForList: string | null = null;
            setActiveChat((prev) => {
              if (!prev || prev.id !== chatId) return prev;
              if (envSeq > 0 && envSeq <= prev.lastSeq) return prev;
              const nextMsgs = applyStreamEvent(
                prev.messages,
                envType,
                envData,
                thinkingStartedAtRef.current,
              );
              let nextStatus = prev.status;
              let nextLatestManifest = prev.latestManifest;
              const payloadManifest =
                envData.context_manifest && typeof envData.context_manifest === "object"
                  ? (envData.context_manifest as RunContextManifest)
                  : undefined;
              if (payloadManifest) {
                nextLatestManifest = payloadManifest;
              }
              if (
                envType === "agent_settled" ||
                envType === "run.completed" ||
                envType === "run_completed"
              ) {
                nextStatus = "idle";
              } else if (envType === "run.started" || envType === "run_started") {
                nextStatus = "running";
              } else if (
                envType === "run.aborted" ||
                envType === "run_aborted" ||
                envType === "kill_switch"
              ) {
                nextStatus = "aborted";
              } else if (
                envType === "error" ||
                envType === "run.failed" ||
                envType === "run_failed"
              ) {
                nextStatus = "error";
              } else if (
                (envType === "session_status" ||
                  envType === "run_status" ||
                  envType === "status") &&
                typeof envData.status === "string"
              ) {
                nextStatus = envData.status;
              }
              if (nextStatus !== prev.status) {
                resolvedStatusForList = nextStatus;
              }
              return {
                ...prev,
                lastSeq: Math.max(prev.lastSeq, envSeq),
                status: nextStatus,
                latestManifest: nextLatestManifest,
                messages: nextMsgs,
              };
            });

            if (envType === "context_compacted") {
              toneToast.info(
                tRef.current("hub.compact.successToast", {
                  before: Number(envData.estimated_tokens_before ?? 0),
                  after: Number(envData.estimated_tokens_after ?? 0),
                }),
              );
            }

            if (resolvedStatusForList) {
              syncListStatus(resolvedStatusForList);
            }

            if (
              envType === "agent_settled" ||
              envType === "run.completed" ||
              envType === "run_completed"
            ) {
              hubStreamingStore.complete(chatId);
            } else if (
              envType === "run.aborted" ||
              envType === "run_aborted" ||
              envType === "kill_switch"
            ) {
              hubStreamingStore.abort(chatId);
            } else if (
              envType === "run.failed" ||
              envType === "run_failed" ||
              envType === "error"
            ) {
              hubStreamingStore.fail(chatId);
            } else if (envType === "run.started" || envType === "run_started") {
              hubStreamingStore.start(chatId);
            }

            if (
              envType === "agent_settled" ||
              envType === "run.completed" ||
              envType === "run_completed" ||
              envType === "run.aborted" ||
              envType === "run_aborted" ||
              envType === "run.failed" ||
              envType === "run_failed" ||
              envType === "kill_switch" ||
              envType === "error"
            ) {
              void syncSnapshot();
            }
          } catch {
            // Ignore malformed SSE event payload.
          }
        },
      });
    },
    [flushPendingDeltas, loadChatList, onAuthRevoked, tRef],
  );

  useEffect(() => {
    return () => {
      hubStreamingStore.reset();
      closeStreamRef.current?.();
    };
  }, []);

  // Discover desktop local harnesses & authorized folders
  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge) return;
    let active = true;
    const loadDesktopExecContext = async () => {
      const [discRes, rootsRes, bindRes] = await Promise.allSettled([
        typeof bridge.discoverLocalIntelligence === "function"
          ? bridge.discoverLocalIntelligence()
          : Promise.resolve(null),
        typeof bridge.listAllowedRoots === "function"
          ? bridge.listAllowedRoots()
          : Promise.resolve(null),
        typeof bridge.getNodeBindingStatus === "function"
          ? bridge.getNodeBindingStatus()
          : Promise.resolve(null),
      ]);
      if (!active) return;
      if (discRes.status === "fulfilled" && discRes.value) {
        const available = (
          discRes.value.installed_agents?.length
            ? discRes.value.installed_agents
            : discRes.value.cli_agents
        ).filter((a) => a.available);
        available.sort((a, b) => Number(b.auth_ready) - Number(a.auth_ready));
        setDesktopHarnesses(available);
      }
      if (rootsRes.status === "fulfilled" && rootsRes.value) {
        const roots = [...rootsRes.value.allowedRoots];
        setDesktopAllowedRoots(roots);
        setSelectedWorkDir((prev) => (prev && roots.includes(prev) ? prev : (roots[0] ?? "")));
      }
      if (bindRes.status === "fulfilled" && (bindRes.value?.nodeSlug || bindRes.value?.slug)) {
        setDesktopNodeSlug(bindRes.value.nodeSlug || bindRes.value.slug || null);
      }
    };
    void loadDesktopExecContext();
    return () => {
      active = false;
    };
  }, []);

  const flushLocalRunSync = useCallback(
    async (
      run: ActiveLocalRunState,
      phase: "checkpoint" | "final",
      status: "running" | "completed" | "failed" | "aborted",
      errText?: string,
    ) => {
      run.lastCheckpointAt = Date.now();
      run.lastCheckpointLen = run.contentMd.length;
      try {
        const contentJson: Record<string, unknown> = {};
        if (run.thinking) contentJson.thinking = run.thinking;
        if (run.toolCalls.length > 0) contentJson.tool_calls = run.toolCalls;
        await api.syncExternalRun(run.conversationId, run.runId, {
          lease_epoch: run.leaseEpoch,
          phase,
          status,
          content_md: run.contentMd,
          ...(Object.keys(contentJson).length > 0 ? { content_json: contentJson } : {}),
          external_message_id: run.externalMessageId,
          external_session_id: run.externalSessionId,
          billing_mode: run.billingMode,
          ...(errText ? { error: errText } : {}),
        });
        if (phase === "final") {
          const msgs = await api.listConversationMessages(run.conversationId);
          const normalized = msgs.map(normalizeConversationMessage);
          setActiveChat((prev) => {
            if (!prev || prev.id !== run.conversationId || normalized.length === 0) return prev;
            const maxSeq = normalized.reduce((acc, m) => Math.max(acc, m.seq ?? 0), prev.lastSeq);
            return { ...prev, lastSeq: maxSeq, messages: normalized };
          });
          void loadChatList();
        }
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          run.settled = true;
          if (activeLocalRunRef.current?.runId === run.runId) {
            activeLocalRunRef.current = null;
          }
          setPendingLocalPermission((prev) => (prev?.runId === run.runId ? null : prev));
          const bridge = getDesktopBridge();
          if (bridge && typeof bridge.cancelLocalRun === "function") {
            void bridge.cancelLocalRun(run.runId);
          }
          setActiveChat((prev) =>
            prev && prev.id === run.conversationId ? { ...prev, status: "aborted" } : prev,
          );
          toneToast.warning(tRef.current("hub.exec.leaseStale"));
        }
      }
    },
    [loadChatList, tRef],
  );

  // Listen to Desktop Main durable sync status
  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge || typeof bridge.onLocalRunSyncStatus !== "function") return;
    return bridge.onLocalRunSyncStatus((status) => {
      if (status.status === "synced") {
        setLocalSyncStatus((prev) => (prev?.runId === status.runId ? null : prev));
        if (status.conversationId) {
          void api
            .listConversationMessages(status.conversationId)
            .then((msgs) => {
              const normalized = msgs.map(normalizeConversationMessage);
              setActiveChat((prev) => {
                if (!prev || prev.id !== status.conversationId || normalized.length === 0) {
                  return prev;
                }
                const maxSeq = normalized.reduce(
                  (acc, m) => Math.max(acc, m.seq ?? 0),
                  prev.lastSeq,
                );
                return { ...prev, lastSeq: maxSeq, messages: normalized };
              });
              void loadChatList();
            })
            .catch(() => {});
        }
      } else {
        setLocalSyncStatus(status);
      }
    });
  }, [loadChatList]);

  // Subscribe to 0ms desktop local harness streaming events
  useEffect(() => {
    const bridge = getDesktopBridge();
    if (!bridge || typeof bridge.onLocalRunEvent !== "function") return;
    return bridge.onLocalRunEvent((ev) => {
      const run = activeLocalRunRef.current;
      if (!run || run.runId !== ev.runId || run.settled) return;

      if (ev.externalSessionId) {
        run.externalSessionId = ev.externalSessionId;
      }

      const upsertLocalAssistant = (
        nextStatus: MessageView["status"],
        chatStatus: string,
        errText?: string,
      ) => {
        setActiveChat((prev) => {
          if (!prev || prev.id !== run.conversationId) return prev;
          const idx = prev.messages.findIndex((m) => m.id === run.externalMessageId);
          const updatedMsg: MessageView = {
            id: run.externalMessageId,
            role: "assistant",
            content: run.contentMd,
            thinking: run.thinking || undefined,
            tool_calls: run.toolCalls.length > 0 ? [...run.toolCalls] : undefined,
            status: nextStatus,
            error: errText,
            created_at: idx >= 0 ? prev.messages[idx].created_at : new Date().toISOString(),
          };
          const nextMessages =
            idx >= 0
              ? prev.messages.map((m, i) => (i === idx ? updatedMsg : m))
              : [...prev.messages, updatedMsg];
          return { ...prev, status: chatStatus, messages: nextMessages };
        });
      };

      const evKind = ev.kind ?? ev.type;
      switch (evKind) {
        case "text_delta": {
          const chunk = ev.text ?? ev.delta ?? ev.content ?? "";
          if (!chunk) return;
          const isFirstChunk = !hubStreamingStore.isActiveFor(run.conversationId);
          run.contentMd += chunk;
          if (isFirstChunk) {
            upsertLocalAssistant("streaming", "running");
            hubStreamingStore.start(run.conversationId, run.externalMessageId);
          } else {
            hubStreamingStore.pushTextDelta(run.conversationId, chunk, 0, run.externalMessageId);
          }
          if (
            !mainOwnsLocalSync &&
            (Date.now() - run.lastCheckpointAt >= 2500 ||
              run.contentMd.length - run.lastCheckpointLen >= 4096)
          ) {
            void flushLocalRunSync(run, "checkpoint", "running");
          }
          break;
        }
        case "thinking_delta": {
          const chunk = ev.text ?? ev.delta ?? ev.content ?? "";
          if (!chunk) return;
          const isFirstChunk = !hubStreamingStore.isActiveFor(run.conversationId);
          run.thinking += chunk;
          if (isFirstChunk) {
            upsertLocalAssistant("streaming", "running");
            hubStreamingStore.start(run.conversationId, run.externalMessageId);
          } else {
            hubStreamingStore.pushThinkingDelta(
              run.conversationId,
              chunk,
              0,
              run.externalMessageId,
            );
          }
          break;
        }
        case "tool_call": {
          hubStreamingStore.flushForCommit(run.conversationId);
          const tcId = ev.toolCallId || `local-tc-${run.toolCalls.length + 1}`;
          const existingIdx = run.toolCalls.findIndex((tc) => tc.tool_call_id === tcId);
          const nextCall: ToolCallView = {
            tool_call_id: tcId,
            tool_name: ev.toolName || "tool",
            args: ev.input,
            status: "running",
          };
          if (existingIdx >= 0) {
            run.toolCalls[existingIdx] = { ...run.toolCalls[existingIdx], ...nextCall };
          } else {
            run.toolCalls.push(nextCall);
          }
          upsertLocalAssistant("streaming", "running");
          if (!mainOwnsLocalSync) {
            void flushLocalRunSync(run, "checkpoint", "running");
          }
          break;
        }
        case "tool_result": {
          const tcId = ev.toolCallId || "";
          const resultVal = ev.output !== undefined ? ev.output : ev.content;
          run.toolCalls = run.toolCalls.map((tc) =>
            tc.tool_call_id === tcId || (!tcId && tc.status === "running")
              ? {
                  ...tc,
                  status: ev.isError ? "error" : "done",
                  result: resultVal,
                }
              : tc,
          );
          upsertLocalAssistant("streaming", "running");
          if (!mainOwnsLocalSync) {
            void flushLocalRunSync(run, "checkpoint", "running");
          }
          break;
        }
        case "permission_request": {
          if (ev.nonce || ev.permissionNonce) {
            setPendingLocalPermission(ev);
          }
          break;
        }
        case "done": {
          run.settled = true;
          activeLocalRunRef.current = null;
          hubStreamingStore.complete(run.conversationId);
          setPendingLocalPermission((prev) => (prev?.runId === run.runId ? null : prev));
          if (typeof ev.content === "string" && ev.content && !run.contentMd) {
            run.contentMd = ev.content;
          } else if (typeof ev.text === "string" && ev.text && !run.contentMd) {
            run.contentMd = ev.text;
          }
          upsertLocalAssistant("done", "idle");
          if (!mainOwnsLocalSync) {
            void flushLocalRunSync(run, "final", "completed");
          }
          break;
        }
        case "error": {
          run.settled = true;
          activeLocalRunRef.current = null;
          setPendingLocalPermission((prev) => (prev?.runId === run.runId ? null : prev));
          const errMsg = ev.error || ev.text || ev.content || "Local execution failed";
          hubStreamingStore.fail(run.conversationId);
          upsertLocalAssistant("error", "error", errMsg);
          if (!mainOwnsLocalSync) {
            void flushLocalRunSync(run, "final", "failed", errMsg);
          }
          break;
        }
        default:
          break;
      }
    });
  }, [flushLocalRunSync, mainOwnsLocalSync]);

  const handleRespondLocalPermission = useCallback(
    async (decision: DesktopPermissionDecision) => {
      const req = pendingLocalPermission;
      const bridge = getDesktopBridge();
      if (
        !req ||
        !req.requestId ||
        !bridge ||
        typeof bridge.respondLocalPermission !== "function"
      ) {
        setPendingLocalPermission(null);
        return;
      }
      setRespondingPermission(true);
      try {
        const nonce = req.nonce || req.permissionNonce;
        await bridge.respondLocalPermission({
          runId: req.runId,
          requestId: req.requestId,
          decision,
          ...(nonce ? { nonce } : {}),
        });
        setPendingLocalPermission(null);
      } catch (err) {
        setError(formatHumanError(err, tRef.current, "hub.sendFailed").message);
      } finally {
        setRespondingPermission(false);
      }
    },
    [pendingLocalPermission, setError, tRef],
  );

  const handleAddDesktopWorkDir = useCallback(async () => {
    const bridge = getDesktopBridge();
    if (!bridge || typeof bridge.selectAllowedRoot !== "function") return;
    try {
      const res = await bridge.selectAllowedRoot();
      if (res?.snapshot) {
        const roots = [...res.snapshot.allowedRoots];
        setDesktopAllowedRoots(roots);
        if (res.selectedPath) {
          setSelectedWorkDir(res.selectedPath);
        } else if (roots.length > 0 && !selectedWorkDir) {
          setSelectedWorkDir(roots[0]);
        }
      }
    } catch {
      // Ignore canceled picker.
    }
  }, [selectedWorkDir]);

  const selectExistingChat = useCallback(
    async (item: ChatListItem) => {
      setError(null);
      setRetryIntent(null);
      setMobileInboxOpen(false);
      setMobileStage("chat");
      try {
        if (item.backend === "conversations") {
          const [msgs, runs] = await Promise.all([
            api.listConversationMessages(item.id),
            api.listConversationRuns(item.id).catch(() => []),
          ]);
          const normalized = msgs.map(normalizeConversationMessage);
          const latestRunManifest = runs.find((r) => r.context_manifest)?.context_manifest;
          if (latestRunManifest && normalized.length > 0) {
            for (let i = normalized.length - 1; i >= 0; i -= 1) {
              if (normalized[i].role === "assistant" && !normalized[i].contextManifest) {
                normalized[i] = { ...normalized[i], contextManifest: latestRunManifest };
                break;
              }
            }
          }
          const maxSeq = normalized.reduce((acc, m) => Math.max(acc, m.seq ?? 0), item.lastSeq);
          const chat: ActiveChat = {
            id: item.id,
            backend: "conversations",
            spaceSlug: item.spaceSlug,
            projectId: item.projectId,
            title: item.title,
            mode: item.mode,
            status: item.status,
            lastSeq: maxSeq,
            messages: normalized,
            isRoom: item.isRoom,
            pinned: item.pinned,
            latestManifest: latestRunManifest,
          };
          setActiveChat(chat);
          setActiveProjectId(item.projectId ?? null);
          setThreadSearchQuery("");
          onActiveConversationChange?.(chat.id);
          attachEventStream(chat.id, "conversations", chat.lastSeq);
        } else {
          const full = await api.getSession(item.id);
          const chat = sessionToActiveChat(full);
          setActiveChat(chat);
          setActiveProjectId(null);
          onActiveConversationChange?.(chat.id);
          attachEventStream(chat.id, "sessions", chat.lastSeq);
        }
      } catch (err) {
        setError(formatHumanError(err, tRef.current, "hub.loadConvFailed").message);
        setRetryIntent({ kind: "select", item });
      }
    },
    [
      attachEventStream,
      onActiveConversationChange,
      setActiveProjectId,
      setError,
      setMobileInboxOpen,
      setMobileStage,
      setRetryIntent,
      setThreadSearchQuery,
      tRef,
    ],
  );

  // Open conversation targeted by URL hash or `fdb://.../conversation/:id`
  useEffect(() => {
    if (!initialConversationId) return;
    let active = true;
    const match = chatList.find((c) => c.id === initialConversationId);
    const loadTarget = async () => {
      try {
        if (match && match.backend === "sessions") {
          const full = await api.getSession(match.id);
          if (!active) return;
          const chat = sessionToActiveChat(full);
          setActiveChat(chat);
          setMobileStage("chat");
          attachEventStream(chat.id, "sessions", chat.lastSeq);
        } else {
          const [convMeta, msgs] = await Promise.all([
            match
              ? Promise.resolve<ConversationRecord | null>(null)
              : api.getConversation(initialConversationId).catch(() => null),
            api.listConversationMessages(initialConversationId),
          ]);
          if (!active) return;
          const resolvedSpaceSlug = convMeta?.space_slug || match?.spaceSlug || selectedSpaceSlug;
          if (convMeta?.space_slug && convMeta.space_slug !== selectedSpaceSlug) {
            onSelectSpace(convMeta.space_slug);
          }
          const convWithProject = convMeta as (ConversationRecord & { project_id?: string }) | null;
          const resolvedProjectId = convWithProject?.project_id || match?.projectId || null;
          setActiveProjectId(resolvedProjectId);
          const normalized = msgs.map(normalizeConversationMessage);
          const maxSeq = normalized.reduce(
            (acc, m) => Math.max(acc, m.seq ?? 0),
            convMeta?.last_seq ?? match?.lastSeq ?? 0,
          );
          const resolvedTitle =
            convMeta?.title?.trim() || match?.title || initialConversationId.slice(0, 12);
          const isRoomConv =
            convMeta?.kind === "room" || convMeta?.mode === "room" || Boolean(match?.isRoom);
          const chat: ActiveChat = {
            id: initialConversationId,
            backend: "conversations",
            spaceSlug: resolvedSpaceSlug,
            projectId: resolvedProjectId ?? undefined,
            title: resolvedTitle,
            mode: normalizeTaskMode(convMeta?.mode ?? match?.mode),
            status: convMeta?.status || match?.status || "active",
            lastSeq: maxSeq,
            messages: normalized,
            isRoom: isRoomConv,
          };
          setActiveChat(chat);
          setMobileStage("chat");
          attachEventStream(chat.id, "conversations", chat.lastSeq);
        }
      } catch {
        // Ignore target load error
      } finally {
        if (active) onInitialConversationHandled?.();
      }
    };
    void loadTarget();
    return () => {
      active = false;
    };
  }, [
    attachEventStream,
    chatList,
    initialConversationId,
    onInitialConversationHandled,
    onSelectSpace,
    selectedSpaceSlug,
    setActiveProjectId,
    setMobileStage,
  ]);

  return {
    backendKind,
    setBackendKind,
    chatList,
    setChatList,
    loadingList,
    activeChat,
    setActiveChat,
    streamState,
    setStreamState,
    closeStreamRef,
    streamingTailPlaceholderChatRef,
    loadChatList,
    attachEventStream,
    selectExistingChat,
    inDesktop,
    desktopHarnesses,
    desktopAllowedRoots,
    desktopNodeSlug,
    execTarget,
    setExecTarget,
    selectedWorkDir,
    setSelectedWorkDir,
    execPickerOpen,
    setExecPickerOpen,
    pendingLocalPermission,
    setPendingLocalPermission,
    respondingPermission,
    localSyncStatus,
    activeLocalRunRef,
    mainOwnsLocalSync,
    flushLocalRunSync,
    handleRespondLocalPermission,
    handleAddDesktopWorkDir,
  };
}

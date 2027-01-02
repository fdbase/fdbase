/**
 * SidePaneQuickChatPane — Clean side `对话` / branch-question pane & worker inspector bridge.
 *
 * - When `tab.meta.subagentStep` is present, bridges directly to `SubagentInspectorPane`.
 * - Otherwise hosts a restrained side conversation stream beside Home/Calendar/Workspace/Meetings
 *   (or a side branch question beside the main Agent chat), with one-click handoff to main Chat.
 */
import { cleanup, effect, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { apiClient } from "../../lib/api";
import { type MessageKey, t } from "../../lib/i18n";
import { activeRoute, activeSpaceId, navigate, pushToast } from "../../lib/store";
import type { ChatMessage, WorkbenchRoute } from "../../lib/types";
import { G2, MOTION, ToneIcon, ToneInput, ToneTooltip } from "../../ui";
import { SubagentInspectorPane } from "../../views/agent/SubagentInspectorPane";
import type { UnifiedToolStep } from "../../views/agent/zcodeChatModel";
import type { SidePaneTab } from "./sidePaneTypes";

export interface SidePaneQuickChatPaneProps {
  tab: SidePaneTab;
  onOpenFile?: (relPath: string, line?: number | null) => void;
  testID?: string;
}

const ROUTE_LABEL_KEYS: Partial<Record<WorkbenchRoute, MessageKey>> = {
  home: "nav.home",
  workspace: "nav.workspace",
  calendar: "nav.calendar",
  meetings: "nav.meetings",
  memory: "nav.memory",
};

export function SidePaneQuickChatPane(props: SidePaneQuickChatPaneProps): JSX.Element {
  const subagentStep = () =>
    (props.tab.meta?.subagentStep as UnifiedToolStep | undefined) ?? null;

  const conversationId = signal<string>(
    typeof props.tab.meta?.conversationId === "string" ? props.tab.meta.conversationId : "",
  );
  const messages = signal<ChatMessage[]>([]);
  const draft = signal("");
  const streaming = signal(false);

  let abortCtrl: AbortController | null = null;
  let disposed = false;
  let skipHistoryLoadId: string | null = null;

  cleanup(() => {
    disposed = true;
    abortCtrl?.abort();
    abortCtrl = null;
  });

  // Load existing messages if bound to an existing conversationId (skip freshly created local chat)
  effect(() => {
    const cid = conversationId();
    if (!cid || subagentStep()) return;
    if (skipHistoryLoadId === cid) {
      skipHistoryLoadId = null;
      return;
    }
    void apiClient
      .listMessages(cid)
      .then((res) => {
        if (!disposed && conversationId() === cid) {
          messages.set(res.messages ?? []);
        }
      })
      .catch(() => undefined);
  });

  const contextAnchorLabel = () => {
    const explicit = typeof props.tab.meta?.contextLabel === "string" ? props.tab.meta.contextLabel : "";
    if (explicit) return explicit;
    const key = ROUTE_LABEL_KEYS[activeRoute()];
    return key ? t(key) : "";
  };

  const handleStop = () => {
    abortCtrl?.abort();
    abortCtrl = null;
    streaming.set(false);
  };

  const handleNewSideChat = () => {
    handleStop();
    conversationId.set("");
    messages.set([]);
    draft.set("");
  };

  const handleSend = async () => {
    const text = draft().trim();
    if (!text || streaming()) return;
    draft.set("");
    streaming.set(true);

    const nowIso = new Date().toISOString();
    const userMsgId = `sp-u-${Date.now()}`;
    const assistantMsgId = `sp-a-${Date.now()}`;

    messages.update((prev) => [
      ...prev,
      {
        id: userMsgId,
        conversation_id: conversationId() || "pending",
        role: "user",
        content: text,
        created_at: nowIso,
      },
      {
        id: assistantMsgId,
        conversation_id: conversationId() || "pending",
        role: "assistant",
        content: "",
        created_at: nowIso,
        streaming: true,
      },
    ]);

    try {
      let cid = conversationId();
      if (!cid) {
        const created = await apiClient.createConversation(activeSpaceId(), {
          title: text.slice(0, 32),
        });
        if (disposed) return;
        cid = created.id;
        skipHistoryLoadId = cid;
        conversationId.set(cid);
      }

      abortCtrl = new AbortController();
      await apiClient.streamChat(
        cid,
        { content: text },
        (ev) => {
          if (disposed) return;
          if (ev.type === "delta") {
            const chunk = ev.text ?? "";
            if (!chunk) return;
            messages.update((prev) =>
              prev.map((m) =>
                m.id === assistantMsgId ? { ...m, content: `${m.content}${chunk}` } : m,
              ),
            );
          } else if (ev.type === "completed") {
            messages.update((prev) =>
              prev.map((m) => (m.id === assistantMsgId ? { ...m, streaming: false } : m)),
            );
          }
        },
        abortCtrl.signal,
      );
    } catch (err) {
      if (!disposed && !(err instanceof Error && err.name === "AbortError")) {
        pushToast({
          title: t("common.serverUnreachable"),
          description: err instanceof Error ? err.message : String(err),
          severity: "danger",
        });
      }
    } finally {
      if (!disposed) {
        messages.update((prev) =>
          prev.map((m) => (m.id === assistantMsgId ? { ...m, streaming: false } : m)),
        );
        streaming.set(false);
      }
      abortCtrl = null;
    }
  };

  return (
    <If
      when={!subagentStep()}
      else={
        <SubagentInspectorPane
          step={subagentStep()}
          onOpenFile={props.onOpenFile}
          testID={props.testID ?? "sidepane-subagent-pane"}
        />
      }
    >
      <View
        testID={props.testID ?? "sidepane-quick-chat-pane"}
        class="flex-1 bg-background flex-col min-h-0"
      >
        {/* Compact Context & Action Bar */}
        <View class="px-3 py-2 border-b border-border flex-row items-center justify-between gap-2 shrink-0">
          <View class="flex-row items-center gap-2 min-w-0 flex-1">
            <Text class="text-base font-medium text-foreground truncate">
              {props.tab.title || t("sidepane.chat.title")}
            </Text>
            <If when={Boolean(contextAnchorLabel())}>
              <View class="rounded-full bg-tint-field px-2 py-0.5 shrink-0">
                <Text class="text-xs text-ink-secondary">
                  {t("sidepane.chat.contextAnchor", { label: contextAnchorLabel() })}
                </Text>
              </View>
            </If>
          </View>
          <View class="flex-row items-center gap-1 shrink-0">
            <Button
              testID="sidepane-chat-new-btn"
              accessibilityLabel={t("sidepane.chat.newChat")}
              tooltip={<ToneTooltip label={t("sidepane.chat.newChat")} placement="bottom" />}
              style={MOTION.press}
              onPress={handleNewSideChat}
              class="h-6 w-6 items-center justify-center rounded-[6px] hover:bg-tint-field active:scale-[0.95]"
            >
              <ToneIcon name="plus" size={13} class="tint-ink-secondary" />
            </Button>
            <If when={Boolean(conversationId())}>
              <Button
                testID="sidepane-chat-open-main-btn"
                accessibilityLabel={t("sidepane.chat.openInMain")}
                tooltip={<ToneTooltip label={t("sidepane.chat.openInMain")} placement="bottom" />}
                style={MOTION.press}
                onPress={() => navigate("agent", { conversationId: conversationId() })}
                class="h-6 w-6 items-center justify-center rounded-[6px] hover:bg-tint-field active:scale-[0.95]"
              >
                <ToneIcon name="external-link" size={13} class="tint-ink-secondary" />
              </Button>
            </If>
          </View>
        </View>

        {/* Message List / Restrained Empty State */}
        <If
          when={messages().length > 0}
          else={
            <View class="flex-1 items-center justify-center px-6 gap-2">
              <ToneIcon name="message-square" size={20} class="tint-ink-tertiary" />
              <Text class="text-base font-medium text-foreground">
                {t("sidepane.chat.emptyTitle")}
              </Text>
              <Text class="text-sm text-ink-tertiary text-center">
                {t("sidepane.chat.emptyDesc")}
              </Text>
            </View>
          }
        >
          <Scroll class="flex-1" contentClass="p-3 gap-2.5">
            <Each of={messages()} key={(m) => m.id}>
              {(msg) => (
                <View
                  class={`flex-row ${msg().role === "user" ? "justify-end" : "justify-start"}`}
                >
                  <View
                    style={G2}
                    class={`max-w-[88%] rounded-[14px] px-3 py-2 ${
                      msg().role === "user" ? "bg-tint-field" : "bg-surface"
                    }`}
                  >
                    <Text class="text-base text-foreground">
                      {msg().content || (msg().streaming ? "…" : "")}
                    </Text>
                  </View>
                </View>
              )}
            </Each>
          </Scroll>
        </If>

        {/* Compact Single-Row Composer */}
        <View class="p-3 border-t border-border flex-row items-center gap-2 shrink-0">
          <View class="flex-1 min-w-0">
            <ToneInput
              value={draft()}
              placeholder={t("sidepane.chat.placeholder")}
              testID="sidepane-chat-input"
              onChange={(v) => draft.set(v)}
              onSubmit={() => void handleSend()}
            />
          </View>
          <If
            when={!streaming()}
            else={
              <Button
                testID="sidepane-chat-stop-btn"
                accessibilityLabel={t("sidepane.chat.stop")}
                style={MOTION.press}
                onPress={handleStop}
                class="h-8 w-8 items-center justify-center rounded-full bg-tint-strong hover:bg-tint-field active:scale-[0.95] shrink-0"
              >
                <ToneIcon name="x" size={14} class="tint-foreground" />
              </Button>
            }
          >
            <Button
              testID="sidepane-chat-send-btn"
              accessibilityLabel={t("sidepane.chat.send")}
              disabled={draft().trim().length === 0}
              style={MOTION.press}
              onPress={() => void handleSend()}
              class="h-8 w-8 items-center justify-center rounded-full bg-foreground disabled:opacity-40 active:scale-[0.95] shrink-0"
            >
              <ToneIcon name="arrow-up" size={14} class="tint-background" />
            </Button>
          </If>
        </View>
      </View>
    </If>
  );
}

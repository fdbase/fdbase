/**
 * CommThreadDrawer — Right-side Thread drawer (`/conversations/{id}/threads/{root_id}`)
 * with `public` vs `internal_only` guardrails (`1px dashed --outline`, zero tinted fill).
 */
import { type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import { ToneButton, ToneIcon, ToneInput } from "../../ui";
import { formatChatMessageTime } from "./agentConvIsolation";
import { CommChannelGlyph, isInternalOnlyVisibility } from "./CommAvatar";
import type { CommHubStore } from "./commHubStore";

export function CommThreadDrawer(props: { comm: CommHubStore }): JSX.Element {
  const replyDraft = signal("");
  const isInternal = () => props.comm.threadVisibility() === "internal_only";

  const submitReply = async () => {
    const text = replyDraft().trim();
    if (!text || props.comm.sendingThread()) return;
    if (await props.comm.sendThreadReply(text)) replyDraft.set("");
  };

  return (
    <View testID="comm-thread-drawer" class="w-[340px] shrink-0 h-full border-l border-border bg-background flex-col overflow-hidden">
      <View class="h-[52px] px-4 border-b border-border flex-row items-center justify-between gap-2 shrink-0">
        <View class="flex-row items-center gap-2 min-w-0">
          <ToneIcon name="message-square" size={14} class="tint-ink-secondary shrink-0" />
          <Text class="text-base font-medium text-foreground truncate">{t("comm.thread.title")}</Text>
          <Text class="text-xs text-ink-tertiary tabular-nums">{`${props.comm.threadData()?.reply_count ?? 0}`}</Text>
        </View>
        <Button testID="comm-thread-close-btn" accessibilityLabel={t("common.close")} onPress={() => props.comm.closeThread()} class="w-7 h-7 rounded-full hover:bg-tint-field items-center justify-center shrink-0">
          <ToneIcon name="x" size={14} class="tint-ink-secondary" />
        </Button>
      </View>

      <Scroll class="flex-1" contentClass="p-3.5 gap-3">
        <If when={Boolean(props.comm.threadData()?.root_message)}>
          <View testID="comm-thread-root-card" class={`p-3 rounded-md gap-1.5 ${isInternalOnlyVisibility(props.comm.threadData()?.root_message.visibility) ? "bg-transparent border border-dashed border-outline" : "bg-surface"}`}>
            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-xs text-ink-secondary truncate">{props.comm.threadData()!.root_message.bot_name || t("agent.spaceModel")}</Text>
              <View class="flex-row items-center gap-1 shrink-0">
                <CommChannelGlyph protocol={props.comm.threadData()!.root_message.protocol} adapterId={props.comm.threadData()!.root_message.adapter_id} testID="comm-thread-root-channel" />
                <Text class="text-xs text-ink-tertiary tabular-nums">{formatChatMessageTime(props.comm.threadData()!.root_message.created_at)}</Text>
              </View>
            </View>
            <Text class="text-sm text-foreground">{props.comm.threadData()!.root_message.content}</Text>
          </View>
        </If>

        <View class="h-[1px] bg-border" />

        <If when={(props.comm.threadData()?.replies.length ?? 0) > 0} else={<Text class="text-sm text-ink-tertiary px-1">{t("comm.thread.empty")}</Text>}>
          <Each of={props.comm.threadData()?.replies ?? []} key={(msg) => msg.id}>
            {(msg) => {
              const internalOnly = () => isInternalOnlyVisibility(msg().visibility);
              return (
                <View testID={`comm-thread-reply-${msg().id}`} class={`p-2.5 rounded-md gap-1 ${internalOnly() ? "bg-transparent border border-dashed border-outline" : "bg-tint-field"}`}>
                  <View class="flex-row items-center justify-between gap-2">
                    <View class="flex-row items-center gap-1 min-w-0">
                      <If when={internalOnly()}><ToneIcon name="eye-off" size={11} class="tint-ink-tertiary shrink-0" /></If>
                      <Text class="text-xs text-ink-secondary truncate">{msg().bot_name || t("common.localMachine")}</Text>
                    </View>
                    <View class="flex-row items-center gap-1 shrink-0">
                      <CommChannelGlyph protocol={msg().protocol} adapterId={msg().adapter_id} testID={`comm-thread-reply-channel-${msg().id}`} />
                      <Text class="text-xs text-ink-tertiary tabular-nums">{formatChatMessageTime(msg().created_at)}</Text>
                    </View>
                  </View>
                  <Text class="text-sm text-foreground">{msg().content}</Text>
                </View>
              );
            }}
          </Each>
        </If>
      </Scroll>

      <View class="p-3 border-t border-border gap-2 shrink-0">
        <View class="flex-row items-center gap-1">
          <Button testID="comm-thread-vis-public" selected={!isInternal()} onPress={() => props.comm.setThreadVisibility("public")} class={`px-2 py-1 rounded-sm ${!isInternal() ? "bg-tint-strong" : "hover:bg-tint-field"}`}>
            <Text class="text-xs text-foreground">{t("comm.thread.visibilityPublic")}</Text>
          </Button>
          <Button testID="comm-thread-vis-internal" selected={isInternal()} onPress={() => props.comm.setThreadVisibility("internal_only")} class={`px-2 py-1 rounded-sm flex-row items-center gap-1 ${isInternal() ? "bg-tint-strong" : "hover:bg-tint-field"}`}>
            <ToneIcon name="eye-off" size={11} class="tint-ink-secondary shrink-0" />
            <Text class="text-xs text-foreground">{t("comm.thread.visibilityInternal")}</Text>
          </Button>
        </View>
        <View testID="comm-thread-composer" class={`p-2 rounded-lg bg-composer gap-2 ${isInternal() ? "border border-dashed border-outline" : "border border-outline"}`}>
          <ToneInput value={replyDraft()} placeholder={isInternal() ? t("comm.thread.placeholderInternal") : t("comm.thread.placeholderPublic")} testID="comm-thread-input" onChange={(v) => replyDraft.set(v)} onSubmit={() => void submitReply()} />
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-xs text-ink-tertiary truncate flex-1">{isInternal() ? t("comm.thread.internalHint") : ""}</Text>
            <ToneButton variant="primary" size="sm" label={t("comm.thread.send")} disabled={!replyDraft().trim() || props.comm.sendingThread()} testID="comm-thread-send-btn" onPress={() => void submitReply()} />
          </View>
        </View>
      </View>
    </View>
  );
}

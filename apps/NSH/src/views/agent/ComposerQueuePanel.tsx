/**
 * ComposerQueuePanel & Composer Chrome Controls (ZC-06, ZC-07, ZC-25):
 * - `ComposerQueuePanel`: follow-up queue management (up/down reorder, promote, inline edit,
 *   remove, pause/resume, clear all).
 * - `QueuePausedConfirmDialog`: `<ToneDialog>` safety confirmation when sending while paused.
 * - `ComposerTopBanners`: dropzone overlay, isolated edit-message banner, quote-reply banner.
 * - `ComposerRightActions`: streaming Steer/Queue buttons + fixed 28×28 Send ↔ Stop button.
 * - Minimum 12px typography (`text-xs`), semantic concentric radii, `tabular-nums`.
 */
import { cleanup, type JSX, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { t } from "../../lib/i18n";
import { ESCAPE_PRIORITY, registerEscapeLayer } from "../../lib/shortcuts";
import type { ReasoningEffortLevel } from "../../lib/types";
import {
  G2,
  MOTION,
  resolveMotionStyle,
  ToneBadge,
  ToneButton,
  ToneDialog,
  ToneIcon,
  ToneTooltip,
} from "../../ui";
import { composerLocaleText } from "./composerDraftStore";
import { getEffortMeterProgress } from "./zcodeChatModel";

export interface ComposerQueueItem {
  id: string;
  text: string;
  createdAt?: number;
}

export interface ComposerQueuePanelProps {
  testIDPrefix: string;
  items: readonly ComposerQueueItem[];
  paused?: boolean;
  onReorder?: (from: number, to: number) => void;
  onPromote?: (id: string) => void;
  onEdit?: (id: string, nextText: string) => void;
  onRemove?: (id: string) => void;
  onTogglePaused?: () => void;
  onClearAll?: () => void;
}

export function ComposerQueuePanel(props: ComposerQueuePanelProps): JSX.Element {
  const editingId = signal<string | null>(null);
  const editDraft = signal("");
  let editComposing = false;

  const unregisterEsc = registerEscapeLayer(ESCAPE_PRIORITY.INLINE_EDIT, () => {
    if (!editingId()) return false;
    editingId.set(null);
    editDraft.set("");
    return true;
  });
  cleanup(() => unregisterEsc());

  const startEdit = (item: ComposerQueueItem) => {
    editingId.set(item.id);
    editDraft.set(item.text);
  };

  const cancelEdit = () => {
    editingId.set(null);
    editDraft.set("");
  };

  const commitEdit = () => {
    if (editComposing) return;
    const id = editingId();
    const next = editDraft().trim();
    if (!id || !next) {
      cancelEdit();
      return;
    }
    props.onEdit?.(id, next);
    cancelEdit();
  };

  const handleClearAll = () => {
    if (props.onClearAll) {
      props.onClearAll();
      return;
    }
    if (props.onRemove) {
      for (const item of [...props.items]) props.onRemove(item.id);
    }
  };

  return (
    <If when={props.items.length > 0}>
      <View
        testID={`${props.testIDPrefix}-queue-bar`}
        style={G2}
        class="rounded-md bg-tint-field p-2 gap-1.5"
      >
        <View class="flex-row items-center justify-between gap-2 px-1">
          <View class="flex-row items-center gap-1.5 min-w-0">
            <ToneIcon name="list-ordered" size={13} class="tint-ink-secondary shrink-0" />
            <Text class="text-xs font-medium text-ink-secondary tabular-nums">
              {t("agent.queue.count", { count: props.items.length })}
            </Text>
            <If when={Boolean(props.paused)}>
              <ToneBadge label={composerLocaleText("已暂停", "Paused")} tone="warning" />
            </If>
          </View>

          <View class="flex-row items-center gap-1 shrink-0">
            <If when={Boolean(props.onTogglePaused)}>
              <Button
                testID={`${props.testIDPrefix}-queue-pause-toggle`}
                style={resolveMotionStyle(MOTION.press)}
                onPress={() => props.onTogglePaused?.()}
                class="h-6 px-2 rounded-sm bg-transparent hover:bg-tint-strong active:scale-[0.97] items-center justify-center"
              >
                <Text class="text-xs font-medium text-foreground">
                  {props.paused
                    ? composerLocaleText("恢复队列", "Resume")
                    : composerLocaleText("暂停队列", "Pause")}
                </Text>
              </Button>
            </If>
            <If when={Boolean(props.onClearAll || props.onRemove) && props.items.length > 1}>
              <Button
                testID={`${props.testIDPrefix}-queue-clear-all`}
                style={resolveMotionStyle(MOTION.press)}
                onPress={handleClearAll}
                class="h-6 px-2 rounded-sm bg-transparent hover:bg-tint-strong active:scale-[0.97] items-center justify-center"
              >
                <Text class="text-xs text-ink-secondary">{t("agent.queue.clearAll")}</Text>
              </Button>
            </If>
          </View>
        </View>

        <View class="gap-1">
          <Each of={[...props.items]} key={(q) => q.id}>
            {(item, idx) => {
              const isEditing = () => editingId() === item().id;
              const isFirst = () => idx() === 0;
              const isLast = () => idx() === props.items.length - 1;

              return (
                <View
                  testID={`${props.testIDPrefix}-queue-item-${item().id}`}
                  style={G2}
                  class="rounded-sm bg-panel px-2.5 py-1.5 flex-row items-center justify-between gap-2"
                >
                  <If
                    when={isEditing()}
                    else={
                      <View class="flex-row items-center gap-2 flex-1 min-w-0">
                        <Text class="text-xs font-medium text-ink-tertiary tabular-nums shrink-0">
                          {`#${idx() + 1}`}
                        </Text>
                        <Text class="text-xs text-foreground truncate flex-1">{item().text}</Text>
                      </View>
                    }
                  >
                    <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                      <Input
                        testID={`${props.testIDPrefix}-queue-edit-input-${item().id}`}
                        value={editDraft()}
                        autoFocus={true}
                        autoCorrect={false}
                        spellCheck={false}
                        submitBehavior="submit"
                        accessibilityLabel={t("agent.queue.edit")}
                        class="flex-1 text-xs text-foreground bg-tint-field rounded-sm px-2 py-1"
                        onCompositionChange={({ composing }) => {
                          editComposing = composing;
                        }}
                        onChange={({ value }) => editDraft.set(value)}
                        onSubmit={() => commitEdit()}
                      />
                      <Button
                        testID={`${props.testIDPrefix}-queue-edit-save-${item().id}`}
                        style={resolveMotionStyle(MOTION.press)}
                        onPress={() => commitEdit()}
                        class="h-6 px-2 rounded-sm bg-primary items-center justify-center shrink-0"
                      >
                        <Text class="text-xs font-medium text-primary-foreground">
                          {t("common.save")}
                        </Text>
                      </Button>
                      <Button
                        testID={`${props.testIDPrefix}-queue-edit-cancel-${item().id}`}
                        style={resolveMotionStyle(MOTION.press)}
                        onPress={() => cancelEdit()}
                        class="h-6 px-1.5 rounded-sm bg-tint-field items-center justify-center shrink-0"
                      >
                        <Text class="text-xs text-ink-secondary">{t("common.cancel")}</Text>
                      </Button>
                    </View>
                  </If>

                  <If when={!isEditing()}>
                    <View class="flex-row items-center gap-0.5 shrink-0">
                      <If when={!isFirst() && Boolean(props.onPromote || props.onReorder)}>
                        <Button
                          testID={`${props.testIDPrefix}-queue-promote-${item().id}`}
                          accessibilityLabel={t("agent.queue.moveUp")}
                          style={resolveMotionStyle(MOTION.press)}
                          onPress={() =>
                            props.onPromote
                              ? props.onPromote(item().id)
                              : props.onReorder?.(idx(), 0)
                          }
                          class="w-6 h-6 rounded-sm items-center justify-center hover:bg-tint-field active:scale-[0.94]"
                        >
                          <ToneIcon name="zap" size={12} class="tint-ink-secondary" />
                        </Button>
                      </If>
                      <If when={Boolean(props.onReorder)}>
                        <Button
                          testID={`${props.testIDPrefix}-queue-up-${item().id}`}
                          disabled={isFirst()}
                          accessibilityLabel={composerLocaleText("上移", "Move up")}
                          style={resolveMotionStyle(MOTION.press)}
                          onPress={() => props.onReorder?.(idx(), Math.max(0, idx() - 1))}
                          class="w-6 h-6 rounded-sm items-center justify-center hover:bg-tint-field active:scale-[0.94]"
                        >
                          <ToneIcon
                            name="arrow-up"
                            size={12}
                            class={isFirst() ? "tint-outline" : "tint-ink-secondary"}
                          />
                        </Button>
                      </If>
                      <If when={Boolean(props.onReorder)}>
                        <Button
                          testID={`${props.testIDPrefix}-queue-down-${item().id}`}
                          disabled={isLast()}
                          accessibilityLabel={composerLocaleText("下移", "Move down")}
                          style={resolveMotionStyle(MOTION.press)}
                          onPress={() =>
                            props.onReorder?.(idx(), Math.min(props.items.length - 1, idx() + 1))
                          }
                          class="w-6 h-6 rounded-sm items-center justify-center hover:bg-tint-field active:scale-[0.94]"
                        >
                          <ToneIcon
                            name="arrow-down"
                            size={12}
                            class={isLast() ? "tint-outline" : "tint-ink-secondary"}
                          />
                        </Button>
                      </If>
                      <If when={Boolean(props.onEdit)}>
                        <Button
                          testID={`${props.testIDPrefix}-queue-edit-${item().id}`}
                          accessibilityLabel={t("agent.queue.edit")}
                          style={resolveMotionStyle(MOTION.press)}
                          onPress={() => startEdit(item())}
                          class="w-6 h-6 rounded-sm items-center justify-center hover:bg-tint-field active:scale-[0.94]"
                        >
                          <ToneIcon name="pencil" size={12} class="tint-ink-secondary" />
                        </Button>
                      </If>
                      <If when={Boolean(props.onRemove)}>
                        <Button
                          testID={`${props.testIDPrefix}-queue-remove-${item().id}`}
                          accessibilityLabel={t("agent.queue.remove")}
                          style={resolveMotionStyle(MOTION.press)}
                          onPress={() => props.onRemove?.(item().id)}
                          class="w-6 h-6 rounded-sm items-center justify-center hover:bg-tint-field active:scale-[0.94]"
                        >
                          <ToneIcon name="x" size={12} class="tint-ink-secondary" />
                        </Button>
                      </If>
                    </View>
                  </If>
                </View>
              );
            }}
          </Each>
        </View>
      </View>
    </If>
  );
}

/* ── Paused Queue Safety Dialog ───────────────────────────────────────── */

export interface QueuePausedConfirmDialogProps {
  open: boolean;
  queueCount: number;
  testIDPrefix: string;
  onClose: () => void;
  onClearAndSend: () => void;
  onKeepAndSend: () => void;
}

export function QueuePausedConfirmDialog(props: QueuePausedConfirmDialogProps): JSX.Element {
  return (
    <ToneDialog
      testID={`${props.testIDPrefix}-queue-paused-dialog`}
      open={props.open}
      role="alertdialog"
      title={composerLocaleText("待发队列已暂停", "Follow-up queue is paused")}
      description={composerLocaleText(
        `当前还有 ${props.queueCount} 条已暂停的排队消息。请选择直接发送新消息时如何处理队列。`,
        `There are ${props.queueCount} paused queued messages. Choose how to handle the queue when sending this message.`,
      )}
      onClose={props.onClose}
      footer={
        <View class="flex-row items-center gap-2 flex-wrap justify-end">
          <ToneButton
            testID={`${props.testIDPrefix}-queue-paused-cancel`}
            variant="ghost"
            size="sm"
            label={t("common.cancel")}
            onPress={props.onClose}
          />
          <ToneButton
            testID={`${props.testIDPrefix}-queue-paused-keep`}
            variant="secondary"
            size="sm"
            label={composerLocaleText("保留队列并发送", "Keep queue & send")}
            onPress={props.onKeepAndSend}
          />
          <ToneButton
            testID={`${props.testIDPrefix}-queue-paused-clear`}
            variant="primary"
            size="sm"
            label={composerLocaleText("清空队列并发送", "Clear queue & send")}
            onPress={props.onClearAndSend}
          />
        </View>
      }
    />
  );
}

/* ── Composer Top Banners (Dropzone, Edit-Message, Quote-Reply) ───────── */

export function ComposerTopBanners(props: {
  testIDPrefix: string;
  dropZoneActive: boolean;
  editingMessage?: { id: string; text: string } | null;
  quotedMessage?: { id: string; senderLabel: string; content: string } | null;
  onCancelEdit?: () => void;
  onClearQuote?: () => void;
}): JSX.Element {
  return (
    <View class="gap-1.5">
      <If when={props.dropZoneActive}>
        <View
          testID={`${props.testIDPrefix}-dropzone-overlay`}
          style={{ ...G2, pointerEvents: "none" }}
          class="rounded-md bg-panel border border-dashed border-cobalt py-3 px-4 items-center justify-center gap-1"
        >
          <ToneIcon name="upload" size={16} class="tint-cobalt" />
          <Text class="text-sm font-medium text-foreground">
            {t("agent.composer.dropFilesHint")}
          </Text>
          <Text class="text-xs text-ink-tertiary">{t("agent.composer.attachLimitHint")}</Text>
        </View>
      </If>

      <If when={Boolean(props.editingMessage)}>
        <View
          testID={`${props.testIDPrefix}-editing-banner`}
          style={G2}
          class="rounded-md bg-tint-field px-3 py-1.5 flex-row items-center justify-between gap-2"
        >
          <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
            <ToneIcon name="pencil" size={12} class="tint-cobalt shrink-0" />
            <Text class="text-xs font-medium text-foreground truncate">
              {composerLocaleText(
                "正在编辑消息（Esc 取消并恢复草稿）",
                "Editing message (Esc to cancel & restore draft)",
              )}
            </Text>
          </View>
          <Button
            testID={`${props.testIDPrefix}-editing-cancel`}
            style={resolveMotionStyle(MOTION.press)}
            onPress={() => props.onCancelEdit?.()}
            class="w-5 h-5 rounded-full items-center justify-center hover:bg-tint-strong"
          >
            <ToneIcon name="x" size={12} class="tint-ink-secondary" />
          </Button>
        </View>
      </If>

      <If when={Boolean(props.quotedMessage)}>
        <View
          testID={`${props.testIDPrefix}-quote-banner`}
          style={G2}
          class="rounded-md bg-tint-field px-3 py-1.5 flex-row items-center justify-between gap-2"
        >
          <Text class="text-xs text-ink-secondary truncate flex-1">
            {`${composerLocaleText("引用", "Quote")} ${props.quotedMessage?.senderLabel ?? ""}: ${(props.quotedMessage?.content ?? "").replace(/```tool_trace[\s\S]*?```/g, "").replace(/\s+/g, " ").trim()}`}
          </Text>
          <Button
            testID={`${props.testIDPrefix}-quote-clear`}
            style={resolveMotionStyle(MOTION.press)}
            onPress={() => props.onClearQuote?.()}
            class="w-5 h-5 rounded-full items-center justify-center hover:bg-tint-strong"
          >
            <ToneIcon name="x" size={12} class="tint-ink-secondary" />
          </Button>
        </View>
      </If>
    </View>
  );
}

/* ── Composer Effort Pill & Voice Button & Send/Stop Cluster ──────────── */

export function ComposerEffortButton(props: {
  testIDPrefix: string;
  supportedEffortLevels: ReasoningEffortLevel[];
  reasoningEffort: ReasoningEffortLevel;
  label: string;
  onCycle: () => void;
}): JSX.Element {
  const meter = () => getEffortMeterProgress(props.supportedEffortLevels, props.reasoningEffort);
  return (
    <If when={props.supportedEffortLevels.length > 0}>
      <Button
        testID={`${props.testIDPrefix}-effort-cycle`}
        accessibilityLabel={t("agent.effort.tooltip")}
        tooltip={<ToneTooltip label={t("agent.effort.tooltip")} placement="top" />}
        style={resolveMotionStyle(MOTION.press)}
        onPress={props.onCycle}
        class={`h-7 px-2 rounded-md active:scale-[0.98] flex-row items-center gap-1.5 shrink-0 ${
          props.reasoningEffort === "off"
            ? "bg-transparent hover:bg-tint-field"
            : "bg-tint-field hover:bg-tint-strong"
        }`}
      >
        <ToneIcon
          name="brain"
          size={13}
          class={props.reasoningEffort === "off" ? "tint-ink-tertiary" : "tint-foreground"}
        />
        <Text
          testID={`${props.testIDPrefix}-effort-label`}
          class={`text-xs font-medium ${
            props.reasoningEffort === "off" ? "text-ink-tertiary" : "text-foreground"
          }`}
        >
          {props.label}
        </Text>
        <View class="flex-row items-center gap-0.5">
          <Each
            of={Array.from({ length: meter().totalSteps }, (_, i) => i)}
            key={(i) => String(i)}
          >
            {(stepIdx) => (
              <View
                class={`w-1 h-1 rounded-full ${
                  stepIdx() < meter().activeSteps ? "bg-foreground" : "bg-outline"
                }`}
              />
            )}
          </Each>
        </View>
      </Button>
    </If>
  );
}

export function ComposerSubmitCluster(props: {
  testIDPrefix: string;
  stopBtnTestID?: string;
  streaming: boolean;
  canSubmit: boolean;
  streamSubmitMode: "queue" | "steer";
  hasSteer: boolean;
  hasEnqueue: boolean;
  onSteerPress: () => void;
  onEnqueuePress: () => void;
  onSendPress: () => void;
  onStopPress?: () => void;
}): JSX.Element {
  return (
    <View class="flex-row items-center gap-1.5 shrink-0">
      <If when={props.streaming && props.hasSteer && props.canSubmit}>
        <Button
          testID={`${props.testIDPrefix}-steer-btn`}
          style={resolveMotionStyle(MOTION.press)}
          onPress={props.onSteerPress}
          class={`h-7 px-2.5 rounded-full active:scale-[0.97] items-center justify-center ${
            props.streamSubmitMode === "steer"
              ? "bg-tint-strong"
              : "bg-tint-field hover:bg-tint-strong"
          }`}
        >
          <Text class="text-xs font-medium text-foreground">{t("agent.steerBtn")}</Text>
        </Button>
      </If>

      <If when={props.streaming && props.hasEnqueue && props.canSubmit}>
        <Button
          testID={`${props.testIDPrefix}-enqueue-btn`}
          style={resolveMotionStyle(MOTION.press)}
          onPress={props.onEnqueuePress}
          class="h-7 px-2.5 rounded-full bg-tint-field hover:bg-tint-strong active:scale-[0.97] items-center justify-center"
        >
          <Text class="text-xs font-medium text-foreground">{t("agent.queue.enqueue")}</Text>
        </Button>
      </If>

      <If
        when={props.streaming}
        else={
          <Button
            testID={`${props.testIDPrefix}-send-btn`}
            accessibilityLabel={t("agent.send")}
            disabled={!props.canSubmit}
            tooltip={<ToneTooltip label={t("agent.send")} shortcut="⏎" placement="top" />}
            style={resolveMotionStyle(MOTION.press)}
            onPress={props.onSendPress}
            class={`w-7 h-7 rounded-full items-center justify-center active:scale-[0.95] ${
              props.canSubmit ? "bg-primary" : "bg-tint-field"
            }`}
          >
            <ToneIcon
              name="arrow-up"
              size={14}
              class={props.canSubmit ? "tint-primary-foreground" : "tint-ink-tertiary"}
            />
          </Button>
        }
      >
        <Button
          testID={props.stopBtnTestID ?? `${props.testIDPrefix}-cancel-btn`}
          accessibilityLabel={t("agent.stop")}
          tooltip={<ToneTooltip label={t("agent.stop")} placement="top" />}
          style={resolveMotionStyle(MOTION.press)}
          onPress={() => props.onStopPress?.()}
          class="w-7 h-7 rounded-full bg-primary items-center justify-center active:scale-[0.95]"
        >
          <View class="w-2.5 h-2.5 rounded-[2px] bg-primary-foreground" />
        </Button>
      </If>
    </View>
  );
}

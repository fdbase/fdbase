/**
 * ComposerQueuePanel — Full queued follow-up message controller inside `ZCodeComposer` (ZC-25):
 * - Reorder up/down (`onMoveUp` / `onMoveDown`)
 * - Promote to front / Steer-now (`onPromote` / `onSteerNow`)
 * - Inline edit (Chinese IME safe, Enter saves, Esc cancels via `EscapeDismissStack` layer 3)
 * - Auto-pause state on stop/error with `ToneDialog` clear-or-keep confirmation
 * - GPUI-safe `ToneScrollFade` when queue exceeds 3 items
 *
 * Strict invariants:
 * - Zero Emoji, minimum `text-xs` (>=12px), fill-only rows, full zh/en bilingual copy.
 */
import { cleanup, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import { registerEscapeDismiss } from "../../lib/shortcuts";
import { appearanceMode } from "../../lib/store";
import {
  G2,
  MOTION,
  resolveMotionStyle,
  ToneBadge,
  ToneButton,
  ToneDialog,
  ToneIcon,
  ToneScrollFade,
  ToneTooltip,
} from "../../ui";
import type { QueuedMessageItem } from "./zcodeChatModel";

export type QueuePauseReason = "stopped" | "error" | "manual";

export interface ComposerQueuePanelProps {
  items: readonly QueuedMessageItem[];
  paused?: boolean;
  pauseReason?: QueuePauseReason | null;
  streaming?: boolean;
  /** External prompt flag raised when a stop/error auto-pauses a non-empty queue. */
  promptClearConfirm?: boolean;
  testIDPrefix?: string;
  onMoveUp?: (id: string) => void;
  onMoveDown?: (id: string) => void;
  onPromote?: (id: string) => void;
  onSteerNow?: (id: string) => void;
  onEdit?: (id: string, nextText: string) => void;
  onRemove?: (id: string) => void;
  onPause?: () => void;
  onResume?: () => void;
  onClearAll?: () => void;
  onDismissClearConfirm?: () => void;
}

/** Moves a queued item up or down by one slot without mutating the source array. */
export function reorderQueuedMessage(
  queue: readonly QueuedMessageItem[],
  id: string,
  direction: "up" | "down",
): QueuedMessageItem[] {
  const idx = queue.findIndex((item) => item.id === id);
  if (idx < 0) return [...queue];
  const target = direction === "up" ? idx - 1 : idx + 1;
  if (target < 0 || target >= queue.length) return [...queue];
  const next = [...queue];
  const [moved] = next.splice(idx, 1);
  next.splice(target, 0, moved);
  return next;
}

/** Moves a queued item to the front of the queue (index 0). */
export function promoteQueuedMessage(
  queue: readonly QueuedMessageItem[],
  id: string,
): QueuedMessageItem[] {
  const idx = queue.findIndex((item) => item.id === id);
  if (idx <= 0) return [...queue];
  const next = [...queue];
  const [moved] = next.splice(idx, 1);
  next.unshift(moved);
  return next;
}

/** Updates a queued item's text in place (returns unchanged copy if trimmed text is empty). */
export function updateQueuedMessageText(
  queue: readonly QueuedMessageItem[],
  id: string,
  nextText: string,
): QueuedMessageItem[] {
  const clean = nextText.trim();
  if (!clean) return [...queue];
  return queue.map((item) => (item.id === id ? { ...item, text: clean } : item));
}

export function ComposerQueuePanel(props: ComposerQueuePanelProps): JSX.Element {
  const editingId = signal<string | null>(null);
  const editDraft = signal("");
  const editComposing = signal(false);
  const clearDialogOpen = signal(false);

  const prefix = () => props.testIDPrefix ?? "composer";
  const isZh = () => resolvedLocale() === "zh-CN";

  const isDialogOpen = () =>
    (Boolean(props.promptClearConfirm) || clearDialogOpen()) && props.items.length > 0;

  const dismissClearDialog = () => {
    clearDialogOpen.set(false);
    props.onDismissClearConfirm?.();
  };

  const cancelEdit = () => {
    editingId.set(null);
    editDraft.set("");
    editComposing.set(false);
  };

  const commitEdit = () => {
    if (editComposing()) return;
    const id = editingId();
    const clean = editDraft().trim();
    if (id && clean) {
      props.onEdit?.(id, clean);
    }
    cancelEdit();
  };

  const unregisterEsc = registerEscapeDismiss(
    3,
    () => {
      if (editingId()) {
        cancelEdit();
        return true;
      }
      return false;
    },
    `${prefix()}-queue-inline-edit`,
  );

  cleanup(() => {
    unregisterEsc();
  });

  const pauseLabel = () => {
    if (props.pauseReason === "error") {
      return isZh() ? "因出错已暂停" : "Paused on error";
    }
    if (props.pauseReason === "stopped") {
      return isZh() ? "已停止并暂停" : "Paused after stop";
    }
    return isZh() ? "队列已暂停" : "Paused";
  };

  const resolvedAppearance = (): "light" | "dark" =>
    appearanceMode() === "dark" ? "dark" : "light";

  return (
    <If when={props.items.length > 0}>
      <View
        testID={`${prefix()}-queue-bar`}
        style={G2}
        class="rounded-[12px] bg-tint-group p-2 gap-1.5"
      >
        {/* Queue Header Bar */}
        <View class="flex-row flex-wrap items-center justify-between gap-2 px-0.5">
          <View class="flex-row items-center gap-1.5 min-w-0">
            <ToneIcon name="list-ordered" size={13} class="tint-ink-secondary shrink-0" />
            <Text class="text-xs font-medium text-ink-secondary tabular-nums">
              {isZh()
                ? `${t("agent.queue.label")} · ${props.items.length}`
                : `${t("agent.queue.label")} · ${props.items.length}`}
            </Text>
            <If when={Boolean(props.paused)}>
              <ToneBadge label={pauseLabel()} tone="warning" />
            </If>
          </View>

          <View class="flex-row flex-wrap items-center justify-end gap-1 shrink-0">
            <If when={Boolean(props.paused && props.onResume)}>
              <Button
                testID={`${prefix()}-queue-resume`}
                accessibilityLabel={isZh() ? "恢复队列" : "Resume queue"}
                style={resolveMotionStyle(MOTION.press)}
                onPress={() => props.onResume?.()}
                class="h-6 px-2 rounded-[8px] bg-tint-field hover:bg-tint-strong active:scale-[0.97] items-center justify-center"
              >
                <Text class="text-xs font-medium text-foreground">
                  {isZh() ? "继续发送" : "Resume"}
                </Text>
              </Button>
            </If>

            <If when={Boolean(!props.paused && props.onPause)}>
              <Button
                testID={`${prefix()}-queue-pause`}
                accessibilityLabel={isZh() ? "暂停队列" : "Pause queue"}
                style={resolveMotionStyle(MOTION.press)}
                onPress={() => props.onPause?.()}
                class="h-6 px-2 rounded-[8px] bg-transparent hover:bg-tint-field active:scale-[0.97] items-center justify-center"
              >
                <Text class="text-xs text-ink-secondary">
                  {isZh() ? "暂停" : "Pause"}
                </Text>
              </Button>
            </If>

            <If when={Boolean(props.onClearAll)}>
              <Button
                testID={`${prefix()}-queue-clear`}
                accessibilityLabel={isZh() ? "清空队列" : "Clear queue"}
                style={resolveMotionStyle(MOTION.press)}
                onPress={() => clearDialogOpen.set(true)}
                class="h-6 px-2 rounded-[8px] bg-transparent hover:bg-tint-field active:scale-[0.97] items-center justify-center"
              >
                <Text class="text-xs text-ink-secondary">
                  {isZh() ? "清空" : "Clear"}
                </Text>
              </Button>
            </If>
          </View>
        </View>

        {/* Scrollable Queue Rows */}
        <View class="relative">
          <Scroll class="max-h-[148px]" contentClass="gap-1">
            <Each of={props.items} key={(q) => q.id}>
              {(item, idx) => {
                const isEditing = () => editingId() === item().id;
                const isFirst = () => idx() === 0;
                const isLast = () => idx() === props.items.length - 1;

                return (
                  <View
                    testID={`${prefix()}-queue-item-${item().id}`}
                    style={G2}
                    class="rounded-[10px] bg-tint-field px-2.5 py-1.5 flex-row items-center justify-between gap-2"
                  >
                    <If
                      when={isEditing()}
                      else={
                        <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                          <Text class="text-xs font-mono text-ink-tertiary tabular-nums shrink-0">
                            {`#${idx() + 1}`}
                          </Text>
                          <Text class="text-xs text-foreground truncate flex-1">
                            {item().text}
                          </Text>
                        </View>
                      }
                    >
                      <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                        <Input
                          value={editDraft()}
                          autoFocus={true}
                          autoCorrect={false}
                          spellCheck={false}
                          submitBehavior="submit"
                          testID={`${prefix()}-queue-edit-input-${item().id}`}
                          accessibilityLabel={isZh() ? "编辑排队消息" : "Edit queued message"}
                          class="flex-1 h-7 px-2 rounded-[6px] bg-panel text-xs text-foreground"
                          onCompositionChange={({ composing }) => editComposing.set(composing)}
                          onChange={({ value }) => editDraft.set(value)}
                          onSubmit={() => commitEdit()}
                        />
                        <Button
                          testID={`${prefix()}-queue-edit-save-${item().id}`}
                          accessibilityLabel={t("common.save")}
                          style={resolveMotionStyle(MOTION.press)}
                          onPress={commitEdit}
                          class="w-6 h-6 rounded-[6px] bg-primary items-center justify-center shrink-0"
                        >
                          <ToneIcon name="check" size={12} class="tint-primary-foreground" />
                        </Button>
                        <Button
                          testID={`${prefix()}-queue-edit-cancel-${item().id}`}
                          accessibilityLabel={t("common.cancel")}
                          style={resolveMotionStyle(MOTION.press)}
                          onPress={cancelEdit}
                          class="w-6 h-6 rounded-[6px] hover:bg-tint-strong items-center justify-center shrink-0"
                        >
                          <ToneIcon name="x" size={12} class="tint-ink-secondary" />
                        </Button>
                      </View>
                    </If>

                    <If when={!isEditing()}>
                      <View class="flex-row items-center gap-0.5 shrink-0">
                        {/* Steer-Now (while streaming) OR Promote to Front */}
                        <If when={Boolean(props.streaming && props.onSteerNow)}>
                          <Button
                            testID={`${prefix()}-queue-steer-${item().id}`}
                            accessibilityLabel={isZh() ? "立即插话执行" : "Steer now"}
                            tooltip={
                              <ToneTooltip
                                label={isZh() ? "立即插话 (Steer)" : "Steer now"}
                                placement="top"
                              />
                            }
                            style={resolveMotionStyle(MOTION.press)}
                            onPress={() => props.onSteerNow?.(item().id)}
                            class="w-6 h-6 rounded-[6px] items-center justify-center hover:bg-tint-strong shrink-0"
                          >
                            <ToneIcon name="zap" size={12} class="tint-foreground" />
                          </Button>
                        </If>

                        <If when={Boolean(!props.streaming && props.onPromote && !isFirst())}>
                          <Button
                            testID={`${prefix()}-queue-promote-${item().id}`}
                            accessibilityLabel={isZh() ? "置顶优先发送" : "Promote to front"}
                            tooltip={
                              <ToneTooltip
                                label={isZh() ? "置顶优先" : "Promote to front"}
                                placement="top"
                              />
                            }
                            style={resolveMotionStyle(MOTION.press)}
                            onPress={() => props.onPromote?.(item().id)}
                            class="w-6 h-6 rounded-[6px] items-center justify-center hover:bg-tint-strong shrink-0"
                          >
                            <ToneIcon name="arrow-up" size={12} class="tint-ink-secondary" />
                          </Button>
                        </If>

                        <If when={Boolean(props.onMoveUp && props.items.length > 1)}>
                          <Button
                            testID={`${prefix()}-queue-up-${item().id}`}
                            disabled={isFirst()}
                            accessibilityLabel={isZh() ? "上移" : "Move up"}
                            style={resolveMotionStyle(MOTION.press)}
                            onPress={() => props.onMoveUp?.(item().id)}
                            class="w-6 h-6 rounded-[6px] items-center justify-center hover:bg-tint-strong shrink-0"
                          >
                            <ToneIcon
                              name="chevron-up"
                              size={12}
                              class={isFirst() ? "tint-ink-tertiary" : "tint-ink-secondary"}
                            />
                          </Button>
                        </If>

                        <If when={Boolean(props.onMoveDown && props.items.length > 1)}>
                          <Button
                            testID={`${prefix()}-queue-down-${item().id}`}
                            disabled={isLast()}
                            accessibilityLabel={isZh() ? "下移" : "Move down"}
                            style={resolveMotionStyle(MOTION.press)}
                            onPress={() => props.onMoveDown?.(item().id)}
                            class="w-6 h-6 rounded-[6px] items-center justify-center hover:bg-tint-strong shrink-0"
                          >
                            <ToneIcon
                              name="chevron-down"
                              size={12}
                              class={isLast() ? "tint-ink-tertiary" : "tint-ink-secondary"}
                            />
                          </Button>
                        </If>

                        <If when={Boolean(props.onEdit)}>
                          <Button
                            testID={`${prefix()}-queue-edit-${item().id}`}
                            accessibilityLabel={t("common.edit")}
                            style={resolveMotionStyle(MOTION.press)}
                            onPress={() => {
                              editingId.set(item().id);
                              editDraft.set(item().text);
                            }}
                            class="w-6 h-6 rounded-[6px] items-center justify-center hover:bg-tint-strong shrink-0"
                          >
                            <ToneIcon name="pencil" size={11} class="tint-ink-secondary" />
                          </Button>
                        </If>

                        <If when={Boolean(props.onRemove)}>
                          <Button
                            testID={`${prefix()}-queue-remove-${item().id}`}
                            accessibilityLabel={t("agent.queue.remove")}
                            style={resolveMotionStyle(MOTION.press)}
                            onPress={() => props.onRemove?.(item().id)}
                            class="w-6 h-6 rounded-[6px] items-center justify-center hover:bg-tint-strong shrink-0"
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
          </Scroll>

          <If when={props.items.length > 3}>
            <ToneScrollFade
              showTop={false}
              showBottom={true}
              height={18}
              surface="surface"
              appearance={resolvedAppearance()}
              testID={`${prefix()}-queue-fade`}
            />
          </If>
        </View>
      </View>

      {/* Auto-Pause / Clear Queue Confirmation Dialog */}
      <ToneDialog
        open={isDialogOpen()}
        role="alertdialog"
        testID={`${prefix()}-queue-clear-dialog`}
        title={isZh() ? "待发队列已暂停" : "Queued Messages Paused"}
        description={
          isZh()
            ? `当前还有 ${props.items.length} 条排队消息尚未发送。要保留为暂停状态，还是全部清空？`
            : `${props.items.length} queued message(s) remain unsent. Keep them paused or clear the queue?`
        }
        onClose={dismissClearDialog}
        footer={
          <View class="flex-row flex-wrap items-center justify-end gap-2">
            <ToneButton
              variant="secondary"
              size="sm"
              label={isZh() ? "保留暂停" : "Keep Paused"}
              testID={`${prefix()}-queue-keep-btn`}
              onPress={dismissClearDialog}
            />
            <ToneButton
              variant="danger"
              size="sm"
              label={isZh() ? "清空队列" : "Clear Queue"}
              testID={`${prefix()}-queue-clear-confirm-btn`}
              onPress={() => {
                dismissClearDialog();
                props.onClearAll?.();
              }}
            />
          </View>
        }
      />
    </If>
  );
}

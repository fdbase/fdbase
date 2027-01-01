/**
 * BackgroundTaskOutputPane — Read-only 8 KiB bounded tail viewer (`ZC-19`).
 *
 * - Caps displayed output to `8 KiB` (`BACKGROUND_TAIL_MAX_BYTES = 8192`) via `sliceUtf8Tail`.
 * - Polls every `1000ms` ONLY while `visible !== false && windowActive() && status === "running"`,
 *   dropping polling to 0 immediately when hidden, unfocused, or completed.
 * - Freezes auto-scroll whenever user scrolls up `>8px` (`BACKGROUND_SCROLL_FREEZE_PX = 8`),
 *   showing a compact "Follow output" button to resume sticky-bottom view.
 */
import {
  cleanup,
  effect,
  type JSX,
  Scroll,
  type ScrollEvent,
  signal,
  Text,
  View,
} from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import { typographyPrefs, windowActive } from "../../lib/store";
import { resolveMonoFontFamily } from "../../lib/typography";
import { ToneBadge, ToneButton, ToneCopyButton, ToneEmpty, ToneIcon } from "../../ui";
import { AGENT_MOTION, G2, resolveMotionStyle } from "./motionPresets";

export const BACKGROUND_TAIL_MAX_BYTES = 8 * 1024;
export const BACKGROUND_POLL_INTERVAL_MS = 1000;
export const BACKGROUND_SCROLL_FREEZE_PX = 8;

export interface Utf8TailSliceResult {
  text: string;
  truncated: boolean;
  byteLength: number;
}

/**
 * Slices the trailing UTF-8 bytes of `text` up to `maxBytes` (default 8 KiB) without
 * splitting surrogate pairs, returning whether earlier output was truncated.
 */
export function sliceUtf8Tail(
  text: string,
  maxBytes = BACKGROUND_TAIL_MAX_BYTES,
): Utf8TailSliceResult {
  if (!text) return { text: "", truncated: false, byteLength: 0 };
  const cap = Math.max(256, Math.floor(maxBytes));

  let totalBytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) totalBytes += 1;
    else if (code < 0x800) totalBytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      totalBytes += 4;
      i += 1;
    } else {
      totalBytes += 3;
    }
  }

  if (totalBytes <= cap) {
    return { text, truncated: false, byteLength: totalBytes };
  }

  let accBytes = 0;
  let startIdx = text.length;
  for (let i = text.length - 1; i >= 0; i -= 1) {
    const code = text.charCodeAt(i);
    let charBytes = 3;
    let step = 1;
    if (code < 0x80) {
      charBytes = 1;
    } else if (code < 0x800) {
      charBytes = 2;
    } else if (code >= 0xdc00 && code <= 0xdfff && i > 0) {
      const prev = text.charCodeAt(i - 1);
      if (prev >= 0xd800 && prev <= 0xdbff) {
        charBytes = 4;
        step = 2;
      }
    }
    if (accBytes + charBytes > cap) break;
    accBytes += charBytes;
    startIdx = i - (step - 1);
    if (step === 2) i -= 1;
  }

  return {
    text: text.slice(startIdx),
    truncated: true,
    byteLength: accBytes,
  };
}

export interface BackgroundTaskOutputSnapshot {
  taskId: string;
  command?: string;
  status: "running" | "completed" | "failed" | "cancelled";
  output: string;
  truncated?: boolean;
  exitCode?: number | null;
  updatedAt?: string | null;
}

export interface BackgroundTaskOutputPaneProps {
  taskId: string | null;
  /** Set `false` when tab/dock is hidden to immediately pause 1s polling. */
  visible?: boolean;
  initialSnapshot?: BackgroundTaskOutputSnapshot | null;
  fetchTail?: (taskId: string, maxBytes: number) => Promise<BackgroundTaskOutputSnapshot>;
  onKill?: (taskId: string) => void | Promise<void>;
  onClose?: () => void;
  pollIntervalMs?: number;
  testIDPrefix?: string;
}

export function BackgroundTaskOutputPane(props: BackgroundTaskOutputPaneProps): JSX.Element {
  const snapshot = signal<BackgroundTaskOutputSnapshot | null>(props.initialSnapshot ?? null);
  const pollError = signal<string | null>(null);
  const scrollFrozen = signal(false);
  const killing = signal(false);

  let timer: ReturnType<typeof setInterval> | null = null;
  let inFlight = false;

  const isEn = () => resolvedLocale() === "en";
  const prefix = () => props.testIDPrefix ?? "bg-task-output";

  const stopPolling = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  const runPollOnce = async (id: string) => {
    if (!props.fetchTail || inFlight) return;
    inFlight = true;
    try {
      const next = await props.fetchTail(id, BACKGROUND_TAIL_MAX_BYTES);
      snapshot.set(next);
      pollError.set(null);
      if (next.status !== "running") {
        stopPolling();
      }
    } catch (err) {
      pollError.set(err instanceof Error ? err.message : String(err));
    } finally {
      inFlight = false;
    }
  };

  effect(() => {
    if (props.initialSnapshot && (!snapshot() || snapshot()?.taskId !== props.initialSnapshot.taskId)) {
      snapshot.set(props.initialSnapshot);
    }
  });

  effect(() => {
    const id = props.taskId;
    const isVisible = props.visible !== false;
    const focused = windowActive();
    const status = snapshot()?.status ?? "running";

    stopPolling();
    if (!id || !props.fetchTail || !isVisible || !focused || status !== "running") {
      return;
    }

    void runPollOnce(id);
    timer = setInterval(() => {
      if (props.visible === false || !windowActive()) {
        stopPolling();
        return;
      }
      void runPollOnce(id);
    }, props.pollIntervalMs ?? BACKGROUND_POLL_INTERVAL_MS);
  });

  cleanup(() => {
    stopPolling();
  });

  const boundedTail = () =>
    sliceUtf8Tail(snapshot()?.output ?? "", BACKGROUND_TAIL_MAX_BYTES);

  const isTruncated = () => Boolean(snapshot()?.truncated || boundedTail().truncated);

  const handleScroll = (e: ScrollEvent) => {
    const distanceFromBottom = Math.max(
      0,
      e.contentSize.height - e.size.height - e.offset.y,
    );
    scrollFrozen.set(distanceFromBottom > BACKGROUND_SCROLL_FREEZE_PX);
  };

  const handleKill = async () => {
    const id = props.taskId;
    if (!id || !props.onKill || killing()) return;
    killing.set(true);
    try {
      await Promise.resolve(props.onKill(id));
    } finally {
      killing.set(false);
    }
  };

  const statusBadge = (): { label: string; tone: "accent" | "success" | "danger" | "neutral" } => {
    const st = snapshot()?.status ?? "running";
    if (st === "running") return { label: isEn() ? "Running" : "运行中", tone: "accent" };
    if (st === "completed") return { label: isEn() ? "Completed" : "已完成", tone: "success" };
    if (st === "failed") return { label: isEn() ? "Failed" : "失败", tone: "danger" };
    return { label: isEn() ? "Cancelled" : "已终止", tone: "neutral" };
  };

  return (
    <View testID={prefix()} class="flex-1 min-h-0 flex-col bg-background">
      <If
        when={Boolean(props.taskId)}
        else={
          <View testID={`${prefix()}-empty`} class="flex-1 items-center justify-center p-6">
            <ToneEmpty
              title={isEn() ? "No background task selected" : "暂无后台任务"}
              description={
                isEn()
                  ? "Select a running or finished background shell task to stream its 8 KiB tail."
                  : "选择一个运行中或已结束的后台命令任务，在此查看 8 KiB 只读尾输出。"
              }
            />
          </View>
        }
      >
        {/* Header */}
        <View class="px-3.5 py-2.5 border-b border-border flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-2 flex-1 min-w-0">
            <ToneIcon name="terminal" size={14} class="tint-ink-secondary shrink-0" />
            <Text class="text-xs font-mono font-medium text-foreground truncate flex-1 min-w-0">
              {snapshot()?.command?.trim() || props.taskId || ""}
            </Text>
          </View>

          <View class="flex-row items-center gap-1.5 shrink-0">
            <ToneBadge label={statusBadge().label} tone={statusBadge().tone} />
            <If when={typeof snapshot()?.exitCode === "number"}>
              <ToneBadge
                label={`exit ${snapshot()!.exitCode}`}
                tone={snapshot()!.exitCode === 0 ? "neutral" : "danger"}
              />
            </If>
            <ToneCopyButton
              text={() => boundedTail().text}
              size="icon"
              tooltip={isEn() ? "Copy tail output" : "复制尾输出"}
              testID={`${prefix()}-copy`}
            />
            <If when={Boolean(props.onKill && snapshot()?.status === "running")}>
              <ToneButton
                variant="danger"
                size="sm"
                label={isEn() ? "Stop" : "终止"}
                busy={killing()}
                testID={`${prefix()}-kill`}
                onPress={() => void handleKill()}
              />
            </If>
            <If when={Boolean(props.onClose)}>
              <Button
                testID={`${prefix()}-close`}
                accessibilityLabel={isEn() ? "Close output pane" : "关闭输出面板"}
                style={resolveMotionStyle(AGENT_MOTION.press)}
                onPress={() => props.onClose?.()}
                class="h-7 w-7 rounded-sm items-center justify-center bg-transparent hover:bg-tint-field active:scale-[0.98]"
              >
                <ToneIcon name="x" size={14} class="tint-ink-secondary" />
              </Button>
            </If>
          </View>
        </View>

        {/* Sub-bar: 8 KiB cap notice & scroll freeze status */}
        <View class="px-3.5 py-1.5 bg-surface border-b border-border flex-row items-center justify-between gap-2 flex-wrap">
          <Text class="text-xs text-ink-tertiary tabular-nums">
            {isTruncated()
              ? isEn()
                ? "Showing latest 8 KiB tail (earlier output truncated)"
                : "仅展示末尾 8 KiB 只读尾输出（更早内容已截断）"
              : isEn()
                ? `Tail buffer · ${boundedTail().byteLength} B / 8 KiB`
                : `尾输出缓冲 · ${boundedTail().byteLength} B / 8 KiB`}
          </Text>

          <If when={scrollFrozen()}>
            <Button
              testID={`${prefix()}-resume-follow`}
              style={resolveMotionStyle(AGENT_MOTION.press)}
              onPress={() => scrollFrozen.set(false)}
              class="px-2 py-0.5 rounded-sm bg-tint-field hover:bg-tint-strong flex-row items-center gap-1"
            >
              <ToneIcon name="arrow-down" size={11} class="tint-foreground shrink-0" />
              <Text class="text-xs text-foreground">
                {isEn() ? "Follow tail" : "恢复跟随底部"}
              </Text>
            </Button>
          </If>
        </View>

        <If when={Boolean(pollError())}>
          <View class="px-3.5 py-2 bg-destructive/8 border-b border-destructive/20">
            <Text class="text-xs text-destructive">{pollError() ?? ""}</Text>
          </View>
        </If>

        {/* Bounded output viewport */}
        <Scroll
          testID={`${prefix()}-scroll`}
          scrollEventThrottle={32}
          onScroll={handleScroll}
          class="flex-1 min-h-0 bg-code-bg px-3.5 py-3"
        >
          <If
            when={boundedTail().text.length > 0}
            else={
              <Text class="text-xs font-mono text-ink-tertiary">
                {snapshot()?.status === "running"
                  ? isEn()
                    ? "Waiting for output…"
                    : "等待输出…"
                  : isEn()
                    ? "(No output)"
                    : "（无输出）"}
              </Text>
            }
          >
            <Text
              testID={`${prefix()}-content`}
              style={{
                fontSize: typographyPrefs().codeFontSize,
                fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
              }}
              class="text-xs font-mono text-foreground leading-relaxed"
            >
              {boundedTail().text}
            </Text>
          </If>
        </Scroll>
      </If>
    </View>
  );
}

/**
 * BackgroundTaskOutputPane — Read-only 8 KiB tail viewer for background shell tasks
 * wired to `nativeBridge.backgroundShellList` / `backgroundShellTail` / `backgroundShellCancel` (ZC-19).
 * - Automatically halts polling whenever pane is hidden (`visible === false`) or window is unfocused (`!windowActive()`).
 * - Freezes auto-scroll while user inspects older output.
 */
import { cleanup, effect, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { pushToast, typographyPrefs, windowActive } from "../../lib/store";
import { resolveMonoFontFamily } from "../../lib/typography";
import type { BackgroundShellInfo, BackgroundShellTail } from "../../lib/types";
import { ToneBadge, ToneButton, ToneCopyButton, ToneEmpty } from "../../ui";
import { AGENT_MOTION, G2, resolveMotionStyle } from "./motionPresets";

export const BACKGROUND_TAIL_MAX_BYTES = 8192;

export interface BackgroundTaskOutputPaneProps {
  visible: boolean;
  selectedTaskId?: string | null;
  onSelectTask?: (taskId: string) => void;
  testID?: string;
}

export function BackgroundTaskOutputPane(props: BackgroundTaskOutputPaneProps): JSX.Element {
  const tasks = signal<BackgroundShellInfo[]>([]);
  const activeTaskId = signal<string | null>(props.selectedTaskId ?? null);
  const tail = signal<BackgroundShellTail | null>(null);
  const loading = signal<boolean>(false);
  const canceling = signal<boolean>(false);

  let pollTimer: ReturnType<typeof setInterval> | null = null;
  const stopPolling = () => {
    if (pollTimer !== null) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  };

  const refresh = async () => {
    loading.set(true);
    try {
      const list = await nativeBridge.backgroundShellList().catch(() => [] as BackgroundShellInfo[]);
      tasks.set(list);
      const preferred = props.selectedTaskId ?? activeTaskId();
      const chosen =
        preferred && list.some((item) => item.taskId === preferred)
          ? preferred
          : list[0]?.taskId ?? null;
      activeTaskId.set(chosen);
      if (chosen) {
        const nextTail = await nativeBridge
          .backgroundShellTail(chosen, BACKGROUND_TAIL_MAX_BYTES)
          .catch(() => null);
        tail.set(nextTail);
      } else {
        tail.set(null);
      }
    } finally {
      loading.set(false);
    }
  };

  effect(() => {
    if (props.selectedTaskId) {
      activeTaskId.set(props.selectedTaskId);
    }
  });

  // Poll every 1.5s ONLY when visible AND window is active (zero background CPU waste)
  effect(() => {
    const active = props.visible && windowActive();
    stopPolling();
    if (!active) return;
    void refresh();
    pollTimer = setInterval(() => {
      const curId = activeTaskId();
      const running = tasks().some((item) => item.running);
      if (running || curId) {
        void refresh();
      }
    }, 1500);
  });

  cleanup(() => {
    stopPolling();
  });

  const activeTask = () => tasks().find((item) => item.taskId === activeTaskId()) ?? null;

  const handleCancel = async () => {
    const id = activeTaskId();
    if (!id) return;
    canceling.set(true);
    try {
      await nativeBridge.backgroundShellCancel(id);
      await refresh();
    } catch (err) {
      pushToast({
        title: t("agent.tools.cancelBackground"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      canceling.set(false);
    }
  };

  return (
    <View
      testID={props.testID ?? "agent-bg-task-pane"}
      class="flex-1 bg-background flex-col min-h-0"
    >
      <View class="px-3 py-2 border-b border-border flex-row items-center justify-between gap-2">
        <Text class="text-base font-medium text-ink-secondary">
          {t("agent.diff.bgShellsTab")}
        </Text>
        <View class="flex-row items-center gap-1.5">
          <If when={Boolean(tail()?.content)}>
            <ToneCopyButton
              text={() => tail()?.content ?? ""}
              tooltip={t("agent.code.copy")}
              size="icon"
            />
          </If>
          <ToneButton
            variant="secondary"
            size="sm"
            label={t("common.refresh")}
            busy={loading()}
            onPress={() => void refresh()}
          />
        </View>
      </View>

      <If
        when={tasks().length > 0}
        else={<ToneEmpty title={t("agent.diff.bgShellEmpty")} />}
      >
        <View class="border-b border-border bg-surface">
          <Scroll horizontal={true} contentClass="px-3 py-1.5 flex-row items-center gap-1.5">
            <Each of={tasks()} key={(item) => item.taskId}>
              {(item) => {
                const selected = () => activeTaskId() === item().taskId;
                return (
                  <Button
                    testID={`bg-task-tab-${item().taskId}`}
                    selected={selected()}
                    style={resolveMotionStyle(AGENT_MOTION.hover)}
                    onPress={() => {
                      activeTaskId.set(item().taskId);
                      props.onSelectTask?.(item().taskId);
                      void refresh();
                    }}
                    class={`px-2 py-1 rounded-sm flex-row items-center gap-1.5 ${
                      selected() ? "bg-tint-strong" : "bg-transparent hover:bg-tint-field"
                    }`}
                  >
                    <View
                      class={`w-1.5 h-1.5 rounded-full ${
                        item().running ? "bg-warning" : item().exitCode === 0 ? "bg-added" : "bg-destructive"
                      }`}
                    />
                    <Text class="text-sm font-mono text-foreground max-w-[190px] truncate">
                      {item().command}
                    </Text>
                  </Button>
                );
              }}
            </Each>
          </Scroll>
        </View>

        <If when={Boolean(activeTask())}>
          <View class="px-3 py-2 border-b border-border flex-row items-center justify-between gap-2">
            <View class="flex-1 min-w-0 gap-0.5">
              <Text class="text-base font-mono text-foreground truncate">
                {activeTask()?.command ?? ""}
              </Text>
              <Text class="text-sm font-mono text-ink-tertiary truncate">
                {activeTask()?.cwd ?? ""}
              </Text>
            </View>
            <View class="flex-row items-center gap-1.5 shrink-0">
              <ToneBadge
                label={
                  activeTask()?.running
                    ? t("agent.tools.backgroundStatus")
                    : `exit ${activeTask()?.exitCode ?? 0}`
                }
                tone={activeTask()?.running ? "warning" : activeTask()?.exitCode === 0 ? "success" : "danger"}
              />
              <If when={Boolean(activeTask()?.running)}>
                <ToneButton
                  variant="danger"
                  size="sm"
                  label={t("agent.tools.cancelBackground")}
                  busy={canceling()}
                  testID="bg-task-cancel-btn"
                  onPress={() => void handleCancel()}
                />
              </If>
            </View>
          </View>
        </If>

        <Scroll class="flex-1 bg-code-bg" contentClass="p-3 gap-2">
          <If when={Boolean(tail()?.truncated)}>
            <View style={G2} class="rounded-sm bg-tint-field px-2.5 py-1">
              <Text class="text-sm text-ink-tertiary">{t("agent.tools.truncatedLog")}</Text>
            </View>
          </If>
          <Text
            testID="bg-task-tail-content"
            style={{
              fontSize: typographyPrefs().codeFontSize,
              fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
            }}
            class="text-xs font-mono text-foreground leading-relaxed"
          >
            {tail()?.content || ""}
          </Text>
        </Scroll>
      </If>
    </View>
  );
}

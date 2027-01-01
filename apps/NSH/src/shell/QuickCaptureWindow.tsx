/**
 * QuickCaptureWindow — Floating Quick Capture / Quick Ask overlay (`Alt+Space`).
 * - Supports `note` (saves KB page), `agent` (opens Agent Workbench with prompt), and `task` (memory/task).
 * - Preserves unsaved draft (`quickCaptureDraft` in store) when dismissed via `Esc` or backdrop click.
 * - Supports `⌘Enter` quick submit and `⌘1`/`⌘2`/`⌘3` mode switching while open.
 * - Zero hardcoded shortcut glyphs; all shortcuts come from `src/lib/shortcuts.ts`.
 */
import { cleanup, Clipboard, createMotion, type JSX, keymap, signal, Text, View } from "nsh";
import { Dialog } from "nsh/base";
import { apiClient } from "../lib/api";
import { type MessageKey, t } from "../lib/i18n";
import {
  getWorkbenchShortcutCombo,
  getWorkbenchShortcutLabel,
} from "../lib/shortcuts";
import {
  activeSpaceId,
  clearQuickCaptureDraft,
  navigate,
  pushToast,
  quickCaptureDraft,
  quickCaptureOpen,
  triggerDataRefresh,
} from "../lib/store";
import type { QuickCaptureMode } from "../lib/types";
import { G2, ToneButton, ToneInput, ToneSegmented, type ToneSegmentedItem } from "../ui";
import { ToneDictationBar } from "../ui/ToneDictationBar";
import { shellText } from "./shellHelpers";

const MODES: { id: QuickCaptureMode; labelKey: MessageKey; placeholderKey: MessageKey; ctaKey: MessageKey }[] = [
  { id: "note", labelKey: "capture.note.label", placeholderKey: "capture.note.placeholder", ctaKey: "capture.note.cta" },
  { id: "agent", labelKey: "capture.agent.label", placeholderKey: "capture.agent.placeholder", ctaKey: "capture.agent.cta" },
  { id: "task", labelKey: "capture.task.label", placeholderKey: "capture.task.placeholder", ctaKey: "capture.task.cta" },
];

export function QuickCaptureWindow(): JSX.Element {
  return (
    <If when={quickCaptureOpen()}>
      <QuickCaptureInner />
    </If>
  );
}

function QuickCaptureInner(): JSX.Element {
  const submitting = signal(false);
  const panelMotion = createMotion({
    enter: {
      keyframes: { opacity: [0, 1], scale: [0.97, 1], translateY: [6, 0] },
      spring: { stiffness: 420, damping: 34 },
    },
  });

  const mode = () => quickCaptureDraft().mode;
  const title = () => quickCaptureDraft().title;
  const body = () => quickCaptureDraft().body;

  const setMode = (next: QuickCaptureMode) =>
    quickCaptureDraft.update((prev) => ({ ...prev, mode: next }));
  const setTitle = (next: string) =>
    quickCaptureDraft.update((prev) => ({ ...prev, title: next }));
  const setBody = (next: string) =>
    quickCaptureDraft.update((prev) => ({ ...prev, body: next }));

  const activeSpec = () => MODES.find((m) => m.id === mode()) ?? MODES[0];
  const modeSegments = (): readonly ToneSegmentedItem<QuickCaptureMode>[] =>
    MODES.map((m) => ({
      value: m.id,
      label: t(m.labelKey),
      testID: `quick-capture-mode-${m.id}`,
    }));

  const pasteClipboard = async () => {
    try {
      const clip = await Clipboard.readText();
      if (clip) {
        quickCaptureDraft.update((prev) => ({
          ...prev,
          body: prev.body ? `${prev.body}\n${clip}` : clip,
        }));
      }
    } catch {
      pushToast({ title: t("capture.clipboardFailed"), severity: "warning" });
    }
  };

  const submit = async () => {
    const content = body().trim();
    if (!content || submitting()) return;
    submitting.set(true);
    try {
      const currentMode = mode();
      const spaceId = activeSpaceId();
      if (currentMode === "note") {
        const pageTitle = title().trim() || content.split("\n")[0].slice(0, 40) || t("capture.unnamedNote");
        const created = await apiClient.createKbNode(spaceId, {
          title: pageTitle,
          kind: "page",
          content_markdown: content,
        });
        clearQuickCaptureDraft();
        triggerDataRefresh();
        pushToast({ title: t("capture.savedKb"), description: pageTitle, severity: "success" });
        quickCaptureOpen.set(false);
        navigate("pages", { pageId: created.id });
      } else if (currentMode === "task") {
        await apiClient.createMemory(spaceId, { category: "context", content });
        clearQuickCaptureDraft();
        triggerDataRefresh();
        pushToast({ title: t("capture.savedMemory"), severity: "success" });
        quickCaptureOpen.set(false);
      } else {
        clearQuickCaptureDraft();
        quickCaptureOpen.set(false);
        navigate("agent", { initialPrompt: content });
      }
    } catch (err) {
      pushToast({
        title: t("common.saveFailed"),
        description: err instanceof Error ? err.message : t("common.serverUnreachable"),
        severity: "danger",
      });
    } finally {
      submitting.set(false);
    }
  };

  // Bind dialog-local shortcuts: ⌘Enter submit + ⌘1..3 mode switch + Esc close preserving draft
  const unbindDialogKeys = keymap.bind(
    {
      [getWorkbenchShortcutCombo("quick_capture.submit")]: () => {
        void submit();
      },
      [getWorkbenchShortcutCombo("quick_capture.mode_note")]: () => setMode("note"),
      [getWorkbenchShortcutCombo("quick_capture.mode_agent")]: () => setMode("agent"),
      [getWorkbenchShortcutCombo("quick_capture.mode_task")]: () => setMode("task"),
      escape: () => {
        quickCaptureOpen.set(false);
      },
    },
    { when: "always", overFocused: true },
  );
  cleanup(unbindDialogKeys);

  return (
    <Dialog
      open={true}
      animation="fade"
      accessibilityLabel={t("capture.a11y")}
      testID="quick-capture-dialog"
      backdropTestID="quick-capture-backdrop"
      backdropClass="bg-scrim"
      class="items-center justify-start pt-[16%] px-6 pointer-events-box-none"
      onOpenChange={({ open }) => {
        if (!open) quickCaptureOpen.set(false);
      }}
      onCancel={() => quickCaptureOpen.set(false)}
    >
      <View
        style={{ ...G2, ...panelMotion.style }}
        class="w-[540px] max-w-full rounded-[18px] bg-panel border border-outline shadow-tone-l p-4 gap-3"
      >
        <View class="flex-row items-center justify-between gap-2">
          <ToneSegmented
            items={modeSegments()}
            value={mode}
            onChange={(next) => setMode(next)}
          />

          <ToneButton
            variant="ghost"
            size="sm"
            label={t("capture.pasteClipboard")}
            onPress={() => void pasteClipboard()}
          />
        </View>

        <If when={mode() === "note"}>
          <ToneInput
            value={title()}
            placeholder={t("capture.titlePlaceholder")}
            testID="quick-capture-title-input"
            onChange={(v) => setTitle(v)}
          />
        </If>

        <ToneInput
          value={body()}
          multiline={true}
          autoFocus={true}
          placeholder={t(activeSpec().placeholderKey)}
          inputClass="min-h-[96px]"
          testID="quick-capture-input"
          onChange={(v) => setBody(v)}
        />

        <View class="flex-row items-center justify-between gap-2 pt-1">
          <View class="flex-row items-center gap-2">
            <ToneDictationBar
              value={() => body()}
              onChange={(next) => setBody(next)}
              onError={(msg) =>
                pushToast({
                  title: t("agent.voiceStartA11y"),
                  description: msg,
                  severity: "warning",
                })
              }
              testIDPrefix="quick-capture-dictation"
            />
            <Text class="text-xs text-ink-tertiary tabular-nums">
              {`${getWorkbenchShortcutLabel("quick_capture.submit")} ${shellText("提交", "Submit")} · ${getWorkbenchShortcutLabel("quick_capture.mode_note")}–3 ${shellText("切模式", "Mode")}`}
            </Text>
          </View>
          <View class="flex-row items-center gap-2">
            <ToneButton
              variant="ghost"
              label={t("common.cancel")}
              onPress={() => quickCaptureOpen.set(false)}
            />
            <ToneButton
              variant="primary"
              label={t(activeSpec().ctaKey)}
              busy={submitting()}
              disabled={body().trim().length === 0}
              testID="quick-capture-submit"
              onPress={() => void submit()}
            />
          </View>
        </View>
      </View>
    </Dialog>
  );
}

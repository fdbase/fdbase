/**
 * ZCodeCraftTestHarness — Focused headless GPUI harness exercising:
 * 1. `ReasoningBlock` ZCode rhythm (default-collapsed streaming capsule, live tail queue,
 *    manual expand preservation across stream completion, `!windowActive()` pause)
 * 2. `ToolGroupBlock` turn-level 「已工作 Ns」 rollup + session-scoped 200-entry LRU expand store
 * 3. `ChatMessageRow` 「引用追问」 -> `SelectionReferenceChip` pills above `ZCodeComposer`,
 *    dedup, multi-quote, remove, send-prepend, failure rollback, and streaming shortcut micro-hint
 */
import { mount, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import { windowFocused } from "../../lib/store";
import type { ChatMessage, GatewayModelItem } from "../../lib/types";
import type { SelectionReferenceItem } from "./agentTypes";
import { ChatMessageRow } from "./ChatMessageRow";
import { ReasoningBlock } from "./ReasoningBlock";
import {
  appendSelectionReference,
  prependSelectionReferences,
  removeSelectionReference,
} from "./SelectionReferenceChip";
import { ToolGroupBlock } from "./ToolGroupBlock";
import { ZCodeComposer } from "./ZCodeComposer";
import {
  createBoundedExpandStateStore,
  createSeenMotionGate,
  type UnifiedToolStep,
} from "./zcodeChatModel";

const DEMO_MODELS: GatewayModelItem[] = [
  {
    id: "claude-sonnet-4-5",
    display_name: "Claude Sonnet 4.5",
    provider_id: "anthropic",
    provider_name: "Anthropic",
    provider_kind: "anthropic",
    context_window: 200000,
    capabilities: { thinking: true, vision: true, tool_use: true },
    supported_effort_levels: ["off", "low", "medium", "high"],
    is_default: true,
  },
];

const TURN_STEPS: UnifiedToolStep[] = [
  {
    id: "st-read-1",
    name: "read_file",
    summary: "Read ReasoningBlock.tsx",
    status: "completed",
    durationMs: 220,
    output: "ok",
  },
  {
    id: "st-search-2",
    name: "core.workspace.search",
    summary: "Search ToolGroupBlock",
    status: "completed",
    durationMs: 180,
    output: "3 matches",
  },
  {
    id: "st-edit-3",
    name: "edit_file",
    summary: "Patch ZCodeComposer.tsx",
    status: "completed",
    durationMs: 410,
    filePath: "apps/NSH/src/views/agent/ZCodeComposer.tsx",
    args: '{"path":"apps/NSH/src/views/agent/ZCodeComposer.tsx"}',
    output: "patched",
  },
];

const SAMPLE_ASSISTANT_MSG: ChatMessage = {
  id: "msg-craft-asst-1",
  conversation_id: "conv-craft-1",
  role: "assistant",
  bot_name: "Claude",
  content:
    "GPUI native Collapsible with spring motion keeps frame times under 4ms.\n\nSecond paragraph details.",
  thinking: "Evaluating GPUI layout budget and bounding LRU expand store.",
  thinking_done: true,
  thinking_elapsed_ms: 1600,
  tool_calls: [
    {
      id: "tc-1",
      name: "read_file",
      summary: "Read layout spec",
      status: "completed",
      duration_ms: 300,
      output: "spec ok",
    },
    {
      id: "tc-2",
      name: "grep_search",
      summary: "Search motion presets",
      status: "completed",
      duration_ms: 200,
      output: "presets ok",
    },
  ],
  created_at: "2026-04-05T10:00:00Z",
};

function ZCodeCraftTestHarness() {
  const reasoningText = signal("Initial reasoning step A");
  const reasoningStreaming = signal(true);
  const reasoningElapsed = signal<number | null>(null);
  const composerStreaming = signal(false);
  const steerEnabled = signal(true);
  const failNextSend = signal(false);
  const selectedTextOverride = signal<string | null>(null);
  const selectionRefs = signal<SelectionReferenceItem[]>([]);
  const lastSentPayload = signal<string>("none");
  const sessionScope = signal<string>("conv-a");
  const liveTurnStreaming = signal(true);

  const expandStore = createBoundedExpandStateStore(200);
  const motionGate = createSeenMotionGate();
  motionGate.seed([SAMPLE_ASSISTANT_MSG.id]);

  const handleAddRef = (item: SelectionReferenceItem) => {
    const res = appendSelectionReference(selectionRefs(), item);
    if (res.added) selectionRefs.set(res.list);
  };

  return (
    <View testID="craft-harness" class="flex-1 bg-background flex-col p-3 gap-2">
      <View class="flex-row flex-wrap items-center gap-1.5 pb-2 border-b border-border shrink-0">
        <Button
          testID="ctrl-reasoning-next"
          onPress={() =>
            reasoningText.set("Step 1\nStep 2\nLatest bounded tail line")
          }
          class="px-2 py-1 rounded-sm bg-tint-field"
        >
          <Text class="text-sm text-foreground">NextThinking</Text>
        </Button>
        <Button
          testID="ctrl-reasoning-finish"
          onPress={() => {
            reasoningElapsed.set(1800);
            reasoningStreaming.set(false);
          }}
          class="px-2 py-1 rounded-sm bg-tint-field"
        >
          <Text class="text-sm text-foreground">FinishThinking</Text>
        </Button>
        <Button
          testID="ctrl-window-blur"
          onPress={() => windowFocused.set(false)}
          class="px-2 py-1 rounded-sm bg-tint-field"
        >
          <Text class="text-sm text-foreground">BlurWindow</Text>
        </Button>
        <Button
          testID="ctrl-window-focus"
          onPress={() => windowFocused.set(true)}
          class="px-2 py-1 rounded-sm bg-tint-field"
        >
          <Text class="text-sm text-foreground">FocusWindow</Text>
        </Button>
        <Button
          testID="ctrl-toggle-stream"
          onPress={() => composerStreaming.update((v) => !v)}
          class="px-2 py-1 rounded-sm bg-tint-field"
        >
          <Text class="text-sm text-foreground">ToggleStream</Text>
        </Button>
        <Button
          testID="ctrl-toggle-steer"
          onPress={() => steerEnabled.update((v) => !v)}
          class="px-2 py-1 rounded-sm bg-tint-field"
        >
          <Text class="text-sm text-foreground">ToggleSteer</Text>
        </Button>
        <Button
          testID="ctrl-toggle-fail-send"
          onPress={() => failNextSend.update((v) => !v)}
          class="px-2 py-1 rounded-sm bg-tint-field"
        >
          <Text class="text-sm text-foreground">ToggleFailSend</Text>
        </Button>
        <Button
          testID="ctrl-set-selection"
          onPress={() => selectedTextOverride.set("selected exact phrase from GPUI")}
          class="px-2 py-1 rounded-sm bg-tint-field"
        >
          <Text class="text-sm text-foreground">SetSelection</Text>
        </Button>
        <Button
          testID="ctrl-clear-selection"
          onPress={() => selectedTextOverride.set(null)}
          class="px-2 py-1 rounded-sm bg-tint-field"
        >
          <Text class="text-sm text-foreground">ClearSelection</Text>
        </Button>
        <Button
          testID="ctrl-switch-conv"
          onPress={() => {
            expandStore.clear();
            sessionScope.set("conv-b");
          }}
          class="px-2 py-1 rounded-sm bg-tint-field"
        >
          <Text class="text-sm text-foreground">SwitchConv</Text>
        </Button>
        <Button
          testID="ctrl-finish-live-turn"
          onPress={() => liveTurnStreaming.set(false)}
          class="px-2 py-1 rounded-sm bg-tint-field"
        >
          <Text class="text-sm text-foreground">FinishLiveTurn</Text>
        </Button>
        <Text testID="craft-sent-log" class="text-xs font-mono text-ink-secondary">
          {`sent:${lastSentPayload()}`}
        </Text>
      </View>

      <Scroll class="flex-1" contentClass="gap-3 py-1">
        <ReasoningBlock
          thinking={reasoningText()}
          streaming={reasoningStreaming()}
          elapsedMs={reasoningElapsed()}
          testIDPrefix="solo"
        />

        <ToolGroupBlock
          steps={TURN_STEPS}
          reasoning={{
            thinking: "Checked files and applied patch.",
            streaming: false,
            elapsedMs: 1200,
          }}
          hasFinalProse={true}
          expandStore={expandStore}
          sessionKey={sessionScope()}
          isLive={false}
          testIDPrefix="rollup"
        />

        <ToolGroupBlock
          steps={TURN_STEPS}
          reasoning={{
            thinking: "Live turn reasoning that user manually expands.",
            streaming: liveTurnStreaming(),
            elapsedMs: 900,
          }}
          hasFinalProse={true}
          expandStore={expandStore}
          sessionKey={sessionScope()}
          isLive={liveTurnStreaming()}
          testIDPrefix="live-turn"
        />

        <ChatMessageRow
          message={SAMPLE_ASSISTANT_MSG}
          motionGate={motionGate}
          isAtBottom={true}
          editing={false}
          isLive={false}
          isLastAssistant={true}
          busy={false}
          repoRoot="/workspace/demo"
          expandStore={expandStore}
          getSelectedText={() => selectedTextOverride()}
          onQuote={() => undefined}
          onQuoteFollowUp={handleAddRef}
          onDistillMemory={() => undefined}
          onOpenFdbUri={() => undefined}
          onStartEdit={() => undefined}
          onCancelEdit={() => undefined}
          onConfirmEdit={() => undefined}
          onServerApproval={() => undefined}
          onDreamBatchDecide={() => undefined}
          onOpenFile={() => undefined}
          onOpenBackgroundTask={() => undefined}
          onInspectSubagent={() => undefined}
          onSendToTerminal={() => undefined}
          onSaveAsPage={() => undefined}
          onRolledBack={() => undefined}
        />
      </Scroll>

      <ZCodeComposer
        testIDPrefix="craft"
        placeholder="Ask follow-up"
        accessibilityLabel="Ask follow-up"
        streaming={composerStreaming()}
        models={DEMO_MODELS}
        selectedModelId="claude-sonnet-4-5"
        selectedModelLabel="Claude Sonnet 4.5"
        supportedEffortLevels={["off", "low", "medium", "high"]}
        reasoningEffort="medium"
        selectionReferences={selectionRefs()}
        onRemoveSelectionReference={(id) =>
          selectionRefs.set(removeSelectionReference(selectionRefs(), id))
        }
        onClearSelectionReferences={() => selectionRefs.set([])}
        onRestoreSelectionReferences={(refs) => selectionRefs.set(refs)}
        onSelectModel={() => undefined}
        onCycleEffort={() => undefined}
        onEnqueue={(text) => lastSentPayload.set(`queued:${text}`)}
        onSteer={
          steerEnabled() ? (text) => lastSentPayload.set(`steered:${text}`) : undefined
        }
        onSend={async (raw) => {
          const snapshot = [...selectionRefs()];
          const payload = prependSelectionReferences(
            snapshot,
            raw,
            t("agent.quote.prefixTag"),
          );
          selectionRefs.set([]);
          if (failNextSend()) {
            throw new Error("simulated_send_failure");
          }
          lastSentPayload.set(payload);
        }}
      />
    </View>
  );
}

mount(ZCodeCraftTestHarness);

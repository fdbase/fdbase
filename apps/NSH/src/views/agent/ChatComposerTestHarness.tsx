/**
 * ChatComposerTestHarness — Isolated headless `nsh/test` mount entry for
 * `ZCodeComposer` & `SlashCommandPopover` verifying Slash filtering/execution,
 * grouped `@mention` (`bot` + `workspace` with `insertText`), attachment chips
 * & removal, Chinese IME composition guards, `draftKey` sync, empty-input `↑`,
 * `streamingStageLabel`, and zero-leak `keymap.bind` cleanup.
 */
import { keymap, mount, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import type { GatewayModelItem } from "../../lib/types";
import type { ComposerSlashCommand } from "./SlashCommandPopover";
import {
  type ComposerAttachmentItem,
  type ComposerMentionOption,
  ZCodeComposer,
} from "./ZCodeComposer";

const SAMPLE_MODELS: GatewayModelItem[] = [
  {
    id: "claude-sonnet-4-5",
    display_name: "Claude Sonnet 4.5",
    provider_id: "prov-anthropic",
    provider_name: "Anthropic",
    provider_kind: "anthropic",
    capabilities: { thinking: true, vision: true, tool_use: true },
    context_window: 200_000,
    supported_effort_levels: ["off", "low", "medium", "high"],
    default_effort: "medium",
    is_default: true,
  },
];

const SAMPLE_SLASH_COMMANDS: ComposerSlashCommand[] = [
  {
    id: "new",
    command: "/new",
    title: "新建对话",
    description: "开启新的上下文会话",
    icon: "plus",
    shortcut: "⌘N",
  },
  {
    id: "compact",
    command: "/compact",
    title: "压缩上下文",
    description: "总结历史消息并释放窗口",
    icon: "layers",
  },
  {
    id: "search",
    command: "/search",
    title: "检索会话",
    description: "按关键词查找历史消息",
    icon: "search",
  },
];

const SAMPLE_MENTIONS: ComposerMentionOption[] = [
  {
    slug: "all",
    label: "@all 全体同事",
    subtitle: "@all",
    group: "bot",
    testID: "mention-bot-all",
  },
  {
    slug: "architect",
    label: "架构师助手",
    subtitle: "@architect",
    group: "bot",
    testID: "mention-bot-architect",
  },
  {
    slug: "arch-doc",
    label: "系统架构说明",
    subtitle: "文档",
    group: "workspace",
    resourceKind: "page",
    insertText: "fdb://page/pg-arch",
    testID: "mention-ws-page-1",
  },
  {
    slug: "kpi-table",
    label: "季度指标台账表",
    subtitle: "数据表",
    group: "workspace",
    resourceKind: "table",
    insertText: "fdb://table/tb-kpi",
    testID: "mention-ws-table-1",
  },
  {
    slug: "readme",
    label: "README.md",
    subtitle: "文件",
    group: "workspace",
    resourceKind: "file",
    insertText: "fdb://file/fl-readme",
    testID: "mention-ws-file-1",
  },
];

const INITIAL_ATTACHMENTS: ComposerAttachmentItem[] = [
  {
    id: "att-img",
    name: "design.png",
    sizeBytes: 24 * 1024,
    kind: "image",
    uri: "fdb://file/att-img",
  },
  {
    id: "att-pdf",
    name: "spec.pdf",
    sizeBytes: Math.round(1.5 * 1024 * 1024),
    kind: "pdf",
    uploading: true,
    uri: "fdb://file/att-pdf",
  },
  {
    id: "att-code",
    name: "main.rs",
    sizeBytes: 512,
    kind: "code",
  },
];

function ChatComposerTestHarness() {
  const activeKeyBinds = signal<number>(0);
  const lastLog = signal<string>("ready");
  const sendCount = signal<number>(0);
  const editLastCount = signal<number>(0);
  const pickAttachCount = signal<number>(0);
  const editLastEnabled = signal<boolean>(false);
  const streaming = signal<boolean>(false);
  const streamingStageLabel = signal<string | null>(null);
  const otherInputVal = signal<string>("");

  const activeDraftKey = signal<string>("thread-a");
  const drafts = signal<Record<string, string>>({
    "thread-a": "草稿 A 初始",
    "thread-b": "线程 B 草稿",
    "thread-c": "",
  });

  const attachments = signal<ComposerAttachmentItem[]>(INITIAL_ATTACHMENTS);

  // Track active keymap.bind() registrations to verify zero leaked listeners
  const km = keymap as unknown as { bind: (...args: unknown[]) => unknown };
  const origBind = km.bind.bind(keymap);
  let bindCount = 0;
  try {
    km.bind = (...args: unknown[]) => {
      const unbind = origBind(...args);
      bindCount += 1;
      queueMicrotask(() => activeKeyBinds.set(bindCount));
      let released = false;
      return () => {
        if (!released) {
          released = true;
          bindCount = Math.max(0, bindCount - 1);
          queueMicrotask(() => activeKeyBinds.set(bindCount));
        }
        if (typeof unbind === "function") {
          (unbind as () => void)();
        }
      };
    };
  } catch {
    // fallback if keymap object is frozen
  }

  return (
    <View testID="composer-harness" class="flex-1 bg-background flex-col justify-between p-4">
      <View class="gap-2">
        <View class="flex-row flex-wrap items-center gap-1.5">
          <Button
            testID="harness-thread-a"
            onPress={() => activeDraftKey.set("thread-a")}
            class="px-2.5 py-1 rounded-[8px] bg-tint-field"
          >
            <Text class="text-xs text-foreground">Thread A</Text>
          </Button>
          <Button
            testID="harness-thread-b"
            onPress={() => activeDraftKey.set("thread-b")}
            class="px-2.5 py-1 rounded-[8px] bg-tint-field"
          >
            <Text class="text-xs text-foreground">Thread B</Text>
          </Button>
          <Button
            testID="harness-thread-c"
            onPress={() => activeDraftKey.set("thread-c")}
            class="px-2.5 py-1 rounded-[8px] bg-tint-field"
          >
            <Text class="text-xs text-foreground">Thread C</Text>
          </Button>
          <Button
            testID="harness-toggle-edit-last"
            onPress={() => editLastEnabled.update((v) => !v)}
            class="px-2.5 py-1 rounded-[8px] bg-tint-field"
          >
            <Text class="text-xs text-foreground">Toggle EditLast</Text>
          </Button>
          <Button
            testID="harness-toggle-streaming"
            onPress={() => {
              const next = !streaming();
              streaming.set(next);
              streamingStageLabel.set(next ? "正在调用工具 · 2.4s" : null);
            }}
            class="px-2.5 py-1 rounded-[8px] bg-tint-field"
          >
            <Text class="text-xs text-foreground">Toggle Streaming</Text>
          </Button>
          <Input
            testID="harness-other-input"
            value={otherInputVal()}
            placeholder="other"
            onChange={({ value }) => otherInputVal.set(value)}
            class="w-[100px] h-7 px-2 rounded-[8px] bg-tint-field text-xs text-foreground"
          />
        </View>

        <View class="flex-row flex-wrap items-center gap-3">
          <Text testID="harness-keybinds" class="text-xs font-mono text-ink-tertiary">
            {`keybinds:${activeKeyBinds()}`}
          </Text>
          <Text testID="harness-log" class="text-xs font-mono text-ink-secondary">
            {`log:${lastLog()}`}
          </Text>
          <Text testID="harness-send-count" class="text-xs font-mono text-ink-secondary">
            {`sent:${sendCount()}`}
          </Text>
          <Text testID="harness-edit-count" class="text-xs font-mono text-ink-secondary">
            {`editLast:${editLastCount()}`}
          </Text>
          <Text testID="harness-pick-count" class="text-xs font-mono text-ink-secondary">
            {`pickAttach:${pickAttachCount()}`}
          </Text>
        </View>
      </View>

      <ZCodeComposer
        testIDPrefix="cmp"
        placeholder="输入消息，输入 / 快捷命令或 @ 提及…"
        accessibilityLabel="消息输入框"
        draftKey={activeDraftKey()}
        draftValue={drafts()[activeDraftKey()] ?? ""}
        onDraftChange={(text, key) => {
          const targetKey = key ?? activeDraftKey();
          drafts.update((prev) => ({ ...prev, [targetKey]: text }));
        }}
        streaming={streaming()}
        streamingStageLabel={streamingStageLabel()}
        models={SAMPLE_MODELS}
        selectedModelId="claude-sonnet-4-5"
        selectedModelLabel="Claude Sonnet 4.5"
        supportedEffortLevels={["off", "low", "medium", "high"]}
        reasoningEffort="medium"
        attachments={attachments()}
        mentionOptions={SAMPLE_MENTIONS}
        autoMentionTrigger={true}
        slashCommands={SAMPLE_SLASH_COMMANDS}
        onExecuteSlashCommand={(cmd, args) => {
          lastLog.set(`slash:${cmd.id}:${args}`);
        }}
        onPickAttachment={() => {
          pickAttachCount.update((n) => n + 1);
          lastLog.set(`pickAttachment:${pickAttachCount()}`);
        }}
        onRemoveAttachment={(id) => {
          attachments.update((list) => list.filter((item) => item.id !== id));
          lastLog.set(`removeAttachment:${id}`);
        }}
        onEditLastUserMessage={
          editLastEnabled()
            ? () => {
                editLastCount.update((n) => n + 1);
                lastLog.set(`editLast:${editLastCount()}`);
              }
            : undefined
        }
        onSelectModel={() => undefined}
        onCycleEffort={() => undefined}
        onSend={(text) => {
          sendCount.update((n) => n + 1);
          lastLog.set(`send:${text}`);
        }}
        onStop={() => {
          streaming.set(false);
          streamingStageLabel.set(null);
          lastLog.set("stop");
        }}
      />
    </View>
  );
}

mount(ChatComposerTestHarness);

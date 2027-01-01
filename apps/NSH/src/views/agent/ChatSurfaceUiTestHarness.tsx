/**
 * ChatSurfaceUiTestHarness — Headless `nsh/test` mount entry for verifying
 * `ChatEmptyHero`, `MessageEditCard`, `StreamStatusStrip`, and `ThreadSearchHitList`.
 */
import { keymap, mount, Scroll, signal, Text, View } from "nsh";
import { ToneButton } from "../../ui";
import { ChatEmptyHero, type QuickPromptItem } from "./ChatEmptyHero";
import { MessageEditCard } from "./MessageEditCard";
import { type StreamStage, StreamStatusStrip } from "./StreamStatusStrip";
import { type ThreadSearchHit, ThreadSearchHitList } from "./ThreadSearchHitList";

const SAMPLE_PROMPTS: QuickPromptItem[] = [
  {
    id: "review",
    label: "审阅当前改动",
    prompt: "请检查工作区中的未提交变更并指出风险",
    hint: "快速梳理 diff",
  },
  {
    id: "tests",
    label: "补齐边界测试",
    prompt: "为最近修改的模块补充回归单元测试",
  },
];

const SAMPLE_HITS: ThreadSearchHit[] = [
  {
    id: "hit-title",
    conversationId: "conv-1",
    conversationTitle: "架构迁移方案",
    matchedIn: "title",
    updatedAt: "2026-05-01T09:30:00Z",
  },
  {
    id: "hit-msg",
    conversationId: "conv-2",
    conversationTitle: "桌面端性能排查",
    snippet: "建议将架构迁移拆分为可独立验证的小切片",
    matchedIn: "message",
    updatedAt: "2026-05-01T10:15:00Z",
  },
];

function ChatSurfaceUiTestHarness() {
  const lastLog = signal("ready");
  const activeKeyBinds = signal(0);

  const editOpen = signal(false);
  const editBusy = signal(false);
  const editInitial = signal("原始消息内容");

  const streamStage = signal<StreamStage>("thinking");
  const streamElapsed = signal<number | undefined>(4.5);
  const streamTool = signal<string | undefined>(undefined);
  const streamQueued = signal<number | undefined>(0);

  const searchLoading = signal(false);
  const searchQuery = signal("架构迁移");
  const searchHits = signal<ThreadSearchHit[]>(SAMPLE_HITS);
  const activeConvId = signal<string | null>("conv-1");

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
        if (typeof unbind === "function") (unbind as () => void)();
      };
    };
  } catch {
    // Fallback if keymap object is non-configurable
  }

  return (
    <View testID="surface-harness" class="flex-1 bg-background flex-col">
      <View class="px-3 py-2 bg-chrome border-b border-border flex-row flex-wrap items-center justify-between gap-2">
        <View class="flex-row flex-wrap items-center gap-1.5">
          <ToneButton
            size="sm"
            variant="secondary"
            label="打开编辑"
            testID="harness-open-edit"
            onPress={() => {
              editBusy.set(false);
              editInitial.set("原始消息内容");
              editOpen.set(true);
            }}
          />
          <ToneButton
            size="sm"
            variant="ghost"
            label="切换忙碌"
            testID="harness-toggle-busy"
            onPress={() => editBusy.update((v) => !v)}
          />
          <ToneButton
            size="sm"
            variant="ghost"
            label="阶段:工具"
            testID="harness-stage-tooling"
            onPress={() => {
              streamStage.set("tooling");
              streamTool.set("workspace.read_file");
              streamElapsed.set(65);
              streamQueued.set(2);
            }}
          />
          <ToneButton
            size="sm"
            variant="ghost"
            label="阶段:回复"
            testID="harness-stage-responding"
            onPress={() => {
              streamStage.set("responding");
              streamTool.set(undefined);
              streamElapsed.set(12);
              streamQueued.set(0);
            }}
          />
          <ToneButton
            size="sm"
            variant="ghost"
            label="阶段:排队"
            testID="harness-stage-queued"
            onPress={() => {
              streamStage.set("queued");
              streamTool.set(undefined);
              streamElapsed.set(undefined);
              streamQueued.set(3);
            }}
          />
          <ToneButton
            size="sm"
            variant="ghost"
            label="搜索加载"
            testID="harness-search-loading"
            onPress={() => searchLoading.set(true)}
          />
          <ToneButton
            size="sm"
            variant="ghost"
            label="搜索为空"
            testID="harness-search-empty"
            onPress={() => {
              searchLoading.set(false);
              searchQuery.set("不存在关键词");
              searchHits.set([]);
            }}
          />
          <ToneButton
            size="sm"
            variant="ghost"
            label="搜索还原"
            testID="harness-search-reset"
            onPress={() => {
              searchLoading.set(false);
              searchQuery.set("架构迁移");
              searchHits.set(SAMPLE_HITS);
            }}
          />
        </View>
        <View class="flex-row items-center gap-3">
          <Text testID="harness-keybinds" class="text-xs font-mono text-ink-tertiary">
            {`keybinds:${activeKeyBinds()}`}
          </Text>
          <Text testID="harness-log" class="text-xs font-mono text-ink-secondary">
            {`log:${lastLog()}`}
          </Text>
        </View>
      </View>

      <Scroll class="flex-1" contentClass="p-5 gap-6 items-center">
        <View class="w-full max-w-[780px] gap-5">
          <ChatEmptyHero
            greeting="今天想一起完成什么？"
            engineLabel="Claude Sonnet 4.5"
            workspaceHint="fdbase · main"
            prompts={SAMPLE_PROMPTS}
            testIDPrefix="hero-test"
            onSelectPrompt={(prompt, item) => lastLog.set(`prompt:${item.id}:${prompt}`)}
          />

          <StreamStatusStrip
            stage={streamStage()}
            elapsedSec={streamElapsed()}
            toolName={streamTool()}
            queuedCount={streamQueued()}
            testIDPrefix="stream-test"
            onOpenInspector={() => lastLog.set("inspector:open")}
          />

          <If when={editOpen()}>
            <MessageEditCard
              initialContent={editInitial()}
              busy={editBusy()}
              testIDPrefix="edit-test"
              onConfirm={(next) => {
                lastLog.set(`edit:confirm:${next}`);
                editOpen.set(false);
              }}
              onCancel={() => {
                lastLog.set("edit:cancel");
                editOpen.set(false);
              }}
            />
          </If>

          <ThreadSearchHitList
            hits={searchHits()}
            loading={searchLoading()}
            query={searchQuery()}
            activeConversationId={activeConvId()}
            testIDPrefix="hits-test"
            onSelectConversation={(convId, hit) => {
              activeConvId.set(convId);
              lastLog.set(`hit:${convId}:${hit.matchedIn}`);
            }}
          />
        </View>
      </Scroll>
    </View>
  );
}

mount(ChatSurfaceUiTestHarness);

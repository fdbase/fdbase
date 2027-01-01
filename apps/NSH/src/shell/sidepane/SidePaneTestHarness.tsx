/**
 * SidePaneTestHarness — Headless `nsh test` mount entry for `WorkbenchShell` + `SidePaneHost`,
 * `SidePaneNewTabLauncher`, `SidePaneTabOverview`, `SidePaneQuickChatPane`, and `plugin_view`.
 */
import { mount, signal, Text, View } from "nsh";
import { setNativeBridgeForTest } from "../../lib/native";
import {
  activeRoute,
  activeSpaceId,
  navigate,
  servers,
  setExtensionSlotContributions,
  spaces,
  syncSpacePluginEnabled,
} from "../../lib/store";
import { ToneButton } from "../../ui";
import { WorkbenchShell } from "../WorkbenchShell";
import {
  activeSidePaneTab,
  effectiveSidePaneVisible,
  isSidePaneSuspended,
  openSidePaneTab,
  registerSidePaneRecommendationProvider,
  registerSidePaneRenderer,
  resetSidePaneForTest,
  resetSidePaneRegistryForTest,
  setActiveSessionScope,
  sidePaneFullscreen,
  sidePaneOpen,
  togglePinTab,
  visibleSidePaneTabs,
} from "./index";

function SidePaneHarness() {
  resetSidePaneForTest();
  resetSidePaneRegistryForTest();
  navigate("home");
  spaces.set([
    {
      id: "default",
      name: "",
      slug: "personal",
      enabled_plugins: [
        "core.workspace",
        "core.chat",
        "core.tables",
        "core.bots",
        "core.meetings",
        "core.workflows",
        "core.calendar",
        "core.agent.harness",
      ],
    },
  ]);
  servers.set([
    {
      id: "local",
      name: "",
      origin: "http://127.0.0.1:8787",
      isLocal: true,
      hasToken: true,
      allowLocalCli: true,
      allowLocalLlm: true,
      allowComputeNode: true,
    },
  ]);
  activeSpaceId.set("default");
  setExtensionSlotContributions([]);

  const showLiveRecs = signal(false);
  const terminalMountCount = signal(0);

  setNativeBridgeForTest({
    trustList: async () => [
      { path: "/workspace/demo", label: "demo", level: "standard", addedAt: "2027-01-01T00:00:00Z" },
    ],
    workspaceListDir: async () => [
      { name: "README.md", path: "README.md", isDir: false, sizeBytes: 120 },
      { name: "app.ts", path: "src/app.ts", isDir: false, sizeBytes: 340 },
    ],
  });

  registerSidePaneRenderer("git_diff", (ctx) => (
    <View testID="mock-diff-pane" class="flex-1 p-4">
      <Text class="text-sm text-foreground">{`diff-pane:${ctx.tab.key}`}</Text>
    </View>
  ));

  registerSidePaneRenderer("terminal", (ctx) => {
    queueMicrotask(() => terminalMountCount.update((n) => n + 1));
    return (
      <View testID="mock-terminal-pane" class="flex-1 p-4">
        <Text class="text-sm text-foreground">{`term-pane:${ctx.tab.key}`}</Text>
      </View>
    );
  });

  registerSidePaneRenderer("workspace_doc", (ctx) => (
    <View testID="mock-doc-pane" class="flex-1 p-4">
      <Text class="text-sm text-foreground">{`doc-pane:${ctx.tab.title}`}</Text>
    </View>
  ));

  registerSidePaneRecommendationProvider("harness-live-recs", () => {
    if (!showLiveRecs()) return [];
    return [
      {
        id: "rec-dirty-diff",
        kind: "git_diff",
        title: "当前变更",
        subtitle: "3 files",
        badge: "+24 -5",
        icon: "git-branch",
        priority: 10,
        descriptor: {
          key: "git_diff:session",
          kind: "git_diff",
          title: "变更",
          scope: "session",
        },
      },
    ];
  });

  return (
    <WorkbenchShell
      renderMain={() => (
        <View testID="sp-harness-main" class="flex-1 p-4 gap-2">
          <View class="flex-row flex-wrap gap-2">
            <Text testID="sp-state-route" class="text-xs">{`route:${activeRoute()}`}</Text>
            <Text testID="sp-state-open" class="text-xs">{`open:${String(sidePaneOpen())}|vis:${String(effectiveSidePaneVisible())}|susp:${String(isSidePaneSuspended())}|fs:${String(sidePaneFullscreen())}`}</Text>
            <Text testID="sp-state-tabs" class="text-xs">{`tabs:${visibleSidePaneTabs().map((t) => t.key).join(",")}`}</Text>
            <Text testID="sp-state-active" class="text-xs">{`active:${activeSidePaneTab()?.key ?? "none"}`}</Text>
            <Text testID="sp-state-term-mounts" class="text-xs">{`termMounts:${terminalMountCount()}`}</Text>
          </View>

          <View class="flex-row flex-wrap gap-1.5">
            <ToneButton
              variant="secondary"
              size="sm"
              label="启用推荐"
              testID="sp-enable-recs"
              onPress={() => showLiveRecs.set(true)}
            />
            <ToneButton
              variant="secondary"
              size="sm"
              label="挂载扩展"
              testID="sp-mount-ext"
              onPress={() =>
                setExtensionSlotContributions([
                  {
                    pluginId: "ext-auth-browser",
                    pluginName: "Auth Browser",
                    slot: "detail_inspector",
                    node: { type: "card", title: "Auth Browser Card", subtitle: "Installed extension" },
                  },
                ])
              }
            />
            <ToneButton
              variant="secondary"
              size="sm"
              label="开文档"
              testID="sp-open-doc"
              onPress={() =>
                openSidePaneTab({
                  key: "fdb://page/doc-1",
                  kind: "workspace_doc",
                  title: "架构文档",
                  scope: "workspace",
                })
              }
            />
            <ToneButton
              variant="secondary"
              size="sm"
              label="开终端"
              testID="sp-open-term"
              onPress={() =>
                openSidePaneTab({
                  key: "terminal:default",
                  kind: "terminal",
                  title: "终端",
                  scope: "workspace",
                })
              }
            />
            <ToneButton
              variant="secondary"
              size="sm"
              label="切Agent并开Session变更"
              testID="sp-open-session-diff"
              onPress={() => {
                navigate("agent");
                setActiveSessionScope("conv-A");
                openSidePaneTab({
                  key: "git_diff:session",
                  kind: "git_diff",
                  title: "变更 A",
                  scope: "session",
                  sessionId: "conv-A",
                });
              }}
            />
            <ToneButton
              variant="secondary"
              size="sm"
              label="固定当前Tab"
              testID="sp-pin-active"
              onPress={() => {
                const cur = activeSidePaneTab();
                if (cur) togglePinTab(cur.id);
              }}
            />
            <ToneButton
              variant="secondary"
              size="sm"
              label="关闭Workspace父插件"
              testID="sp-disable-workspace"
              onPress={() => syncSpacePluginEnabled("default", "core.workspace", false)}
            />
            <ToneButton
              variant="secondary"
              size="sm"
              label="去设置页"
              testID="sp-go-settings"
              onPress={() => navigate("settings")}
            />
            <ToneButton
              variant="secondary"
              size="sm"
              label="回主页"
              testID="sp-go-home"
              onPress={() => navigate("home")}
            />
          </View>
        </View>
      )}
    />
  );
}

mount(SidePaneHarness);

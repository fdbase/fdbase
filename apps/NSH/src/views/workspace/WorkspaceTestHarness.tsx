/**
 * Isolated headless test harness for Knowledge & Data Workbench views (`nsh/test`).
 * Mocks `fdbase-native` via `setNativeBridgeMock` while real HTTP calls go through
 * `nsh/test`'s `open(..., { network })` stubs to test exact OpenAPI paths & DTO mapping.
 */
import { effect, mount, signal, Text, View } from "nsh";
import { setNativeBridgeMock } from "../../lib/native";
import { activeRoute, activeRouteParams, navigate } from "../../lib/store";
import { ToneButton, ToneToastHost } from "../../ui";
import { FilesView } from "../FilesView";
import { HomeView } from "../HomeView";
import { MemoryView } from "../MemoryView";
import { PagesView } from "../PagesView";
import { TablesView } from "../TablesView";
import { WorkspaceView } from "../WorkspaceView";

setNativeBridgeMock({
  trustList: async () => [
    { path: "/workspace/demo", level: "standard", label: "测试目录" },
  ],
  workspaceListDir: async () => [
    {
      name: "guide.md",
      path: "guide.md",
      isDir: false,
      sizeBytes: 320,
      modifiedAt: "2026-04-02T10:00:00.000Z",
    },
    {
      name: "app.ts",
      path: "app.ts",
      isDir: false,
      sizeBytes: 180,
      modifiedAt: "2026-04-02T09:00:00.000Z",
    },
  ],
  workspaceReadFile: async (_root, relPath) => {
    if (relPath === "guide.md") {
      return { content: "# 本地指南\n\n测试 Markdown 内容。", truncated: false };
    }
    return { content: "export const ready = true;\n", truncated: false };
  },
});

type HarnessPane = "home" | "workspace" | "pages" | "tables" | "files" | "memory";

function WorkspaceTestHarness() {
  const ready = signal(true);
  const isolatedPane = signal<HarnessPane | null>(null);

  // Sync harness pane only when code inside views changes `activeRoute`/`activeRouteParams`
  // (avoid subscribing to `isolatedPane()` so explicit harness isolation buttons aren't immediately cleared).
  let lastRoute = activeRoute();
  let lastParams = activeRouteParams();
  effect(() => {
    const route = activeRoute();
    const params = activeRouteParams();
    if (route !== lastRoute || params !== lastParams) {
      lastRoute = route;
      lastParams = params;
      void Promise.resolve().then(() => isolatedPane.set(null));
    }
  });

  const activePane = (): HarnessPane => {
    const override = isolatedPane();
    if (override) return override;
    const r = activeRoute();
    if (r === "workspace" || r === "pages" || r === "tables" || r === "files") {
      return "workspace";
    }
    if (r === "memory") return "memory";
    return "home";
  };

  return (
    <View class="flex-1 bg-background flex-col" testID="workspace-harness">
      <View class="flex-row items-center gap-1.5 px-3 py-2 border-b border-border bg-surface">
        <ToneButton
          label="首页"
          size="sm"
          variant="ghost"
          testID="harness-nav-home"
          onPress={() => {
            navigate("home");
            isolatedPane.set("home");
          }}
        />
        <ToneButton
          label="知识库"
          size="sm"
          variant="ghost"
          testID="harness-nav-workspace"
          onPress={() => {
            navigate("workspace");
            isolatedPane.set("workspace");
          }}
        />
        <ToneButton
          label="文档"
          size="sm"
          variant="ghost"
          testID="harness-nav-pages"
          onPress={() => {
            navigate("pages");
            isolatedPane.set("pages");
          }}
        />
        <ToneButton
          label="表格"
          size="sm"
          variant="ghost"
          testID="harness-nav-tables"
          onPress={() => {
            navigate("tables");
            isolatedPane.set("tables");
          }}
        />
        <ToneButton
          label="文件"
          size="sm"
          variant="ghost"
          testID="harness-nav-files"
          onPress={() => {
            isolatedPane.set("files");
          }}
        />
        <ToneButton
          label="记忆"
          size="sm"
          variant="ghost"
          testID="harness-nav-memory"
          onPress={() => {
            navigate("memory");
            isolatedPane.set("memory");
          }}
        />
        <Text class="text-xs text-ink-tertiary ml-auto" testID="harness-route">
          {`active:${activeRoute()}`}
        </Text>
      </View>

      <If when={ready()}>
        <View class="flex-1 overflow-hidden">
          <If when={activePane() === "home"}>
            <HomeView />
          </If>
          <If when={activePane() === "workspace"}>
            <WorkspaceView />
          </If>
          <If when={activePane() === "pages"}>
            <PagesView />
          </If>
          <If when={activePane() === "tables"}>
            <TablesView />
          </If>
          <If when={activePane() === "files"}>
            <FilesView />
          </If>
          <If when={activePane() === "memory"}>
            <MemoryView />
          </If>
        </View>
      </If>

      <ToneToastHost />
    </View>
  );
}

mount(WorkspaceTestHarness);

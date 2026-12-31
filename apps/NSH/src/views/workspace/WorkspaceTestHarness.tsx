/**
 * Isolated headless test harness for Knowledge & Data Workbench views (`nsh/test`).
 * Mocks `fdbase-native` via `setNativeBridgeMock` while real HTTP calls go through
 * `nsh/test`'s `open(..., { network })` stubs to test exact OpenAPI paths & DTO mapping.
 */
import { mount, signal, Text, View } from "nsh";
import { setNativeBridgeMock } from "../../lib/native";
import { activeRoute, navigate } from "../../lib/store";
import { ToneButton, ToneToastHost } from "../../ui";
import { FilesView } from "../FilesView";
import { HomeView } from "../HomeView";
import { MemoryView } from "../MemoryView";
import { PagesView } from "../PagesView";
import { TablesView } from "../TablesView";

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

function WorkspaceTestHarness() {
  const ready = signal(true);
  return (
    <View class="flex-1 bg-background flex-col" testID="workspace-harness">
      <View class="flex-row items-center gap-1.5 px-3 py-2 border-b border-border bg-surface">
        <ToneButton
          label="首页"
          size="sm"
          variant="ghost"
          testID="harness-nav-home"
          onPress={() => navigate("home")}
        />
        <ToneButton
          label="文档"
          size="sm"
          variant="ghost"
          testID="harness-nav-pages"
          onPress={() => navigate("pages")}
        />
        <ToneButton
          label="表格"
          size="sm"
          variant="ghost"
          testID="harness-nav-tables"
          onPress={() => navigate("tables")}
        />
        <ToneButton
          label="文件"
          size="sm"
          variant="ghost"
          testID="harness-nav-files"
          onPress={() => navigate("files")}
        />
        <ToneButton
          label="记忆"
          size="sm"
          variant="ghost"
          testID="harness-nav-memory"
          onPress={() => navigate("memory")}
        />
        <Text class="text-xs text-ink-tertiary ml-auto" testID="harness-route">
          {`active:${activeRoute()}`}
        </Text>
      </View>

      <If when={ready()}>
        <View class="flex-1 overflow-hidden">
          <If when={activeRoute() === "home"}>
            <HomeView />
          </If>
          <If when={activeRoute() === "pages"}>
            <PagesView />
          </If>
          <If when={activeRoute() === "tables"}>
            <TablesView />
          </If>
          <If when={activeRoute() === "files"}>
            <FilesView />
          </If>
          <If when={activeRoute() === "memory"}>
            <MemoryView />
          </If>
        </View>
      </If>

      <ToneToastHost />
    </View>
  );
}

mount(WorkspaceTestHarness);

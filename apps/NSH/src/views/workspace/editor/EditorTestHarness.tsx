/**
 * Isolated headless test harness for `PagesView` and embedded `PageEditorCanvas` (`nsh/test`).
 */
import { mount, signal, Text, View } from "nsh";
import { ToneButton, ToneToastHost } from "../../../ui";
import { PageEditorCanvas, PagesView } from "../../PagesView";

function EditorTestHarness() {
  const mode = signal<"standalone" | "embedded">("standalone");
  const controlledPageId = signal<string | null>("doc-1");
  const lastSelectedByChild = signal<string>("");
  const lastOpenedEmbed = signal<string>("");

  return (
    <View class="flex-1 bg-background flex-col" testID="editor-harness">
      <View class="flex-row items-center gap-2 px-3 py-1.5 border-b border-border bg-surface">
        <ToneButton
          label="Standalone"
          size="sm"
          variant="ghost"
          testID="harness-mode-standalone"
          onPress={() => mode.set("standalone")}
        />
        <ToneButton
          label="Embedded"
          size="sm"
          variant="ghost"
          testID="harness-mode-embedded"
          onPress={() => mode.set("embedded")}
        />
        <ToneButton
          label="Switch doc-2"
          size="sm"
          variant="ghost"
          testID="harness-switch-doc-2"
          onPress={() => controlledPageId.set("doc-2")}
        />
        <Text class="text-xs text-ink-tertiary" testID="harness-selected-cb">
          {`selected:${lastSelectedByChild()}`}
        </Text>
        <Text class="text-xs text-ink-tertiary" testID="harness-embed-cb">
          {`embed:${lastOpenedEmbed()}`}
        </Text>
      </View>

      <View class="flex-1 overflow-hidden">
        <If when={mode() === "standalone"}>
          <PagesView />
        </If>
        <If when={mode() === "embedded"}>
          <PageEditorCanvas
            pageId={controlledPageId()}
            hideSidebar={true}
            onSelectPageId={(id) => {
              lastSelectedByChild.set(id);
              controlledPageId.set(id);
            }}
            onOpenEmbedUri={(uri) => {
              lastOpenedEmbed.set(uri);
            }}
          />
        </If>
      </View>

      <ToneToastHost />
    </View>
  );
}

mount(EditorTestHarness);

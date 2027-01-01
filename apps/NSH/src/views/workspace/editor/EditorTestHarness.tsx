/**
 * Isolated headless test harness for `PagesView`, embedded `PageEditorCanvas`,
 * and standalone editor polish components (`EmptyPageStarter`, `ImageLightboxModal`,
 * `PageVersionHistoryModal`, `EmbedNodeView`, `SelectionBubbleBar` W27 AI).
 */
import { mount, Scroll, signal, Text, View } from "nsh";
import { ToneButton, ToneToastHost } from "../../../ui";
import { PageEditorCanvas, PagesView } from "../../PagesView";
import { EMPTY_SELECTION_FORMAT } from "./editorHelpers";
import { EmbedNodeView, type FdbEmbedSpec } from "./EmbedNodeView";
import { EmptyPageStarter } from "./EmptyPageStarter";
import { ImageLightboxModal } from "./ImageLightboxModal";
import {
  type PageVersionDetail,
  PageVersionHistoryModal,
  type PageVersionSummary,
} from "./PageVersionHistoryModal";
import { SelectionBubbleBar, type SelectionAiAction } from "./SelectionBubbleBar";

const MOCK_VERSIONS: readonly PageVersionSummary[] = [
  {
    id: "ver-2",
    version_num: 2,
    title: "规格草案 v2",
    char_count: 42,
    created_at: "2026-05-01T10:30:00.000Z",
    created_by: "alice",
  },
  {
    id: "ver-1",
    version_num: 1,
    title: "规格草案 v1",
    char_count: 18,
    created_at: "2026-05-01T09:00:00.000Z",
    created_by: "bob",
  },
];

const MOCK_VERSION_DETAILS: Record<string, PageVersionDetail> = {
  "ver-2": {
    ...MOCK_VERSIONS[0],
    content_md: "# 规格草案\n\n新增 W18 版本回溯说明。\n",
  },
  "ver-1": {
    ...MOCK_VERSIONS[1],
    content_md: "# 规格草案\n\n初始版本内容。\n",
  },
};

function EditorTestHarness() {
  const mode = signal<"standalone" | "embedded" | "components">("standalone");
  const controlledPageId = signal<string | null>("doc-1");
  const lastSelectedByChild = signal<string>("");
  const lastOpenedEmbed = signal<string>("");

  // Standalone component showcase state
  const starterVisible = signal<boolean>(true);
  const lastEvent = signal<string>("");
  const lightboxOpen = signal<boolean>(false);
  const historyOpen = signal<boolean>(false);
  const embedLocked = signal<boolean>(false);

  const tableSpec: FdbEmbedSpec = {
    kind: "table",
    id: "tbl-roadmap",
    spaceId: "default",
    uri: "fdb://default/table/tbl-roadmap",
    view: "view-all",
    title: "研发路线图",
  };
  const fileSpec: FdbEmbedSpec = {
    kind: "file",
    id: "file-q2",
    spaceId: "default",
    uri: "fdb://default/file/file-q2",
    title: "Q2 评审纪要.pdf",
  };
  const meetingSpec: FdbEmbedSpec = {
    kind: "meeting",
    id: "mtg-1",
    spaceId: "default",
    uri: "fdb://default/meeting/mtg-1",
    title: "周度产品例会",
  };

  async function* mockAiStream(action: SelectionAiAction, text: string): AsyncIterable<string> {
    await Promise.resolve();
    yield `[${action}] `;
    await Promise.resolve();
    yield `${text} (refined)`;
  }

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
          label="Components"
          size="sm"
          variant="ghost"
          testID="harness-mode-components"
          onPress={() => mode.set("components")}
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
        <Text class="text-xs text-ink-tertiary" testID="harness-event-cb">
          {`event:${lastEvent()}`}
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
        <If when={mode() === "components"}>
          <Scroll class="flex-1" contentClass="p-6 gap-5 max-w-[820px]">
            <View class="flex-row items-center gap-2">
              <ToneButton
                label="Open Lightbox"
                size="sm"
                variant="secondary"
                testID="harness-open-lightbox"
                onPress={() => lightboxOpen.set(true)}
              />
              <ToneButton
                label="Open Version History"
                size="sm"
                variant="secondary"
                testID="harness-open-history"
                onPress={() => historyOpen.set(true)}
              />
              <ToneButton
                label="Toggle Embed Lock"
                size="sm"
                variant="secondary"
                testID="harness-toggle-embed-lock"
                onPress={() => embedLocked.update((v) => !v)}
              />
            </View>

            {/* W4: EmptyPageStarter */}
            <EmptyPageStarter
              visible={starterVisible()}
              onConvertToTable={() => lastEvent.set("convert-table")}
              onUploadFile={() => lastEvent.set("upload-file")}
              onApplyTemplate={(tpl) => {
                lastEvent.set(`template:${tpl.id}`);
                starterVisible.set(false);
              }}
            />

            {/* W27: SelectionBubbleBar with Ask AI */}
            <SelectionBubbleBar
              format={{ ...EMPTY_SELECTION_FORMAT, hasSelection: true }}
              selectedText="原始段落内容"
              onToggleBold={() => lastEvent.set("bold")}
              onToggleItalic={() => lastEvent.set("italic")}
              onToggleStrike={() => lastEvent.set("strike")}
              onToggleCode={() => lastEvent.set("code")}
              onSetLink={(href) => lastEvent.set(`link:${href}`)}
              onUnsetLink={() => lastEvent.set("unlink")}
              onTurnIntoH1={() => lastEvent.set("h1")}
              onTurnIntoH2={() => lastEvent.set("h2")}
              onTurnIntoParagraph={() => lastEvent.set("p")}
              onAskAi={mockAiStream}
              onAiReplace={(text) => lastEvent.set(`ai-replace:${text}`)}
              onAiInsertBelow={(text) => lastEvent.set(`ai-insert:${text}`)}
            />

            {/* W25: Live Table Embed Card */}
            <EmbedNodeView
              spec={tableSpec}
              pluginEnabled={!embedLocked()}
              tableData={{
                title: "研发路线图",
                activeViewId: "view-all",
                views: [
                  { id: "view-all", name: "全部", type: "grid" },
                  { id: "view-p0", name: "P0 阻塞", type: "kanban" },
                ],
                columns: [
                  { key: "priority", name: "优先级", fieldType: "select" },
                  { key: "owner", name: "负责人", fieldType: "text" },
                ],
                rows: [
                  {
                    id: "r1",
                    title: "修复 Popover 双切换",
                    checked: false,
                    cells: { priority: "P0", owner: "Alice" },
                  },
                  {
                    id: "r2",
                    title: "补齐版本历史对比",
                    checked: true,
                    cells: { priority: "P1", owner: "Bob" },
                  },
                ],
              }}
              onSwitchTableView={(viewId) => lastEvent.set(`table-view:${viewId}`)}
              onToggleTableRow={(rowId, checked) =>
                lastEvent.set(`table-check:${rowId}:${checked ? "1" : "0"}`)
              }
              onOpenFull={(spec) => lastEvent.set(`embed-open:${spec.id}`)}
              onEnablePlugin={(pluginId) => lastEvent.set(`enable-plugin:${pluginId}`)}
            />

            {/* W26: Dual-Sided File Embed Card */}
            <EmbedNodeView
              spec={fileSpec}
              fileData={{
                name: "Q2 评审纪要.pdf",
                mimeType: "application/pdf",
                sizeBytes: 245760,
                previewText: "原文第一页：Q2 聚焦知识工作区打磨。",
                refinerySummary: "Refinery 摘要：三大目标已确认并排期。",
                refineryBullets: ["完成 W1-W10 零毛刺交付", "落地文表互嵌卡片"],
                refineryTags: ["Q2", "评审"],
              }}
              onOpenFull={(spec) => lastEvent.set(`embed-open:${spec.id}`)}
            />

            {/* W26: Meeting Embed Card */}
            <EmbedNodeView
              spec={meetingSpec}
              calendarData={{
                title: "周度产品例会",
                startTime: "14:00",
                endTime: "15:00",
                location: "会议室 A",
                attendees: ["Alice", "Bob"],
                status: "live",
                summary: "对齐编辑器 W14-W27 交互规范。",
                actionItems: ["完成单测覆盖", "真机视觉走查"],
              }}
            />

            {/* W17: ImageLightboxModal */}
            <ImageLightboxModal
              open={lightboxOpen()}
              src="https://example.com/arch.png"
              caption="系统架构图"
              align="center"
              widthPercent={100}
              onApply={(next) =>
                lastEvent.set(`image:${next.align}:${next.widthPercent}:${next.caption}`)
              }
              onClose={() => lightboxOpen.set(false)}
            />

            {/* W18: PageVersionHistoryModal */}
            <PageVersionHistoryModal
              open={historyOpen()}
              spaceId="default"
              pageId="doc-1"
              pageTitle="规格草案"
              currentContent={"# 规格草案\n\n当前最新正文内容。\n"}
              versions={MOCK_VERSIONS}
              onLoadVersionDetail={async (_s, _p, vid) => MOCK_VERSION_DETAILS[vid]}
              onRestoreVersion={(ver) => lastEvent.set(`restore:${ver.id}`)}
              onClose={() => historyOpen.set(false)}
            />
          </Scroll>
        </If>
      </View>

      <ToneToastHost />
    </View>
  );
}

mount(EditorTestHarness);

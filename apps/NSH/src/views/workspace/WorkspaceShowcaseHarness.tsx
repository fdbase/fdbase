/**
 * WorkspaceShowcaseHarness — Full-featured 1280x840 Showcase harness for visual
 * verification and macOS AppKit E2E screenshot capture (`workspaceShowcase.e2e.test.tsx`).
 *
 * Wraps the REAL `WorkspaceView`, `PagesView`, `TablesView`, `FilesView`, and
 * `MediaSubPluginHost` in NSH's authentic theme context (`light` and `dark`),
 * backed by realistic Chinese product/engineering fixture data with zero Emoji
 * and zero placeholder words.
 */
import { colorScheme, effect, type JSX, mount, Scroll, setColorScheme, signal, Storage, Text, View } from "nsh";
import { Button } from "nsh/base";
import coverArchUrl from "../../../assets/covers/cover-arch.jpg?url";
import coverDuskUrl from "../../../assets/covers/cover-dusk.jpg?url";
import coverFjordUrl from "../../../assets/covers/cover-fjord.jpg?url";
import coverMistUrl from "../../../assets/covers/cover-mist.jpg?url";
import coverSageUrl from "../../../assets/covers/cover-sage.jpg?url";
import coverSilkUrl from "../../../assets/covers/cover-silk.jpg?url";
import { setNativeBridgeMock } from "../../lib/native";
import { activeRoute, activeRouteParams, navigate } from "../../lib/store";
import { G2, MOTION, ToneBadge, ToneButton, ToneIcon, type ToneIconName, ToneToastHost, ToneTooltip } from "../../ui";
import { FilesView } from "../FilesView";
import { PagesView } from "../PagesView";
import { TablesView } from "../TablesView";
import { WorkspaceView } from "../WorkspaceView";
import {
  type AudioTranscriptSegment,
  MediaSubPluginHost,
  type PhotoGalleryItem,
  type VideoSubtitleCue,
  type WhiteboardCard,
} from "./media/MediaSubPlugins";

setNativeBridgeMock({
  trustList: async () => [
    { path: "/Users/team/fdbase-docs", level: "standard", label: "FDBase 产品资料库" },
  ],
  workspaceListDir: async () => [
    {
      name: "Q1-架构评审纪要.md",
      path: "Q1-架构评审纪要.md",
      isDir: false,
      sizeBytes: 4280,
      modifiedAt: "2026-03-18T10:30:00.000Z",
    },
    {
      name: "Refinery-合同摘要.pdf",
      path: "Refinery-合同摘要.pdf",
      isDir: false,
      sizeBytes: 184320,
      modifiedAt: "2026-03-19T14:20:00.000Z",
    },
    {
      name: "fdbase-edge-config.toml",
      path: "fdbase-edge-config.toml",
      isDir: false,
      sizeBytes: 960,
      modifiedAt: "2026-03-20T09:15:00.000Z",
    },
  ],
  workspaceReadFile: async (_root, relPath) => {
    if (relPath === "Q1-架构评审纪要.md") {
      return {
        content: [
          "# Q1 架构评审纪要",
          "",
          "## 核心结论",
          "- PG17 单真源承载统一知识树、结构化多维表与版本快照。",
          "- NSH 桌面端零 IPC 直连 `fdbase-nshm`，延迟控制在 8ms 以内。",
        ].join("\n"),
        truncated: false,
      };
    }
    if (relPath === "fdbase-edge-config.toml") {
      return {
        content: '[node]\nmode = "local-first"\npg_port = 54321\nrefinery_workers = 4\n',
        truncated: false,
      };
    }
    return {
      content: "Refinery 已提取 14 条核心条款与 3 项续约风险提醒。",
      truncated: false,
    };
  },
});

type ShowcaseScene = "workspace" | "pages" | "tables" | "files" | "media";

const SHOWCASE_PHOTOS: readonly PhotoGalleryItem[] = [
  {
    id: "ph-arch",
    title: "设计评审 · 极简空间材质",
    src: coverArchUrl,
    aspectRatio: 1.5,
    dimensionsLabel: "1920x1280",
    tag: "视觉语言",
  },
  {
    id: "ph-fjord",
    title: "暗色主题 · 深海峡湾基调",
    src: coverFjordUrl,
    aspectRatio: 1.35,
    dimensionsLabel: "1600x1185",
    tag: "视觉语言",
  },
  {
    id: "ph-sage",
    title: "工作台封面 · 松青石板纹理",
    src: coverSageUrl,
    aspectRatio: 1.6,
    dimensionsLabel: "1920x1200",
    tag: "封面资产",
  },
  {
    id: "ph-dusk",
    title: "演示现场 · 暮色光线采样",
    src: coverDuskUrl,
    aspectRatio: 1.45,
    dimensionsLabel: "1800x1240",
    tag: "演示素材",
  },
  {
    id: "ph-mist",
    title: "纸面层次 · 浅雾留白对比",
    src: coverMistUrl,
    aspectRatio: 1.5,
    dimensionsLabel: "1920x1280",
    tag: "封面资产",
  },
  {
    id: "ph-silk",
    title: "硬件展台 · 柔和漫反射样张",
    src: coverSilkUrl,
    aspectRatio: 1.4,
    dimensionsLabel: "1680x1200",
    tag: "演示素材",
  },
];

const SHOWCASE_VIDEO_CUES: readonly VideoSubtitleCue[] = [
  {
    id: "vc-1",
    startSec: 0,
    endSec: 18,
    speaker: "林然",
    text: "本次架构评审先回顾 FDBase Q1 知识中枢的三层统一抽象。",
  },
  {
    id: "vc-2",
    startSec: 19,
    endSec: 42,
    speaker: "陈晨",
    text: "文档、多维表与文件原件共用 PG17 节点树，并支持任意层级嵌套。",
  },
  {
    id: "vc-3",
    startSec: 43,
    endSec: 75,
    speaker: "周明远",
    text: "当多媒体扩展插件被停用时，系统会自动降级为 core.kb 原件卡，保证数据零丢失。",
  },
];

const SHOWCASE_AUDIO_PEAKS: readonly number[] = [
  0.22, 0.46, 0.78, 0.61, 0.35, 0.88, 0.94, 0.52, 0.41, 0.68,
  0.84, 0.73, 0.39, 0.58, 0.91, 0.66, 0.44, 0.72, 0.82, 0.49,
  0.31, 0.63, 0.77, 0.54,
];

const SHOWCASE_AUDIO_SEGMENTS: readonly AudioTranscriptSegment[] = [
  {
    id: "as-1",
    speaker: "林然",
    startSec: 4,
    endSec: 12,
    text: "我们把客户原声需求池直接挂到 Q1 核心交付路线图上。",
  },
  {
    id: "as-2",
    speaker: "林然",
    startSec: 15,
    endSec: 26,
    text: "通过 Rollup 自动统计关联客户票数，排期优先级一目了然。",
  },
  {
    id: "as-3",
    speaker: "苏晚",
    startSec: 32,
    endSec: 48,
    text: "Refinery 合同摘要已接入双面文件卡片，原文预览与结构化要点可一键切换。",
  },
];

const SHOWCASE_WHITEBOARD_CARDS: readonly WhiteboardCard[] = [
  { id: "wb-1", title: "统一知识树与混合嵌套", x: 16, y: 16, group: "Core Workspace" },
  { id: "wb-2", title: "强类型多维表 + 仪表盘", x: 184, y: 16, group: "Structured Data" },
  { id: "wb-3", title: "Refinery 双面文件摘要", x: 352, y: 16, group: "AI Pipeline" },
  { id: "wb-4", title: "插件停用优雅降级原件卡", x: 100, y: 112, group: "ADR-0005" },
];

function MediaShowcaseScene(): JSX.Element {
  const enabledPlugins = signal<string[]>([
    "core.workspace",
    "core.kb",
    "ext.photos",
    "ext.videos",
    "ext.audio",
    "ext.whiteboard",
  ]);
  // Dedicated disabled plugin showcase state to verify ADR-0005 graceful degradation
  const fallbackDemoEnabled = signal<string[]>(["core.workspace", "core.kb"]);
  const lastActionLog = signal<string>("");

  const handleEnableFallback = (pluginId: string) => {
    fallbackDemoEnabled.update((list) =>
      list.includes(pluginId) ? list : [...list, pluginId],
    );
    lastActionLog.set(`enabled:${pluginId}`);
  };

  return (
    <View class="flex-1 flex-col bg-background overflow-hidden" testID="showcase-media-scene">
      {/* 46px Aligned Header Bar */}
      <View class="h-[46px] shrink-0 px-5 border-b border-border bg-background flex-row items-center justify-between gap-3">
        <View class="flex-row items-center gap-2">
          <ToneIcon name="layers" size={15} class="tint-ink-secondary" />
          <Text class="text-sm font-semibold text-foreground">
            全媒体知识子插件 · ADR-0005
          </Text>
          <ToneBadge label="4 扩展 + 优雅降级" tone="neutral" />
        </View>
        <View class="flex-row items-center gap-2">
          <If when={Boolean(lastActionLog())}>
            <Text class="text-xs text-ink-tertiary font-mono" testID="showcase-media-log">
              {lastActionLog()}
            </Text>
          </If>
          <ToneButton
            label={
              fallbackDemoEnabled().includes("ext.videos")
                ? "模拟停用视频插件"
                : "保持降级演示态"
            }
            size="sm"
            variant="secondary"
            testID="showcase-media-toggle-degrade"
            onPress={() => {
              fallbackDemoEnabled.update((list) =>
                list.includes("ext.videos")
                  ? ["core.workspace", "core.kb"]
                  : ["core.workspace", "core.kb", "ext.videos"],
              );
            }}
          />
        </View>
      </View>

      {/* Two-Column Responsive Showcase Grid */}
      <Scroll class="flex-1" contentClass="p-4 gap-3.5 flex-col">
        {/* Graceful Degradation Banner Card (Disabled Sub-Plugin -> core.kb File Card) */}
        <View class="flex-col gap-1.5" testID="showcase-media-fallback-section">
          <View class="flex-row items-center gap-1.5">
            <ToneIcon name="shield" size={13} class="tint-ink-secondary" />
            <Text class="text-xs font-medium text-ink-secondary">
              插件停用优雅降级（ext.videos 已停用，自动回退为 core.kb 原件卡）
            </Text>
          </View>
          <MediaSubPluginHost
            pluginId="ext.videos"
            enabledPlugins={fallbackDemoEnabled()}
            slot="editor_embed"
            file={{
              fileName: "Q1-架构评审录屏-20260318.mp4",
              mimeType: "video/mp4",
              sizeLabel: "142.6 MB",
              targetUri: "fdb://default/file/vid-arch-review",
            }}
            videoPosterSrc={coverFjordUrl}
            videoDurationSec={90}
            videoCues={SHOWCASE_VIDEO_CUES}
            onOpenOriginalFile={(uri) => lastActionLog.set(`open:${uri}`)}
            onEnablePlugin={handleEnableFallback}
          />
        </View>

        {/* Top Row: ext.photos Masonry + ext.videos Subtitle Timeline */}
        <View class="flex-row items-start gap-3.5">
          <View class="flex-1 min-w-0">
            <MediaSubPluginHost
              pluginId="ext.photos"
              enabledPlugins={enabledPlugins()}
              slot="workspace_node"
              file={{
                fileName: "设计语言与视觉资产画廊",
                mimeType: "image/jpeg",
                targetUri: "fdb://default/file/gallery-brand",
              }}
              photos={SHOWCASE_PHOTOS}
            />
          </View>

          <View class="flex-1 min-w-0">
            <MediaSubPluginHost
              pluginId="ext.videos"
              enabledPlugins={enabledPlugins()}
              slot="workspace_node"
              file={{
                fileName: "FDBase Q1 架构评审回放",
                mimeType: "video/mp4",
                targetUri: "fdb://default/file/vid-q1",
              }}
              videoPosterSrc={coverDuskUrl}
              videoDurationSec={90}
              videoCues={SHOWCASE_VIDEO_CUES}
            />
          </View>
        </View>

        {/* Bottom Row: ext.audio Waveform + ext.whiteboard Spatial Canvas */}
        <View class="flex-row items-start gap-3.5">
          <View class="flex-1 min-w-0">
            <MediaSubPluginHost
              pluginId="ext.audio"
              enabledPlugins={enabledPlugins()}
              slot="workspace_node"
              file={{
                fileName: "客户原声访谈录音与合流纪要",
                mimeType: "audio/wav",
                targetUri: "fdb://default/file/aud-customer",
              }}
              audioDurationSec={60}
              audioPeaks={SHOWCASE_AUDIO_PEAKS}
              audioSegments={SHOWCASE_AUDIO_SEGMENTS}
            />
          </View>

          <View class="flex-1 min-w-0">
            <MediaSubPluginHost
              pluginId="ext.whiteboard"
              enabledPlugins={enabledPlugins()}
              slot="workspace_node"
              file={{
                fileName: "Q1 知识中枢拓扑白板",
                mimeType: "application/vnd.fdbase.whiteboard+json",
                targetUri: "fdb://default/file/wb-q1",
              }}
              whiteboardCards={SHOWCASE_WHITEBOARD_CARDS}
            />
          </View>
        </View>
      </Scroll>
    </View>
  );
}

interface RailItem {
  id: ShowcaseScene;
  icon: ToneIconName;
  label: string;
}

const RAIL_ITEMS: readonly RailItem[] = [
  { id: "workspace", icon: "compass", label: "知识库" },
  { id: "pages", icon: "file-text", label: "文档" },
  { id: "tables", icon: "table-2", label: "多维表" },
  { id: "files", icon: "folder", label: "文件" },
  { id: "media", icon: "layers", label: "媒体扩展" },
];

function WorkspaceShowcaseHarness(): JSX.Element {
  const activeScene = signal<ShowcaseScene>("workspace");

  // Allow test runs to jump straight into a specific scene via Storage
  effect(() => {
    void Storage.getItem("showcase.scene")
      .then((val) => {
        if (
          val === "workspace" ||
          val === "pages" ||
          val === "tables" ||
          val === "files" ||
          val === "media"
        ) {
          activeScene.set(val);
        }
      })
      .catch(() => undefined);
  });

  // Keep route params reactive when WorkspaceView navigates internally
  effect(() => {
    const _r = activeRoute();
    const _p = activeRouteParams();
    void _r;
    void _p;
  });

  const switchScene = (scene: ShowcaseScene) => {
    activeScene.set(scene);
    if (scene === "workspace") navigate("workspace");
    else if (scene === "pages") navigate("pages");
    else if (scene === "tables") navigate("tables");
    else if (scene === "files") navigate("files");
  };

  const toggleAppearance = () => {
    setColorScheme(colorScheme() === "dark" ? "light" : "dark");
  };

  return (
    <View
      testID="workspace-showcase-harness"
      class="flex-1 flex-row bg-background overflow-hidden font-sans"
    >
      {/* Compact 48px Monochrome NavRail (keeps 46px Workspace topbar flush at y=0) */}
      <View
        testID="showcase-nav-rail"
        class="w-[48px] shrink-0 bg-chrome border-r border-border flex-col items-center justify-between py-2.5"
      >
        <View class="flex-col items-center gap-1.5">
          <Each of={RAIL_ITEMS} key={(item) => item.id}>
            {(item) => {
              const selected = () => activeScene() === item().id;
              return (
                <Button
                  testID={`showcase-nav-${item().id}`}
                  selected={selected()}
                  accessibilityLabel={item().label}
                  tooltip={<ToneTooltip label={item().label} />}
                  style={{ ...G2, ...MOTION.press }}
                  class={`h-9 w-9 rounded-[10px] items-center justify-center active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring ${
                    selected()
                      ? "bg-tint-strong border border-border"
                      : "bg-transparent hover:bg-tint-field"
                  }`}
                  onPress={() => switchScene(item().id)}
                >
                  <ToneIcon
                    name={item().icon}
                    size={16}
                    class={selected() ? "tint-foreground" : "tint-ink-secondary"}
                  />
                </Button>
              );
            }}
          </Each>
        </View>

        <Button
          testID="showcase-theme-toggle"
          accessibilityLabel={colorScheme() === "dark" ? "切换浅色模式" : "切换深色模式"}
          tooltip={
            <ToneTooltip
              label={colorScheme() === "dark" ? "切换浅色模式" : "切换深色模式"}
            />
          }
          style={{ ...G2, ...MOTION.press }}
          class="h-9 w-9 rounded-[10px] items-center justify-center hover:bg-tint-field active:scale-[0.95] focus-visible:outline-2 focus-visible:outline-ring"
          onPress={toggleAppearance}
        >
          <ToneIcon
            name={colorScheme() === "dark" ? "sun" : "moon"}
            size={15}
            class="tint-ink-secondary"
          />
        </Button>
      </View>

      {/* Main Authentic NSH View Stage */}
      <View class="flex-1 flex-col overflow-hidden bg-background">
        <If when={activeScene() === "workspace"}>
          <WorkspaceView />
        </If>
        <If when={activeScene() === "pages"}>
          <PagesView />
        </If>
        <If when={activeScene() === "tables"}>
          <TablesView />
        </If>
        <If when={activeScene() === "files"}>
          <FilesView />
        </If>
        <If when={activeScene() === "media"}>
          <MediaShowcaseScene />
        </If>
      </View>

      <ToneToastHost />
    </View>
  );
}

mount(WorkspaceShowcaseHarness);

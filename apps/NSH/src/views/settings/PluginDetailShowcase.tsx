/**
 * PluginDetailShowcase — Pure-native interactive-feeling miniature product stage
 * rendered inside `PluginDetailView` so every Core module and Theme pack communicates
 * its emotional craft and real workflow visually — never just walls of plain text.
 *
 * Adapts 100% natively across Light, Dark, and Slate themes via Tone UI semantic tokens
 * paired with each plugin's subtle brand accent. Strictly obeys Two-Tier UI weights
 * (Regular 400 + Medium 500 only) and zero nested Buttons.
 */
import { colorScheme, type JSX, Text, View } from "nsh";
import { resolvedLocale } from "../../lib/i18n";
import type { StorePluginItem } from "../../lib/pluginCatalog";
import { normalizePluginAlias } from "../../lib/pluginHierarchy";
import { G2, ToneIcon } from "../../ui";
import { resolvePluginAura } from "./pluginCovers";
import { resolveThemeMiniPalette } from "./ThemePreviewCard";

export interface PluginDetailShowcaseProps {
  item: StorePluginItem;
}

function ChatStage(props: { isZh: boolean; isDark: boolean }): JSX.Element {
  const blueBg = () => (props.isDark ? "rgba(10, 132, 255, 0.16)" : "rgba(10, 132, 255, 0.09)");
  const blueBorder = () => (props.isDark ? "rgba(56, 189, 248, 0.28)" : "rgba(10, 132, 255, 0.20)");

  return (
    <View class="flex-row gap-3 items-stretch">
      {/* Left: Streaming Dialogue Preview */}
      <View class="flex-1 min-w-0 rounded-[12px] border border-border bg-background p-3.5 gap-2.5 justify-between">
        <View class="self-end max-w-[86%] rounded-[10px] bg-tint-field px-3 py-1.5">
          <Text class="text-xs text-foreground">
            {props.isZh ? "整理本周交付风险，并同步到项目表" : "Summarize delivery risks & update tracker"}
          </Text>
        </View>

        <View class="flex-row items-start gap-2">
          <View
            style={{ backgroundColor: blueBg(), borderColor: blueBorder() }}
            class="w-6 h-6 rounded-[7px] border items-center justify-center shrink-0 mt-0.5"
          >
            <ToneIcon name="sparkles" size={12} class="tint-foreground" />
          </View>
          <View class="flex-1 min-w-0 gap-1.5">
            <Text class="text-xs text-foreground leading-relaxed">
              {props.isZh
                ? "已为你梳理 3 项关键节点与负责人，准备好写入「Q3 交付清单」…"
                : "Found 3 key milestones and owners ready to sync into Q3 Delivery Tracker…"}
            </Text>
            <View class="flex-row items-center gap-1.5">
              <View style={{ backgroundColor: "#0A84FF" }} class="w-1.5 h-1.5 rounded-full" />
              <Text class="text-xs text-ink-tertiary">
                {props.isZh ? "实时流式响应 · 上下文已就绪" : "Streaming live · Grounded context"}
              </Text>
            </View>
          </View>
        </View>
      </View>

      {/* Right: Calm Human Approval Card */}
      <View
        style={{ backgroundColor: blueBg(), borderColor: blueBorder() }}
        class="w-[38%] shrink-0 rounded-[12px] border p-3.5 justify-between gap-2.5"
      >
        <View class="flex-row items-center gap-1.5">
          <ToneIcon name="shield" size={13} class="tint-foreground" />
          <Text class="text-xs font-medium text-foreground">
            {props.isZh ? "等待你的确认" : "Awaiting Approval"}
          </Text>
        </View>

        <View class="gap-1">
          <Text class="text-xs text-foreground">
            {props.isZh ? "更新 3 条里程碑状态" : "Update 3 milestone rows"}
          </Text>
          <Text class="text-xs text-ink-tertiary">
            {props.isZh ? "仅作用于当前空间" : "Scoped to active space"}
          </Text>
        </View>

        <View class="flex-row items-center gap-1.5 pt-0.5">
          <View
            style={{ backgroundColor: "#0A84FF" }}
            class="px-2.5 py-1 rounded-full items-center justify-center"
          >
            <Text style={{ color: "#FFFFFF" }} class="text-xs">
              {props.isZh ? "批准执行" : "Approve"}
            </Text>
          </View>
          <View class="px-2 py-1 rounded-full bg-background/80 border border-border items-center justify-center">
            <Text class="text-xs text-ink-secondary">{props.isZh ? "取消" : "Cancel"}</Text>
          </View>
        </View>
      </View>
    </View>
  );
}

function WorkspaceStage(props: { isZh: boolean; isDark: boolean }): JSX.Element {
  const amberBg = () => (props.isDark ? "rgba(245, 158, 11, 0.14)" : "rgba(245, 158, 11, 0.09)");
  const amberBorder = () => (props.isDark ? "rgba(251, 191, 36, 0.25)" : "rgba(245, 158, 11, 0.22)");

  return (
    <View class="rounded-[12px] border border-border bg-background overflow-hidden flex-row">
      {/* Left Mini Tree */}
      <View class="w-[32%] bg-surface border-r border-border p-3 gap-2">
        <View class="flex-row items-center gap-1.5">
          <ToneIcon name="folder" size={13} class="tint-ink-secondary" />
          <Text class="text-xs font-medium text-foreground truncate">
            {props.isZh ? "产品与设计" : "Product & Design"}
          </Text>
        </View>
        <View class="pl-2 gap-1.5">
          <View class="flex-row items-center gap-1.5 px-2 py-1 rounded-[6px] bg-tint-field">
            <ToneIcon name="file-text" size={12} class="tint-foreground" />
            <Text class="text-xs text-foreground truncate">
              {props.isZh ? "设计语言手册" : "Design Language"}
            </Text>
          </View>
          <View class="flex-row items-center gap-1.5 px-2 py-0.5">
            <ToneIcon name="table-2" size={12} class="tint-ink-tertiary" />
            <Text class="text-xs text-ink-secondary truncate">
              {props.isZh ? "版本排期表" : "Release Roadmap"}
            </Text>
          </View>
          <View class="flex-row items-center gap-1.5 px-2 py-0.5">
            <ToneIcon name="paperclip" size={12} class="tint-ink-tertiary" />
            <Text class="text-xs text-ink-secondary truncate">
              {props.isZh ? "品牌规范.pdf" : "Brand-Kit.pdf"}
            </Text>
          </View>
        </View>
      </View>

      {/* Right Rich Page */}
      <View class="flex-1 min-w-0 p-3.5 gap-2.5">
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-sm font-medium text-foreground">
            {props.isZh ? "设计语言手册" : "Design Language Handbook"}
          </Text>
          <View
            style={{ backgroundColor: amberBg(), borderColor: amberBorder() }}
            class="px-2 py-0.5 rounded-full border flex-row items-center gap-1"
          >
            <ToneIcon name="link" size={11} class="tint-foreground" />
            <Text class="text-xs text-foreground">
              {props.isZh ? "[[版本排期表]]" : "[[Roadmap]]"}
            </Text>
          </View>
        </View>

        <View
          style={{ borderLeftColor: "#F59E0B", backgroundColor: amberBg() }}
          class="border-l-2 rounded-r-[8px] px-3 py-2"
        >
          <Text class="text-xs text-foreground leading-relaxed">
            {props.isZh
              ? "把文档、多维表与资料放进同一棵安静的知识树，随时双向串联与秒级检索。"
              : "Docs, tables, and files live together in one calm tree with instant links."}
          </Text>
        </View>

        <View class="flex-row items-center gap-2">
          <View class="h-1.5 flex-1 rounded-full bg-tint-strong" />
          <View class="h-1.5 w-[35%] rounded-full bg-tint-field" />
        </View>
      </View>
    </View>
  );
}

function TablesStage(props: { isZh: boolean; isDark: boolean }): JSX.Element {
  const pill = (bg: string, color: string, label: string) => (
    <View style={{ backgroundColor: bg }} class="px-2 py-0.5 rounded-full">
      <Text style={{ color }} class="text-xs">
        {label}
      </Text>
    </View>
  );

  return (
    <View class="rounded-[12px] border border-border bg-background overflow-hidden">
      {/* Mini View Switcher */}
      <View class="px-3.5 py-2 bg-surface border-b border-border flex-row items-center gap-2">
        <View class="px-2 py-0.5 rounded-[6px] bg-background border border-border flex-row items-center gap-1">
          <ToneIcon name="table-2" size={11} class="tint-foreground" />
          <Text class="text-xs text-foreground">{props.isZh ? "表格" : "Grid"}</Text>
        </View>
        <Text class="text-xs text-ink-tertiary">{props.isZh ? "看板" : "Kanban"}</Text>
        <Text class="text-xs text-ink-tertiary">{props.isZh ? "画廊" : "Gallery"}</Text>
        <Text class="text-xs text-ink-tertiary">{props.isZh ? "日历" : "Calendar"}</Text>
      </View>

      {/* Rows */}
      <View class="px-3.5">
        <View class="py-2 border-b border-border flex-row items-center justify-between gap-3">
          <Text class="text-xs text-foreground flex-1 truncate">
            {props.isZh ? "桌面端视觉体验焕新" : "Desktop Visual Polish"}
          </Text>
          {pill(
            props.isDark ? "rgba(16, 185, 129, 0.18)" : "rgba(16, 185, 129, 0.12)",
            props.isDark ? "#34D399" : "#059669",
            props.isZh ? "已完成" : "Done",
          )}
        </View>
        <View class="py-2 border-b border-border flex-row items-center justify-between gap-3">
          <Text class="text-xs text-foreground flex-1 truncate">
            {props.isZh ? "多源日历双向同步" : "Multi-Source Calendar Sync"}
          </Text>
          {pill(
            props.isDark ? "rgba(10, 132, 255, 0.18)" : "rgba(10, 132, 255, 0.12)",
            props.isDark ? "#60A5FA" : "#0284C7",
            props.isZh ? "进行中" : "In Progress",
          )}
        </View>
        <View class="py-2 flex-row items-center justify-between gap-3">
          <Text class="text-xs text-foreground flex-1 truncate">
            {props.isZh ? "知识库双链索引优化" : "WikiLink Graph Indexing"}
          </Text>
          {pill(
            props.isDark ? "rgba(245, 158, 11, 0.18)" : "rgba(245, 158, 11, 0.12)",
            props.isDark ? "#FBBF24" : "#D97706",
            props.isZh ? "待评审" : "Review",
          )}
        </View>
      </View>
    </View>
  );
}

function CalendarStage(props: { isZh: boolean; isDark: boolean }): JSX.Element {
  const roseSoft = () => (props.isDark ? "rgba(244, 63, 94, 0.16)" : "rgba(244, 63, 94, 0.10)");
  const days = props.isZh
    ? [
        { d: "一", n: "12", today: false },
        { d: "二", n: "13", today: false },
        { d: "三", n: "14", today: true },
        { d: "四", n: "15", today: false },
        { d: "五", n: "16", today: false },
      ]
    : [
        { d: "Mon", n: "12", today: false },
        { d: "Tue", n: "13", today: false },
        { d: "Wed", n: "14", today: true },
        { d: "Thu", n: "15", today: false },
        { d: "Fri", n: "16", today: false },
      ];

  return (
    <View class="flex-row gap-3 items-stretch">
      <View class="w-[44%] rounded-[12px] border border-border bg-background p-3.5 justify-between">
        <View class="flex-row items-center justify-between">
          <Text class="text-xs font-medium text-foreground">
            {props.isZh ? "本周节拍" : "This Week"}
          </Text>
          <ToneIcon name="calendar" size={13} class="tint-ink-tertiary" />
        </View>
        <View class="flex-row items-center justify-between pt-2">
          {days.map((item) => (
            <View class="items-center gap-1">
              <Text class="text-xs text-ink-tertiary">{item.d}</Text>
              <View
                style={item.today ? { backgroundColor: "#F43F5E" } : undefined}
                class={`w-7 h-7 rounded-full items-center justify-center ${
                  item.today ? "" : "bg-tint-field"
                }`}
              >
                <Text
                  style={item.today ? { color: "#FFFFFF" } : undefined}
                  class="text-xs tabular-nums text-foreground"
                >
                  {item.n}
                </Text>
              </View>
            </View>
          ))}
        </View>
      </View>

      <View class="flex-1 min-w-0 rounded-[12px] border border-border bg-background p-3.5 gap-2 justify-center">
        <View
          style={{ backgroundColor: roseSoft(), borderLeftColor: "#F43F5E" }}
          class="border-l-2 rounded-r-[8px] px-2.5 py-1.5 flex-row items-center justify-between"
        >
          <Text class="text-xs text-foreground truncate">
            {props.isZh ? "10:00  产品体验评审" : "10:00  Design Review"}
          </Text>
          <ToneIcon name="bell" size={12} class="tint-foreground" />
        </View>
        <View class="border-l-2 border-outline rounded-r-[8px] bg-tint-field px-2.5 py-1.5">
          <Text class="text-xs text-ink-secondary truncate">
            {props.isZh ? "16:30  版本交付截止提醒" : "16:30  Release Cutoff Reminder"}
          </Text>
        </View>
      </View>
    </View>
  );
}

function MeetingsStage(props: { isZh: boolean; isDark: boolean }): JSX.Element {
  const indigoBg = () => (props.isDark ? "rgba(99, 102, 241, 0.16)" : "rgba(99, 102, 241, 0.09)");
  const bars = [10, 18, 28, 16, 32, 22, 14, 26, 18, 12];

  return (
    <View class="flex-row gap-3 items-stretch">
      <View
        style={{ backgroundColor: indigoBg() }}
        class="w-[38%] rounded-[12px] border border-border p-3.5 justify-between"
      >
        <View class="flex-row items-center gap-1.5">
          <View style={{ backgroundColor: "#6366F1" }} class="w-2 h-2 rounded-full" />
          <Text class="text-xs text-foreground">
            {props.isZh ? "本地录音转写" : "Local Recording"}
          </Text>
        </View>
        <View class="flex-row items-center justify-between h-9 px-1">
          {bars.map((h) => (
            <View
              style={{ height: h, backgroundColor: "#6366F1", opacity: 0.72 }}
              class="w-1 rounded-full"
            />
          ))}
        </View>
        <Text class="text-xs font-mono text-ink-tertiary tabular-nums">12:48</Text>
      </View>

      <View class="flex-1 min-w-0 rounded-[12px] border border-border bg-background p-3.5 gap-2 justify-center">
        <Text class="text-xs font-medium text-foreground">
          {props.isZh ? "自动提炼纪要与待办" : "Structured Minutes & Actions"}
        </Text>
        <View class="flex-row items-center gap-2">
          <ToneIcon name="check-square" size={12} class="tint-foreground" />
          <Text class="text-xs text-ink-secondary truncate">
            {props.isZh ? "确认桌面端两级字重与视觉语言" : "Finalize desktop typography & visual craft"}
          </Text>
        </View>
        <View class="flex-row items-center gap-2">
          <ToneIcon name="check-square" size={12} class="tint-foreground" />
          <Text class="text-xs text-ink-secondary truncate">
            {props.isZh ? "周五前完成知识库双链演示" : "Share WikiLink demo before Friday"}
          </Text>
        </View>
      </View>
    </View>
  );
}

function WorkflowsStage(props: { isZh: boolean; isDark: boolean }): JSX.Element {
  const purpleBg = () => (props.isDark ? "rgba(168, 85, 247, 0.16)" : "rgba(168, 85, 247, 0.09)");
  const purpleBorder = () => (props.isDark ? "rgba(192, 132, 252, 0.28)" : "rgba(168, 85, 247, 0.22)");

  const node = (icon: "zap" | "sparkles" | "shield", title: string, sub: string, hi?: boolean) => (
    <View
      style={hi ? { backgroundColor: purpleBg(), borderColor: purpleBorder() } : undefined}
      class={`flex-1 min-w-0 rounded-[10px] border p-3 gap-1.5 ${
        hi ? "" : "border-border bg-background"
      }`}
    >
      <View class="flex-row items-center gap-1.5">
        <ToneIcon name={icon} size={13} class="tint-foreground" />
        <Text class="text-xs font-medium text-foreground truncate">{title}</Text>
      </View>
      <Text class="text-xs text-ink-tertiary truncate">{sub}</Text>
    </View>
  );

  return (
    <View class="flex-row items-center gap-2">
      {node("zap", props.isZh ? "事件触发" : "Trigger", props.isZh ? "表格状态更新" : "Row updated")}
      <ToneIcon name="chevron-right" size={13} class="tint-ink-tertiary" />
      {node("sparkles", props.isZh ? "AI 研判" : "AI Triage", props.isZh ? "生成处理建议" : "Draft action", true)}
      <ToneIcon name="chevron-right" size={13} class="tint-ink-tertiary" />
      {node("shield", props.isZh ? "人工把关" : "Approval", props.isZh ? "确认后再写入" : "Safe execution")}
    </View>
  );
}

function BotsStage(props: { isZh: boolean; isDark: boolean }): JSX.Element {
  const cyanBg = () => (props.isDark ? "rgba(6, 182, 212, 0.16)" : "rgba(6, 182, 212, 0.09)");
  const roles = props.isZh
    ? [
        { name: "@总管", role: "统筹规划与委派", color: "#06B6D4" },
        { name: "@知识官", role: "整理文档与记忆", color: "#F59E0B" },
        { name: "@研发助手", role: "排查代码与单测", color: "#6366F1" },
      ]
    : [
        { name: "@Chief", role: "Planning & delegation", color: "#06B6D4" },
        { name: "@Librarian", role: "Docs & memory curation", color: "#F59E0B" },
        { name: "@Builder", role: "Code & verification", color: "#6366F1" },
      ];

  return (
    <View class="flex-row gap-2.5">
      {roles.map((r, idx) => (
        <View
          style={idx === 0 ? { backgroundColor: cyanBg() } : undefined}
          class={`flex-1 min-w-0 rounded-[12px] border border-border p-3 gap-1.5 ${
            idx === 0 ? "" : "bg-background"
          }`}
        >
          <View class="flex-row items-center gap-2">
            <View style={{ backgroundColor: r.color }} class="w-2.5 h-2.5 rounded-full shrink-0" />
            <Text class="text-xs font-medium text-foreground truncate">{r.name}</Text>
          </View>
          <Text class="text-xs text-ink-secondary truncate">{r.role}</Text>
        </View>
      ))}
    </View>
  );
}

function HarnessStage(props: { isZh: boolean }): JSX.Element {
  return (
    <View
      style={{ backgroundColor: "#14161B", borderColor: "rgba(255, 255, 255, 0.10)" }}
      class="rounded-[12px] border p-3.5 gap-2"
    >
      <View class="flex-row items-center justify-between">
        <View class="flex-row items-center gap-1.5">
          <View style={{ backgroundColor: "#FF5F56" }} class="w-2 h-2 rounded-full" />
          <View style={{ backgroundColor: "#FFBD2E" }} class="w-2 h-2 rounded-full" />
          <View style={{ backgroundColor: "#27C93F" }} class="w-2 h-2 rounded-full" />
        </View>
        <Text style={{ color: "rgba(255, 255, 255, 0.48)" }} class="text-xs font-mono">
          isolated worktree
        </Text>
      </View>
      <Text style={{ color: "#E5E7EB" }} class="text-xs font-mono">
        {"› claude · codex · zeroclaw  --sandbox trusted"}
      </Text>
      <Text style={{ color: "#34D399" }} class="text-xs font-mono">
        {props.isZh
          ? "✓ 变更已隔离验证，随时一键合入主分支"
          : "✓ Verified in isolated worktree · Ready to land"}
      </Text>
    </View>
  );
}

function ThemeStage(props: { item: StorePluginItem; isZh: boolean }): JSX.Element {
  const p = () => resolveThemeMiniPalette(props.item);
  return (
    <View
      style={{
        ...G2,
        backgroundColor: p().bg,
        borderColor: p().border,
      }}
      class="w-full h-[156px] rounded-[12px] border p-3 flex-row gap-3 overflow-hidden"
    >
      <View
        style={{ backgroundColor: p().sidebar, borderColor: p().border }}
        class="w-[26%] h-full rounded-[8px] border p-2.5 justify-between"
      >
        <View class="flex-row items-center gap-1.5">
          <View style={{ backgroundColor: p().border }} class="w-2 h-2 rounded-full" />
          <View style={{ backgroundColor: p().border }} class="w-2 h-2 rounded-full" />
          <View style={{ backgroundColor: p().border }} class="w-2 h-2 rounded-full" />
        </View>
        <View class="gap-2">
          <View style={{ backgroundColor: p().accent }} class="h-2 w-[82%] rounded-full" />
          <View style={{ backgroundColor: p().border }} class="h-1.5 w-[64%] rounded-full" />
          <View style={{ backgroundColor: p().border }} class="h-1.5 w-[72%] rounded-full" />
          <View style={{ backgroundColor: p().border }} class="h-1.5 w-[54%] rounded-full" />
        </View>
        <View style={{ backgroundColor: p().border }} class="h-1.5 w-[44%] rounded-full" />
      </View>

      <View class="flex-1 h-full justify-between py-0.5">
        <View class="flex-row items-center justify-between">
          <View class="gap-1.5 flex-1">
            <View style={{ backgroundColor: p().text, opacity: 0.85 }} class="h-2 w-[38%] rounded-full" />
            <View style={{ backgroundColor: p().border }} class="h-1.5 w-[62%] rounded-full" />
          </View>
          <View
            style={{ backgroundColor: p().accent }}
            class="px-2.5 py-1 rounded-full"
          >
            <Text
              style={{ color: p().accent.toLowerCase() === "#ffffff" ? "#111216" : "#FFFFFF" }}
              class="text-xs"
            >
              {props.isZh ? "主题预览" : "Live Preview"}
            </Text>
          </View>
        </View>

        <View class="flex-row gap-2.5 flex-1 pt-3">
          <View
            style={{ backgroundColor: p().surface, borderColor: p().border }}
            class="flex-1 rounded-[8px] border p-2.5 justify-between"
          >
            <View style={{ backgroundColor: p().text, opacity: 0.6 }} class="h-1.5 w-[55%] rounded-full" />
            <View style={{ backgroundColor: p().border }} class="h-1.5 w-[80%] rounded-full" />
            <View style={{ backgroundColor: p().accent }} class="h-1.5 w-[45%] rounded-full" />
          </View>
          <View
            style={{ backgroundColor: p().surface, borderColor: p().border }}
            class="flex-1 rounded-[8px] border p-2.5 justify-between"
          >
            <View style={{ backgroundColor: p().text, opacity: 0.6 }} class="h-1.5 w-[48%] rounded-full" />
            <View style={{ backgroundColor: p().border }} class="h-1.5 w-[72%] rounded-full" />
            <View style={{ backgroundColor: p().border }} class="h-1.5 w-[60%] rounded-full" />
          </View>
        </View>
      </View>
    </View>
  );
}

export function PluginDetailShowcase(props: PluginDetailShowcaseProps): JSX.Element {
  const isZh = () => resolvedLocale().toLowerCase().startsWith("zh");
  const isDark = () => colorScheme() === "dark";
  const canon = () => normalizePluginAlias(props.item.id);
  const aura = () => resolvePluginAura(props.item);

  const hasCoreStage = () =>
    props.item.kind === "core" &&
    [
      "core.chat",
      "core.workspace",
      "core.tables",
      "core.calendar",
      "core.meetings",
      "core.workflows",
      "core.bots",
      "core.agent.harness",
    ].includes(canon());

  const showThemeStage = () => props.item.kind === "theme";

  return (
    <If when={hasCoreStage() || showThemeStage()}>
      <View
        testID="plugin-detail-showcase"
        style={
          aura()
            ? {
                ...G2,
                backgroundColor: isDark() ? aura()!.softDarkBg : aura()!.softLightBg,
                borderColor: isDark() ? aura()!.softDarkBorder : aura()!.softLightBorder,
              }
            : G2
        }
        class={`rounded-[16px] border p-3.5 ${aura() ? "" : "border-border bg-surface"}`}
      >
        <If when={showThemeStage()}>
          <ThemeStage item={props.item} isZh={isZh()} />
        </If>
        <If when={canon() === "core.chat"}>
          <ChatStage isZh={isZh()} isDark={isDark()} />
        </If>
        <If when={canon() === "core.workspace"}>
          <WorkspaceStage isZh={isZh()} isDark={isDark()} />
        </If>
        <If when={canon() === "core.tables"}>
          <TablesStage isZh={isZh()} isDark={isDark()} />
        </If>
        <If when={canon() === "core.calendar"}>
          <CalendarStage isZh={isZh()} isDark={isDark()} />
        </If>
        <If when={canon() === "core.meetings"}>
          <MeetingsStage isZh={isZh()} isDark={isDark()} />
        </If>
        <If when={canon() === "core.workflows"}>
          <WorkflowsStage isZh={isZh()} isDark={isDark()} />
        </If>
        <If when={canon() === "core.bots"}>
          <BotsStage isZh={isZh()} isDark={isDark()} />
        </If>
        <If when={canon() === "core.agent.harness"}>
          <HarnessStage isZh={isZh()} />
        </If>
      </View>
    </If>
  );
}

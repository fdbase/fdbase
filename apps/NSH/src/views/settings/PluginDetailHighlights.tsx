/**
 * PluginDetailHighlights — Iconic 3-column Bento capability cards replacing dry plain-text
 * bullet checklists. Pairs warm, human-centric copy with crisp semantic `ToneIcon` badges
 * tinted by each plugin's subtle brand aura.
 *
 * Strictly obeys NSH fine-grained reactivity (never destructures `props`) and the
 * Two-Tier UI Weight Charter (Regular 400 + Medium 500 only).
 */
import { colorScheme, type JSX, Text, View } from "nsh";
import { resolvedLocale } from "../../lib/i18n";
import type { StorePluginItem } from "../../lib/pluginCatalog";
import { normalizePluginAlias } from "../../lib/pluginHierarchy";
import { G2, ToneIcon, type ToneIconName } from "../../ui";
import { resolvePluginAura } from "./pluginCovers";

export interface PluginDetailHighlightsProps {
  item: StorePluginItem;
}

interface HighlightCardSpec {
  readonly id: string;
  readonly icon: ToneIconName;
  readonly titleZh: string;
  readonly titleEn: string;
  readonly bodyZh: string;
  readonly bodyEn: string;
}

const CURATED_HIGHLIGHTS: Readonly<Record<string, readonly HighlightCardSpec[]>> = {
  "core.chat": [
    {
      id: "stream",
      icon: "zap",
      titleZh: "流畅对话，灵感不断档",
      titleEn: "Fluid Streaming Dialogue",
      bodyZh: "实时输出响应，随时打断或接着聊，长对话也不丢脉络。",
      bodyEn: "Real-time answers you can interrupt or resume anytime.",
    },
    {
      id: "approval",
      icon: "shield",
      titleZh: "关键操作，先问再动",
      titleEn: "Human-First Approval",
      bodyZh: "涉及修改数据或外部动作前弹出确认卡，主动权始终在你手里。",
      bodyEn: "Sensitive actions pause for your explicit confirmation first.",
    },
    {
      id: "privacy",
      icon: "lock",
      titleZh: "公私分明，安心托付",
      titleEn: "Respects Space Privacy",
      bodyZh: "公开协作与私密笔记天然分界，绝不越界引用你的私人内容。",
      bodyEn: "Public chats never pull from your private notes or spaces.",
    },
  ],
  "core.workspace": [
    {
      id: "tree",
      icon: "layers",
      titleZh: "万物归于一棵树",
      titleEn: "One Unified Tree",
      bodyZh: "文档、多维表与资料文件自然混排，告别碎片化文件夹。",
      bodyEn: "Docs, tables, and files nest together cleanly in one place.",
    },
    {
      id: "links",
      icon: "link",
      titleZh: "双向串联，思路自现",
      titleEn: "Effortless WikiLinks",
      bodyZh: "用 [[双链]] 把零散灵感织成知识网，全文秒级直达。",
      bodyEn: "Connect thoughts with [[WikiLinks]] and instant full-text search.",
    },
    {
      id: "safe",
      icon: "heart",
      titleZh: "轻装上阵，数据常在",
      titleEn: "Zero-Risk Modularity",
      bodyZh: "按需启用或隐藏工作台入口，你的每一份文档始终安稳留存。",
      bodyEn: "Hide or re-enable anytime without losing a single document.",
    },
  ],
  "core.tables": [
    {
      id: "views",
      icon: "layout-dashboard",
      titleZh: "一份数据，四种视角",
      titleEn: "Four Living Views",
      bodyZh: "在表格、看板、画廊与日历之间一键切换，节奏尽在掌握。",
      bodyEn: "Switch effortlessly between Grid, Kanban, Gallery, and Calendar.",
    },
    {
      id: "page",
      icon: "book-open",
      titleZh: "每行记录都是一页纸",
      titleEn: "Every Row Is a Page",
      bodyZh: "展开任意条目即可书写长文与背景，兼顾结构与故事感。",
      bodyEn: "Open any row as a rich note page for deeper context.",
    },
    {
      id: "mask",
      icon: "eye-off",
      titleZh: "敏感列按角色隐藏",
      titleEn: "Role-Aware Privacy",
      bodyZh: "报价、薪资等私密字段仅对授权成员可见，协作无顾虑。",
      bodyEn: "Mask sensitive columns cleanly by workspace role.",
    },
  ],
  "core.calendar": [
    {
      id: "timeline",
      icon: "calendar",
      titleZh: "日程与节点合一",
      titleEn: "Unified Timeline",
      bodyZh: "把个人排期与业务表截止日汇成一条清晰时间线。",
      bodyEn: "Brings personal events and project deadlines together.",
    },
    {
      id: "remind",
      icon: "bell",
      titleZh: "重要日子提前轻唤",
      titleEn: "Timely Gentle Nudges",
      bodyZh: "关键交付与续签节点提前提醒，不再手忙脚乱。",
      bodyEn: "Advance alerts for critical milestones and renewals.",
    },
    {
      id: "jump",
      icon: "compass",
      titleZh: "从时间直达上下文",
      titleEn: "Jump to Context",
      bodyZh: "点开日程即可直达关联文档或记录，会前准备一秒到位。",
      bodyEn: "Open linked docs and rows directly from any event.",
    },
  ],
  "core.meetings": [
    {
      id: "consent",
      icon: "mic",
      titleZh: "明示授权，光明磊落",
      titleEn: "Transparent Capture",
      bodyZh: "始终在清晰横幅提示下录制，绝不做静默采集。",
      bodyEn: "Always records with visible consent—never silently.",
    },
    {
      id: "minutes",
      icon: "audio-lines",
      titleZh: "散会即得清晰纪要",
      titleEn: "Instant Clear Minutes",
      bodyZh: "自动提炼共识、行动项与负责人，专注交流不再埋头记笔记。",
      bodyEn: "Distills decisions, owners, and next steps automatically.",
    },
    {
      id: "offline",
      icon: "shield",
      titleZh: "本地缓冲，断网不丢",
      titleEn: "Local-First Reliability",
      bodyZh: "音频加密暂存本机，弱网或离线也能稳稳续传。",
      bodyEn: "Encrypted local buffering keeps recordings safe offline.",
    },
  ],
  "core.workflows": [
    {
      id: "auto",
      icon: "workflow",
      titleZh: "琐事交给流程自动跑",
      titleEn: "Quiet Automation",
      bodyZh: "由数据变更、定时计划或外部事件触发，稳健重试不遗漏。",
      bodyEn: "Triggered by changes, schedules, or webhooks with safe retries.",
    },
    {
      id: "gate",
      icon: "check-square",
      titleZh: "高敏节点人工把关",
      titleEn: "Built-In Checkpoints",
      bodyZh: "关键步骤自动暂停等待审批，既省力又不失分寸。",
      bodyEn: "Pause sensitive steps for human sign-off before proceeding.",
    },
    {
      id: "ext",
      icon: "cable",
      titleZh: "自由串联外部工具",
      titleEn: "Connects Everywhere",
      bodyZh: "原生衔接 MCP 与扩展能力，把日常工具编成一条顺手流水线。",
      bodyEn: "Wire up MCP tools and extensions into seamless pipelines.",
    },
  ],
  "core.bots": [
    {
      id: "roster",
      icon: "users",
      titleZh: "各有所长的专属团队",
      titleEn: "Specialized Roster",
      bodyZh: "为不同业务场景定制角色、指令与工具，术业有专攻。",
      bodyEn: "Craft domain specialists with custom guidance and tools.",
    },
    {
      id: "switch",
      icon: "sparkles",
      titleZh: "云端与本机无缝接力",
      titleEn: "Seamless Handoff",
      bodyZh: "在空间智能体与本机代码引擎间自由切换，上下文不割裂。",
      bodyEn: "Move fluidly between space agents and local CLI engines.",
    },
    {
      id: "fallback",
      icon: "activity",
      titleZh: "自动容灾，稳定在线",
      titleEn: "Resilient Routing",
      bodyZh: "主模型繁忙时平滑切换备用链路，关键时刻不掉链子。",
      bodyEn: "Automatic fallback chains keep work flowing smoothly.",
    },
  ],
  "core.agent.harness": [
    {
      id: "engines",
      icon: "terminal",
      titleZh: "汇聚本机顶尖引擎",
      titleEn: "Unified Local Engines",
      bodyZh: "把 Claude Code、Codex 与 ZeroClaw 统一纳管，一处调度。",
      bodyEn: "Orchestrate Claude Code, Codex, and ZeroClaw in one place.",
    },
    {
      id: "worktree",
      icon: "git-branch",
      titleZh: "独立工作树零污染",
      titleEn: "Isolated Worktrees",
      bodyZh: "改动在隔离分支内完成与验证，保持主干工作区始终洁净。",
      bodyEn: "Changes run and verify in isolated worktrees—keeping main clean.",
    },
    {
      id: "trust",
      icon: "shield",
      titleZh: "目录权限清晰可控",
      titleEn: "Clear Folder Boundaries",
      bodyZh: "仅在授权目录内读写执行，每一步都有迹可循。",
      bodyEn: "Strictly scoped to trusted folders with clear execution guards.",
    },
  ],
};

const FALLBACK_ICONS: readonly ToneIconName[] = ["sparkles", "shield", "layers"];

export function PluginDetailHighlights(props: PluginDetailHighlightsProps): JSX.Element {
  const isZh = () => resolvedLocale().toLowerCase().startsWith("zh");
  const isDark = () => colorScheme() === "dark";
  const canon = () => normalizePluginAlias(props.item.id);
  const aura = () => resolvePluginAura(props.item);

  const curated = () => CURATED_HIGHLIGHTS[canon()] ?? null;
  const fallbackList = () => props.item.highlights ?? [];
  const hasAny = () => curated() !== null || fallbackList().length > 0;

  const badgeStyle = () => {
    const a = aura();
    if (!a) return undefined;
    return {
      backgroundColor: isDark() ? a.softDarkBg : a.softLightBg,
      borderColor: isDark() ? a.softDarkBorder : a.softLightBorder,
    };
  };

  return (
    <If when={hasAny()}>
      <View testID="plugin-detail-highlights" class="pt-1">
        <If
          when={curated() !== null}
          else={
            <View class="flex-row gap-3 items-stretch">
              <Each of={fallbackList().slice(0, 3)} key={(h) => h}>
                {(bullet, idx) => (
                  <View
                    style={G2}
                    class="flex-1 min-w-0 rounded-[12px] border border-border bg-surface p-3.5 gap-2.5"
                  >
                    <View
                      style={badgeStyle()}
                      class={`w-8 h-8 rounded-[9px] border items-center justify-center ${
                        aura() ? "" : "border-border bg-tint-field"
                      }`}
                    >
                      <ToneIcon
                        name={FALLBACK_ICONS[idx() % FALLBACK_ICONS.length] ?? "sparkles"}
                        size={15}
                        class="tint-foreground"
                      />
                    </View>
                    <Text class="text-xs text-foreground/85 leading-relaxed">{bullet()}</Text>
                  </View>
                )}
              </Each>
            </View>
          }
        >
          <View class="flex-row gap-3 items-stretch">
            <Each of={curated() ?? []} key={(c) => c.id}>
              {(card) => (
                <View
                  style={G2}
                  class="flex-1 min-w-0 rounded-[12px] border border-border bg-surface p-3.5 gap-2"
                >
                  <View
                    style={badgeStyle()}
                    class={`w-8 h-8 rounded-[9px] border items-center justify-center ${
                      aura() ? "" : "border-border bg-tint-field"
                    }`}
                  >
                    <ToneIcon name={card().icon} size={15} class="tint-foreground" />
                  </View>
                  <Text class="text-sm font-medium text-foreground">
                    {isZh() ? card().titleZh : card().titleEn}
                  </Text>
                  <Text class="text-xs text-ink-secondary leading-relaxed">
                    {isZh() ? card().bodyZh : card().bodyEn}
                  </Text>
                </View>
              )}
            </Each>
          </View>
        </If>
      </View>
    </If>
  );
}

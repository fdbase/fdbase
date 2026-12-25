import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import {
  Blocks,
  Bot,
  Briefcase,
  CalendarDays,
  CheckSquare,
  Clock,
  Cpu,
  FileText,
  FolderKanban,
  Globe,
  Keyboard,
  Layers,
  Link2,
  MessageSquare,
  Mic,
  Network,
  Plus,
  SunMoon,
  Table2,
  Terminal,
  Workflow,
  X,
  Zap,
  type LucideIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import { EcosystemLogo } from "@/components/ProviderLogo";
import { ToneAlert } from "@/components/ui/alert";
import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE, ToneIconSearch } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneKbd } from "@/components/ui/kbd";
import { ToneScrollArea } from "@/components/ui/scroll-area";
import { ToneSpinner } from "@/components/ui/spinner";
import { type ToneTabItem, ToneTabs } from "@/components/ui/tabs";
import { ToneToggle } from "@/components/ui/toggle";
import { SearchRadarIllustration } from "@/components/visuals/WorkspaceIllustrations";
import { apiGovOps } from "@/lib/api-gov-ops";
import { useI18n } from "@/lib/i18n";
import {
  type FdbNavigateHandler,
  type NavKey,
  formatFdbUriLabel,
  parseFdbUri,
} from "@/lib/navigation";
import { toneCn } from "@/lib/tone-cn";
import { useModalStack, useToneBasePortal } from "@/lib/tone-portal";
import { ToneGlassSurfaceProvider, isImeComposing } from "@/lib/tone-runtime";
import { useToneVisualViewport } from "@/lib/tone-visual-viewport";
import { resolveSlotLabel } from "@/shell/builtin-plugins";
import {
  type ShellIconComponent,
  useShellCapabilities,
  useVisibleShellSlots,
} from "@/shell/plugin-registry";
import { resolveCommandProviderEntries } from "@/shell/slot-helpers";
import type { ResolvedResource, SpaceSummary } from "@/types";

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  triggerSource?: "keyboard" | "pointer";
  spaces: SpaceSummary[];
  selectedSpaceSlug?: string;
  onNavigateNav: (nav: NavKey) => void;
  onSelectSpace: (slug: string) => void;
  onNavigateUri: FdbNavigateHandler;
  onCreateSpace: () => void;
  onNewChat?: () => void;
  onCycleTheme: () => void;
  onToggleLocale: () => void;
  onOpenShortcuts?: () => void;
}

type FilterBucket =
  | "all"
  | "meetings"
  | "tables"
  | "projects"
  | "documents"
  | "skills"
  | "approvals"
  | "actions";

interface PaletteEntry {
  id: string;
  group: string;
  label: string;
  subtitle?: string;
  badge?: string;
  spaceTag?: string;
  shortcut?: string;
  icon: ShellIconComponent;
  ecosystemTool?: string;
  uri?: string;
  onSelect: () => void;
}

const NAV_SEARCH_KEYWORDS: Readonly<Record<string, string>> = Object.freeze({
  hub: "hub ai chat agent 指挥中心 对话",
  spaces: "spaces vault files 空间 资料 文件",
  projects: "projects memory 项目",
  tables: "tables base grid kanban 业务表 多维表",
  ontology: "ontology data foundation objects actions connectors 本体 数据底座 对象 动作 连接器",
  meetings: "meetings notes audio 会议 纪要",
  calendar: "calendar schedule events 日历 日程",
  approvals: "approvals hitl 审批 拍板",
  workflows: "workflows automations cron 流程 自动化",
  dev_studio: "dev studio apps skills mcp 开发 生态 插件",
  dashboard: "dashboard cost impact roi 老板 看板 概览",
  settings: "settings models channels ops 设置",
});

interface RecentVisitItem {
  id: string;
  label: string;
  subtitle?: string;
  uri?: string;
  nav?: NavKey;
  spaceSlug?: string;
  type: string;
}

const RECENT_STORAGE_KEY = "fdbase.cmdk.recent.v1";

function loadRecentItems(): RecentVisitItem[] {
  try {
    const raw = window.localStorage.getItem(RECENT_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(0, 6) : [];
  } catch {
    return [];
  }
}

function saveRecentItem(item: RecentVisitItem) {
  try {
    const existing = loadRecentItems().filter((x) => x.id !== item.id);
    window.localStorage.setItem(
      RECENT_STORAGE_KEY,
      JSON.stringify([item, ...existing].slice(0, 6)),
    );
  } catch {
    // ignore storage errors
  }
}

function cleanSearchSnippet(raw?: string): string {
  if (!raw) return "";
  return raw
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/_?Template:\s*[^_\n]+_?/gi, " ")
    .replace(/(?:^|\s)#{1,6}\s+/g, " ")
    .replace(/(\*\*|__|~~|`|[*])/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function iconForHitType(type: string): LucideIcon {
  switch (type.toLowerCase()) {
    case "table":
    case "record":
      return Table2;
    case "project":
      return Briefcase;
    case "meeting":
      return Mic;
    case "approval":
      return CheckSquare;
    case "workflow":
      return Workflow;
    case "conversation":
    case "chat":
      return Bot;
    case "app":
      return Blocks;
    case "skill":
      return Terminal;
    case "mcp_server":
      return Cpu;
    case "comment":
      return MessageSquare;
    case "space":
      return FolderKanban;
    case "ontology":
    case "connector":
      return Network;
    case "calendar":
    case "event":
      return CalendarDays;
    default:
      return FileText;
  }
}

function labelForHitType(type: string, isZh: boolean): string {
  switch (type.toLowerCase()) {
    case "meeting":
      return isZh ? "会议" : "Meeting";
    case "calendar":
    case "event":
      return isZh ? "日程" : "Event";
    case "ontology":
      return isZh ? "本体" : "Ontology";
    case "connector":
      return isZh ? "连接器" : "Connector";
    case "table":
      return isZh ? "业务表" : "Table";
    case "record":
      return isZh ? "记录" : "Record";
    case "project":
      return isZh ? "项目" : "Project";
    case "document":
    case "file":
      return isZh ? "文档" : "Doc";
    case "approval":
      return isZh ? "审批" : "Approval";
    case "workflow":
      return isZh ? "流程" : "Workflow";
    case "conversation":
      return isZh ? "对话" : "Chat";
    case "app":
      return isZh ? "应用" : "App";
    case "skill":
      return isZh ? "技能" : "Skill";
    case "mcp_server":
      return isZh ? "扩展" : "Extension";
    case "comment":
      return isZh ? "评论" : "Comment";
    default:
      return type;
  }
}

function renderMatchHighlight(text: string, query: string) {
  const q = query.trim();
  if (!q) return text;
  const idx = text.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark className="rounded-[var(--tone-radius-sm)] bg-[var(--tone-accent-soft)] px-0.5 text-[var(--tone-accent-ink)]">
        {text.slice(idx, idx + q.length)}
      </mark>
      {text.slice(idx + q.length)}
    </>
  );
}

export function CommandPalette({
  open,
  onClose,
  spaces,
  selectedSpaceSlug,
  onNavigateNav,
  onSelectSpace,
  onNavigateUri,
  onCreateSpace,
  onNewChat,
  onCycleTheme,
  onToggleLocale,
  onOpenShortcuts,
}: CommandPaletteProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";
  const shellCaps = useShellCapabilities();
  const workspaceNavSlots = useVisibleShellSlots("nav.workspace");
  const opsNavSlots = useVisibleShellSlots("nav.operations");
  const commandProviderSlots = useVisibleShellSlots("command.provider");
  const portal = useToneBasePortal();
  const { isTop, zIndex } = useModalStack(open, onClose, "modal");
  useToneVisualViewport({ enabled: open });

  const [query, setQuery] = useState("");
  const [bucket, setBucket] = useState<FilterBucket>("all");
  const [spaceScoped, setSpaceScoped] = useState(false);
  const [prevOpen, setPrevOpen] = useState(open);
  const [activeCursor, setActiveCursor] = useState<{ key: string; index: number }>({
    key: "",
    index: 0,
  });
  const [recentItems, setRecentItems] = useState<RecentVisitItem[]>([]);

  if (open !== prevOpen) {
    setPrevOpen(open);
    if (open) {
      setQuery("");
      setBucket("all");
      setActiveCursor({ key: "", index: 0 });
      setRecentItems(loadRecentItems());
    }
  }

  const [searchState, setSearchState] = useState<{
    query: string;
    hits: Array<{
      type: string;
      id: string;
      uri: string;
      title: string;
      snippet?: string;
      space_slug?: string;
      space_name?: string;
    }>;
    settled: boolean;
    failed: boolean;
  }>({ query: "", hits: [], settled: true, failed: false });

  const [resolveState, setResolveState] = useState<{
    uri: string;
    resource: ResolvedResource | null;
    settled: boolean;
  }>({ uri: "", resource: null, settled: true });

  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  // Focus search input cleanly whenever palette opens
  useEffect(() => {
    if (!open) return;
    const raf = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => window.cancelAnimationFrame(raf);
  }, [open]);

  const trimmedQuery = query.trim();
  const isFdbUriQuery =
    trimmedQuery.toLowerCase().startsWith("fdb://") && Boolean(parseFdbUri(trimmedQuery));
  const shouldRemoteSearch =
    open &&
    bucket !== "actions" &&
    trimmedQuery.length >= 2 &&
    !trimmedQuery.toLowerCase().startsWith("fdb://");

  // Resolve fdb:// URI
  useEffect(() => {
    if (!open || !isFdbUriQuery) return;
    let cancelled = false;
    const controller = new AbortController();
    const uri = trimmedQuery;
    const timer = window.setTimeout(() => {
      api
        .resolveResourceUri(uri, { signal: controller.signal })
        .then((res) => {
          if (!cancelled) setResolveState({ uri, resource: res, settled: true });
        })
        .catch((err: unknown) => {
          if (!cancelled && !isAbortError(err))
            setResolveState({ uri, resource: null, settled: true });
        });
    }, 150);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [isFdbUriQuery, open, trimmedQuery]);

  // Federated Search V2 (concurrent 12 types + optional bucket & space scope)
  useEffect(() => {
    if (!shouldRemoteSearch) return;
    let cancelled = false;
    const controller = new AbortController();
    const q = trimmedQuery;
    const typesParam =
      bucket === "all"
        ? "all"
        : bucket === "tables"
          ? "tables,records"
          : bucket === "skills"
            ? "skills,mcp_servers,apps"
            : bucket;

    const timer = window.setTimeout(() => {
      apiGovOps
        .searchFederated({
          q,
          types: typesParam,
          space: spaceScoped && selectedSpaceSlug ? selectedSpaceSlug : undefined,
          limit: 16,
          signal: controller.signal,
        })
        .then((res) => {
          if (!cancelled)
            setSearchState({ query: q, hits: res.items, settled: true, failed: false });
        })
        .catch((err: unknown) => {
          if (!cancelled && !isAbortError(err)) {
            setSearchState({ query: q, hits: [], settled: true, failed: true });
          }
        });
    }, 160);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [bucket, selectedSpaceSlug, shouldRemoteSearch, spaceScoped, trimmedQuery]);

  const searching =
    (isFdbUriQuery && (resolveState.uri !== trimmedQuery || !resolveState.settled)) ||
    (shouldRemoteSearch && (searchState.query !== trimmedQuery || !searchState.settled));

  const runAndClose = useCallback(
    (fn: () => void, record?: RecentVisitItem) => {
      if (record) saveRecentItem(record);
      fn();
      onClose();
    },
    [onClose],
  );

  const entries = useMemo<PaletteEntry[]>(() => {
    const lower = trimmedQuery.toLowerCase();
    const out: PaletteEntry[] = [];

    // 1. Direct fdb:// URI
    if (isFdbUriQuery) {
      const res = resolveState.uri === trimmedQuery ? resolveState.resource : null;
      const uri = res?.uri || trimmedQuery;
      out.push({
        id: `uri:${uri}`,
        group: "fdb://",
        label: res?.title || formatFdbUriLabel(uri),
        subtitle: res
          ? `${res.space_name || res.space_slug} · ${isZh ? "关联" : "Links"} ${res.backlinks_count ?? 0}`
          : formatFdbUriLabel(uri),
        badge: res?.kind ? labelForHitType(res.kind, isZh) : "URI",
        icon: res?.kind ? iconForHitType(res.kind) : Link2,
        onSelect: () =>
          runAndClose(() => onNavigateUri(uri), {
            id: `uri:${uri}`,
            label: res?.title || formatFdbUriLabel(uri),
            uri,
            type: res?.kind || "document",
          }),
      });
    }

    // 2. Remote Federated Search Results (dual-line full readability!)
    if (shouldRemoteSearch && searchState.query === trimmedQuery) {
      for (const hit of searchState.hits) {
        const cleaned = cleanSearchSnippet(hit.snippet);
        const typeLabel = labelForHitType(hit.type, isZh);
        out.push({
          id: `hit:${hit.type}:${hit.id || hit.uri}`,
          group: isZh ? "全库搜索结果" : "Search Results",
          label: hit.title || formatFdbUriLabel(hit.uri),
          subtitle: cleaned || hit.uri,
          badge: typeLabel,
          spaceTag: hit.space_name || hit.space_slug,
          icon: iconForHitType(hit.type),
          ecosystemTool: hit.type.toLowerCase() === "mcp_server" ? "mcp" : undefined,
          uri: hit.uri,
          onSelect: () =>
            runAndClose(
              () => {
                if (hit.uri) onNavigateUri(hit.uri);
                else if (hit.space_slug) onSelectSpace(hit.space_slug);
              },
              {
                id: `recent:${hit.uri || hit.id}`,
                label: hit.title || formatFdbUriLabel(hit.uri),
                subtitle: cleaned ? cleaned.slice(0, 80) : undefined,
                uri: hit.uri,
                spaceSlug: hit.space_slug,
                type: hit.type,
              },
            ),
        });
      }
    }

    // 3. Recent Items (when query is empty and bucket === all)
    if (!lower && bucket === "all" && recentItems.length > 0) {
      for (const r of recentItems) {
        if (r.nav && !shellCaps.isNavEnabled(r.nav)) continue;
        out.push({
          id: `recent-row:${r.id}`,
          group: isZh ? "最近访问" : "Recent",
          label: r.label,
          subtitle: r.subtitle,
          badge: labelForHitType(r.type, isZh),
          spaceTag: r.spaceSlug,
          icon: Clock,
          onSelect: () =>
            runAndClose(() => {
              if (r.uri) onNavigateUri(r.uri);
              else if (r.nav) onNavigateNav(r.nav);
              else if (r.spaceSlug) onSelectSpace(r.spaceSlug);
            }),
        });
      }
    }

    // 4. Quick Create & Global Actions
    if (bucket === "all" || bucket === "actions") {
      const actions: Array<{
        id: string;
        label: string;
        subtitle: string;
        icon: LucideIcon;
        keywords: string;
        shortcut?: string;
        run: () => void;
      }> = [
        ...(onNewChat && shellCaps.isNavEnabled("hub")
          ? [
              {
                id: "act:new-chat",
                label: isZh ? "发起新 AI 对话" : "New AI Chat",
                subtitle: isZh ? "打开指挥中心开启全新会话" : "Start a fresh AI conversation",
                icon: Bot,
                keywords: "new chat conversation ai agent 新建 对话 提问",
                run: onNewChat,
              },
            ]
          : []),
        ...(shellCaps.isNavEnabled("spaces")
          ? [
              {
                id: "act:new-space",
                label: isZh ? "新建工作空间" : "Create New Space",
                subtitle: isZh
                  ? "创建独立资料库与权限空间"
                  : "Create a dedicated workspace & vault",
                icon: Plus,
                keywords: "create new space vault 新建 空间 资料库",
                run: onCreateSpace,
              },
            ]
          : []),
        ...(shellCaps.isNavEnabled("tables")
          ? [
              {
                id: "act:new-table",
                label: isZh ? "新建业务表" : "New Business Table",
                subtitle: isZh
                  ? "前往多维业务表创建结构化数据表"
                  : "Create a structured table with AI columns",
                icon: Table2,
                keywords: "new table base spreadsheet 新建 业务表 多维表",
                run: () => onNavigateUri("#/tables?action=create"),
              },
            ]
          : []),
        ...(shellCaps.isNavEnabled("projects")
          ? [
              {
                id: "act:new-project",
                label: isZh ? "新建项目空间" : "New Project Workspace",
                subtitle: isZh ? "汇总跨模块资料与项目记忆" : "Launch a scoped project workspace",
                icon: Briefcase,
                keywords: "new project memory workspace 新建 项目 空间",
                run: () => onNavigateUri("#/projects?action=create"),
              },
            ]
          : []),
        ...(shellCaps.isNavEnabled("meetings")
          ? [
              {
                id: "act:new-meeting",
                label: isZh ? "导入或新建会议纪要" : "New / Import Meeting",
                subtitle: isZh
                  ? "上传音视频转写并智能提炼待办"
                  : "Transcribe audio and extract action items",
                icon: Mic,
                keywords: "import meeting audio transcript 导入 会议 录音 纪要",
                run: () => onNavigateUri("#/meetings?action=import"),
              },
            ]
          : []),
        ...(shellCaps.isNavEnabled("workflows")
          ? [
              {
                id: "act:new-workflow",
                label: isZh ? "新建自动流程" : "New Automation Workflow",
                subtitle: isZh
                  ? "编排定时、事件或外部触发流程"
                  : "Build a scheduled or event-driven workflow",
                icon: Workflow,
                keywords: "new workflow automation cron webhook 新建 自动流程 工作流",
                run: () => onNavigateUri("#/workflows?action=create"),
              },
            ]
          : []),
        {
          id: "act:theme",
          label: t("palette.action.toggleTheme"),
          subtitle: isZh
            ? "在浅色、深色与跟随系统间切换"
            : "Cycle Light / Dark / System appearance",
          icon: SunMoon,
          keywords: "theme dark light mode appearance 主题 深色 浅色",
          run: onCycleTheme,
        },
        {
          id: "act:locale",
          label: t("palette.action.toggleLocale"),
          subtitle: isZh ? "切换简体中文 / English 界面" : "Switch between Chinese and English",
          icon: Globe,
          keywords: "language locale english chinese 语言 中文 英文",
          run: onToggleLocale,
        },
        ...(onOpenShortcuts
          ? [
              {
                id: "act:shortcuts",
                label: t("palette.action.shortcuts"),
                subtitle: isZh ? "查看全部键盘快捷键" : "View all keyboard shortcuts",
                icon: Keyboard,
                keywords: "shortcuts hotkeys keys keyboard help 快捷键 键盘",
                shortcut: "?",
                run: onOpenShortcuts,
              },
            ]
          : []),
      ];

      for (const act of actions) {
        if (
          !lower ||
          act.label.toLowerCase().includes(lower) ||
          act.keywords.toLowerCase().includes(lower)
        ) {
          out.push({
            id: act.id,
            group: isZh ? "快捷动作" : "Quick Actions",
            label: act.label,
            subtitle: act.subtitle,
            shortcut: act.shortcut,
            icon: act.icon,
            onSelect: () => runAndClose(act.run),
          });
        }
      }

      const pluginCommands = resolveCommandProviderEntries(
        commandProviderSlots,
        {
          query: trimmedQuery,
          selectedSpaceSlug,
          navigateNav: onNavigateNav,
          navigateUri: onNavigateUri,
        },
        isZh,
        { hasBuiltinNewChat: Boolean(onNewChat) && shellCaps.isNavEnabled("hub") },
      );
      for (const cmd of pluginCommands) {
        out.push({
          id: cmd.id,
          group: cmd.group,
          label: cmd.label,
          subtitle: cmd.subtitle,
          badge: cmd.badge,
          shortcut: cmd.shortcut,
          uri: cmd.uri,
          icon: Blocks,
          onSelect: () => runAndClose(cmd.run),
        });
      }
    }

    // 5. Primary Navigation (driven by visible shell slots as single source of truth)
    if (bucket === "all") {
      const visibleNavSlots = [...workspaceNavSlots, ...opsNavSlots];
      const seenNavKeys = new Set<string>();
      for (const slot of visibleNavSlots) {
        const key = (slot.navKey ?? slot.id) as NavKey;
        if (!key || seenNavKeys.has(key)) continue;
        seenNavKeys.add(key);
        const label = resolveSlotLabel(slot, locale, t);
        const keywords = [NAV_SEARCH_KEYWORDS[key] ?? "", key, slot.title ?? "", slot.titleZh ?? ""]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        if (!lower || label.toLowerCase().includes(lower) || keywords.includes(lower)) {
          out.push({
            id: `nav:${key}`,
            group: isZh ? "导航视图" : "Navigate",
            label,
            icon: slot.iconComponent ?? Blocks,
            onSelect: () =>
              runAndClose(() => onNavigateNav(key), {
                id: `nav:${key}`,
                label,
                nav: key,
                type: key,
              }),
          });
        }
      }

      // Spaces
      if (shellCaps.isNavEnabled("spaces")) {
        for (const sp of spaces) {
          if (
            !lower ||
            sp.name.toLowerCase().includes(lower) ||
            sp.slug.toLowerCase().includes(lower)
          ) {
            out.push({
              id: `space:${sp.id}`,
              group: isZh ? "切换工作空间" : "Spaces",
              label: sp.name,
              icon: FolderKanban,
              onSelect: () => runAndClose(() => onSelectSpace(sp.slug)),
            });
          }
        }
      }
    }

    // 6. Ask AI fallback whenever user typed a query (only when Hub is enabled)
    if (trimmedQuery.length >= 2 && !isFdbUriQuery && shellCaps.isNavEnabled("hub")) {
      out.push({
        id: `ask-ai:${trimmedQuery}`,
        group: isZh ? "AI 助手" : "Ask AI",
        label: isZh ? `向 AI 员工提问：「${trimmedQuery}」` : `Ask AI: "${trimmedQuery}"`,
        subtitle: isZh
          ? "携带当前关键词进入指挥中心深度检索与解答"
          : "Send this query directly to AI Command Center",
        badge: "AI",
        icon: Bot,
        onSelect: () =>
          runAndClose(() => onNavigateUri(`#/hub?prompt=${encodeURIComponent(trimmedQuery)}`)),
      });
    }

    return out;
  }, [
    bucket,
    commandProviderSlots,
    isFdbUriQuery,
    isZh,
    locale,
    onCreateSpace,
    onCycleTheme,
    onNavigateNav,
    onNavigateUri,
    onNewChat,
    onOpenShortcuts,
    onSelectSpace,
    onToggleLocale,
    opsNavSlots,
    recentItems,
    resolveState.resource,
    resolveState.uri,
    runAndClose,
    searchState.hits,
    searchState.query,
    selectedSpaceSlug,
    shellCaps,
    shouldRemoteSearch,
    spaces,
    t,
    trimmedQuery,
    workspaceNavSlots,
  ]);

  const grouped = useMemo(() => {
    const map = new Map<string, PaletteEntry[]>();
    for (const item of entries) {
      const list = map.get(item.group) ?? [];
      list.push(item);
      map.set(item.group, list);
    }
    return Array.from(map.entries()).map(([group, items]) => ({ group, items }));
  }, [entries]);

  const cursorKey = `${query}\0${bucket}\0${spaceScoped ? "1" : "0"}`;
  const activeIndex = activeCursor.key === cursorKey ? activeCursor.index : 0;
  const safeIndex = entries.length > 0 ? Math.min(activeIndex, entries.length - 1) : -1;

  useEffect(() => {
    if (!open || safeIndex < 0) return;
    itemRefs.current[safeIndex]?.scrollIntoView({ block: "nearest" });
  }, [open, safeIndex]);

  useEffect(() => {
    if (!open || !isTop) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (entries.length === 0) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setActiveCursor((prev) => {
          const cur = prev.key === cursorKey ? prev.index : 0;
          return { key: cursorKey, index: (cur + 1) % entries.length };
        });
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActiveCursor((prev) => {
          const cur = prev.key === cursorKey ? prev.index : 0;
          return { key: cursorKey, index: (cur - 1 + entries.length) % entries.length };
        });
      } else if (e.key === "Enter") {
        e.preventDefault();
        entries[safeIndex]?.onSelect();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [cursorKey, entries, isTop, open, safeIndex]);

  const filterTabs = useMemo<ReadonlyArray<ToneTabItem<FilterBucket>>>(() => {
    const tabs: Array<ToneTabItem<FilterBucket>> = [
      {
        value: "all",
        label: isZh ? "全部" : "All",
        icon: <Layers className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
      },
    ];
    if (shellCaps.isNavEnabled("meetings")) {
      tabs.push({
        value: "meetings",
        label: isZh ? "会议" : "Meetings",
        icon: <Mic className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
      });
    }
    if (shellCaps.isNavEnabled("tables")) {
      tabs.push({
        value: "tables",
        label: isZh ? "业务表" : "Tables",
        icon: <Table2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
      });
    }
    if (shellCaps.isNavEnabled("projects")) {
      tabs.push({
        value: "projects",
        label: isZh ? "项目" : "Projects",
        icon: (
          <Briefcase className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
      });
    }
    if (shellCaps.isNavEnabled("spaces")) {
      tabs.push({
        value: "documents",
        label: isZh ? "资料" : "Docs",
        icon: (
          <FileText className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
      });
    }
    if (shellCaps.isNavEnabled("dev_studio")) {
      tabs.push({
        value: "skills",
        label: isZh ? "技能与扩展" : "Skills",
        icon: <Cpu className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
      });
    }
    if (shellCaps.isNavEnabled("approvals")) {
      tabs.push({
        value: "approvals",
        label: isZh ? "审批" : "Approvals",
        icon: (
          <CheckSquare className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
      });
    }
    tabs.push({
      value: "actions",
      label: isZh ? "快捷动作" : "Actions",
      icon: <Zap className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
    });
    return tabs;
  }, [isZh, shellCaps]);

  const searchPlaceholder = useMemo(() => {
    const domains: string[] = [];
    for (const slot of workspaceNavSlots) {
      if (slot.navKey === "hub") continue;
      const label = resolveSlotLabel(slot, locale, t);
      if (label && !domains.includes(label)) {
        domains.push(label);
      }
      if (domains.length >= 4) break;
    }
    if (domains.length < 4 && shellCaps.isNavEnabled("approvals")) {
      domains.push(t("nav.approvals"));
    }
    if (domains.length === 0) {
      return isZh ? "搜索命令、页面或资源…" : "Search commands, views, or resources…";
    }
    return isZh
      ? `搜索${domains.join("、")}或快捷命令…`
      : `Search ${domains.join(", ").toLowerCase()}, or commands…`;
  }, [isZh, locale, shellCaps, t, workspaceNavSlots]);

  const flatIndexMap = new Map<string, number>();
  entries.forEach((e, idx) => flatIndexMap.set(e.id, idx));

  return (
    <>
      <span ref={portal.probeRef} style={{ display: "none" }} aria-hidden="true" />
      <BaseDialog.Root
        open={open}
        modal={isTop}
        disablePointerDismissal={!isTop}
        onOpenChange={(next, details) => {
          if (!next) {
            if (!isTop && (details.reason === "escape-key" || details.reason === "outside-press")) {
              details.cancel();
              return;
            }
            onClose();
          }
        }}
      >
        <BaseDialog.Portal container={portal.container}>
          <div
            data-tone-portal-layer="true"
            {...portal.attrs}
            className={portal.className || undefined}
            style={{
              display: "contents",
              ...(portal.inlineVars as React.CSSProperties),
            }}
          >
            <BaseDialog.Backdrop
              style={{ zIndex, backgroundColor: "var(--tone-scrim)" }}
              className="tone-modal-scrim tone-scrim-motion fixed inset-0"
            />
            <BaseDialog.Viewport
              style={{ zIndex, fontFamily: "var(--tone-font-sans)" }}
              className="pointer-events-none fixed inset-0 flex items-start justify-center p-3 pt-[max(0.75rem,var(--tone-safe-top))] pb-[max(0.75rem,var(--tone-safe-bottom),var(--tone-keyboard-inset))] sm:pt-[10vh]"
            >
              <BaseDialog.Popup
                aria-modal="true"
                aria-label={isZh ? "全局命令与搜索" : "Global command & search"}
                data-tone-glass-host=""
                data-tone-glass-surface="true"
                className="tone-glass-floating tone-dialog-motion tone-focus pointer-events-auto relative flex max-h-[min(90dvh,calc(100dvh-1.5rem-var(--tone-keyboard-inset)))] w-full max-w-[42rem] min-w-0 flex-col overflow-hidden rounded-[var(--tone-radius-xl)] border text-[var(--tone-ink)]"
              >
                <BaseDialog.Title className="sr-only">
                  {isZh ? "全局命令与搜索" : "Global command & search"}
                </BaseDialog.Title>
                <ToneGlassSurfaceProvider tier="floating">
                  {/* Search Input Header */}
                  <div className="flex items-center gap-2.5 border-b border-[var(--tone-border-subtle)] px-4 py-3">
                    <ToneIconSearch
                      size={16}
                      active={query.length > 0}
                      className="text-[var(--tone-ink-muted)]"
                    />
                    <ToneInput
                      ref={inputRef}
                      type="text"
                      surface="ghost"
                      wrapperClassName="min-w-0 flex-1"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder={searchPlaceholder}
                      aria-label={isZh ? "全局命令与搜索" : "Global command & search"}
                      className="h-auto px-0 py-0 text-[length:max(16px,var(--tone-text-sm))] sm:text-[length:var(--tone-text-sm)]"
                    />
                    {searching && (
                      <ToneSpinner size="sm" locale={toneLocale} className="shrink-0" />
                    )}
                    {query.length > 0 && (
                      <ToneButton
                        variant="ghost"
                        size="icon-sm"
                        aria-label={isZh ? "清空" : "Clear"}
                        className="tone-touch-target h-7 w-7 shrink-0"
                        onClick={() => {
                          setQuery("");
                          inputRef.current?.focus();
                        }}
                      >
                        <X
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      </ToneButton>
                    )}
                    <ToneButton
                      variant="ghost"
                      size="xs"
                      className="tone-touch-target shrink-0"
                      onClick={onClose}
                      aria-label={isZh ? "关闭" : "Close"}
                    >
                      <span className="sm:hidden">
                        <X className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                      </span>
                      <span className="hidden sm:inline">
                        <ToneKbd>ESC</ToneKbd>
                      </span>
                    </ToneButton>
                  </div>

                  {/* Category Filter Tabs + Space Scope Toggle */}
                  <div className="flex items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-3 py-1.5">
                    <div className="min-w-0 flex-1">
                      <ToneTabs
                        items={filterTabs}
                        value={bucket}
                        onChange={setBucket}
                        size="sm"
                        locale={toneLocale}
                        ariaLabel={isZh ? "筛选类别" : "Filter category"}
                      />
                    </div>
                    {selectedSpaceSlug && (
                      <ToneToggle
                        variant="soft"
                        size="xs"
                        pressed={spaceScoped}
                        onPressedChange={setSpaceScoped}
                        ariaLabel={isZh ? "切换当前空间或全组织检索" : "Toggle current space scope"}
                        className="shrink-0"
                      >
                        {spaceScoped
                          ? isZh
                            ? `仅 ${spaces.find((s) => s.slug === selectedSpaceSlug)?.name || selectedSpaceSlug}`
                            : `Space: ${spaces.find((s) => s.slug === selectedSpaceSlug)?.name || selectedSpaceSlug}`
                          : isZh
                            ? "全组织"
                            : "All Org"}
                      </ToneToggle>
                    )}
                  </div>

                  {searchState.failed &&
                    shouldRemoteSearch &&
                    searchState.query === trimmedQuery && (
                      <div className="px-3 pt-2">
                        <ToneAlert
                          tone="warning"
                          variant="soft"
                          title={isZh ? "远端全库搜索暂不可用" : "Federated search unavailable"}
                          locale={toneLocale}
                        >
                          {isZh
                            ? "当前仅显示本地快捷动作与导航项，可稍后重新输入检索。"
                            : "Showing local actions and navigation only. Try searching again shortly."}
                        </ToneAlert>
                      </div>
                    )}

                  {/* Results List (Clean 2-line layout — zero 2~4 char snippet truncation!) */}
                  <ToneScrollArea
                    maxHeight="min(24rem, calc(100dvh - 14rem - var(--tone-keyboard-inset)))"
                    viewportClassName="p-2"
                  >
                    <div
                      role="listbox"
                      aria-label={isZh ? "搜索与命令结果" : "Search and command results"}
                    >
                      {grouped.length === 0 ? (
                        searching ? (
                          <div className="flex items-center justify-center gap-2 py-10 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                            <ToneSpinner size="sm" locale={toneLocale} />
                            <span>{isZh ? "正在全库搜索…" : "Searching across workspace…"}</span>
                          </div>
                        ) : (
                          <ToneEmptyState
                            compact
                            illustration={<SearchRadarIllustration size="sm" animated />}
                            title={isZh ? "未找到匹配内容" : "No matching items found"}
                            action={
                              query.trim() || bucket !== "all" ? (
                                <ToneButton
                                  variant="secondary"
                                  size="sm"
                                  onClick={() => {
                                    setQuery("");
                                    setBucket("all");
                                    inputRef.current?.focus();
                                  }}
                                >
                                  {isZh ? "重置筛选" : "Reset filters"}
                                </ToneButton>
                              ) : undefined
                            }
                          />
                        )
                      ) : (
                        <ToneAnimatedList
                          disableLayout
                          staggerMs={24}
                          maxTotalMs={96}
                          className="space-y-2"
                        >
                          {grouped.map((g, groupIdx) => (
                            <ToneAnimatedItem key={g.group} staggerIndex={groupIdx}>
                              <div className="px-2.5 py-1 text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-muted)]">
                                {g.group}
                              </div>
                              <div className="space-y-0.5">
                                {g.items.map((item) => {
                                  const idx = flatIndexMap.get(item.id) ?? -1;
                                  const active = idx === safeIndex;
                                  const Icon = item.icon;
                                  return (
                                    <ToneButton
                                      key={item.id}
                                      ref={(el) => {
                                        if (idx >= 0) itemRefs.current[idx] = el;
                                      }}
                                      variant="ghost"
                                      role="option"
                                      aria-selected={active}
                                      onMouseEnter={() =>
                                        idx >= 0 && setActiveCursor({ key: cursorKey, index: idx })
                                      }
                                      onClick={() => item.onSelect()}
                                      className={toneCn(
                                        "tone-pressable relative min-h-[44px] h-auto w-full items-start justify-start gap-2.5 rounded-[var(--tone-radius-md)] px-2.5 py-2 text-left font-normal transition-[background-color,color,transform] duration-[var(--tone-dur-micro)]",
                                        active
                                          ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)] hover:bg-[var(--tone-bg-selected)] before:pointer-events-none before:absolute before:inset-y-1.5 before:start-0.5 before:w-[2.5px] before:rounded-[var(--tone-radius-pill)] before:bg-[var(--tone-accent)]"
                                          : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)]",
                                      )}
                                    >
                                      <span
                                        className={toneCn(
                                          "mt-0.5 inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--tone-radius-sm)] transition-colors duration-[var(--tone-dur-micro)]",
                                          active
                                            ? "bg-[var(--tone-bg-surface)] text-[var(--tone-ink)]"
                                            : "bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-muted)]",
                                        )}
                                      >
                                        {item.ecosystemTool ? (
                                          <EcosystemLogo
                                            tool={item.ecosystemTool}
                                            size={15}
                                            variant="duotone"
                                          />
                                        ) : (
                                          <Icon
                                            aria-hidden="true"
                                            className="h-3.5 w-3.5"
                                            strokeWidth={TONE_ICON_STROKE}
                                            absoluteStrokeWidth
                                          />
                                        )}
                                      </span>
                                      <div className="min-w-0 flex-1 space-y-0.5">
                                        <div className="flex items-center justify-between gap-2">
                                          <span className="min-w-0 flex-1 truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                                            {renderMatchHighlight(item.label, trimmedQuery)}
                                          </span>
                                          <div className="flex shrink-0 items-center gap-1.5">
                                            {item.spaceTag && (
                                              <span className="max-w-[96px] truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                                                {item.spaceTag}
                                              </span>
                                            )}
                                            {item.badge && (
                                              <ToneBadge tone="neutral">{item.badge}</ToneBadge>
                                            )}
                                            {item.shortcut && <ToneKbd>{item.shortcut}</ToneKbd>}
                                          </div>
                                        </div>
                                        {item.subtitle && (
                                          <span className="block line-clamp-1 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                                            {item.subtitle}
                                          </span>
                                        )}
                                      </div>
                                    </ToneButton>
                                  );
                                })}
                              </div>
                            </ToneAnimatedItem>
                          ))}
                        </ToneAnimatedList>
                      )}
                    </div>
                  </ToneScrollArea>

                  {/* Footer Keyboard Hints (desktop only; saves vertical room above mobile keyboard) */}
                  <div className="hidden flex-wrap items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] px-4 py-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] sm:flex">
                    <div className="flex items-center gap-3">
                      <span className="inline-flex items-center gap-1">
                        <ToneKbd>↑</ToneKbd>
                        <ToneKbd>↓</ToneKbd>
                        <span>{isZh ? "切换" : "Navigate"}</span>
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <ToneKbd>↵</ToneKbd>
                        <span>{isZh ? "打开" : "Select"}</span>
                      </span>
                    </div>
                    <span>
                      {isZh ? "按分类筛选或直接输入关键词" : "Filter by category or type to search"}
                    </span>
                  </div>
                </ToneGlassSurfaceProvider>
              </BaseDialog.Popup>
            </BaseDialog.Viewport>
          </div>
        </BaseDialog.Portal>
      </BaseDialog.Root>
    </>
  );
}

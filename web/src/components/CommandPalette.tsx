import {
  BarChart3,
  Blocks,
  Bot,
  Briefcase,
  CheckSquare,
  FileText,
  FolderKanban,
  Globe,
  Keyboard,
  Link2,
  Mic,
  Plus,
  Settings,
  SunMoon,
  Table2,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { api, isAbortError } from "@/api";
import { ToneButton } from "@/components/ui/button";
import { ToneCommandDialog, type ToneCommandItem } from "@/components/ui/command-dialog";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneKbd } from "@/components/ui/kbd";
import { useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import {
  type FdbNavigateHandler,
  type NavKey,
  formatFdbUriLabel,
  parseFdbUri,
} from "@/lib/navigation";
import type { GlobalSearchHit, ResolvedResource, SpaceSummary } from "@/types";

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  triggerSource?: "keyboard" | "pointer";
  spaces: SpaceSummary[];
  onNavigateNav: (nav: NavKey) => void;
  onSelectSpace: (slug: string) => void;
  onNavigateUri: FdbNavigateHandler;
  onCreateSpace: () => void;
  onNewChat?: () => void;
  onCycleTheme: () => void;
  onToggleLocale: () => void;
  onOpenShortcuts?: () => void;
}

const HIT_TYPE_LABELS: Readonly<Record<string, TranslationKey>> = {
  approval: "palette.type.approval",
  meeting: "palette.type.meeting",
  document: "palette.type.document",
  file: "palette.type.document",
  table: "palette.type.table",
  record: "palette.type.record",
  project: "palette.type.project",
  conversation: "palette.type.conversation",
  chat: "palette.type.conversation",
  workflow: "palette.type.workflow",
  app: "palette.type.app",
};

function cleanSearchSnippet(raw?: string): string {
  if (!raw) return "";
  return raw
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/_?Template:\s*[^_\n]+_?/gi, " ")
    .replace(/(?:^|\s)#{1,6}\s+/g, " ")
    .replace(/(\*\*|__|~~|`|[*])/g, "")
    .replace(/(^|\s)_([^_\n]+)_($|[\s.,;:!?])/g, "$1$2$3")
    .replace(/\s+/g, " ")
    .trim();
}

function dedupeSearchHits(hits: GlobalSearchHit[]): GlobalSearchHit[] {
  const out: GlobalSearchHit[] = [];
  const seenUri = new Set<string>();
  const seenMeetingTitle = new Set<string>();

  // Prioritize canonical entities (meeting/conversation/table/approval/project) over raw chunks
  const prioritized = [...hits].sort((a, b) => {
    const aIsDoc = a.type === "document" || a.type === "file" ? 1 : 0;
    const bIsDoc = b.type === "document" || b.type === "file" ? 1 : 0;
    return aIsDoc - bIsDoc;
  });

  for (const hit of prioritized) {
    const baseUri = (hit.uri || "").split("#")[0].trim().toLowerCase();
    const normTitle = (hit.title || "").trim().toLowerCase();
    const isMeetingLike =
      hit.type === "meeting" ||
      baseUri.includes("/meeting/") ||
      baseUri.includes("/.meetings/") ||
      baseUri.includes("ext:meetings");
    const meetingKey = `${(hit.space_slug || "").toLowerCase()}\0${normTitle}`;

    if (baseUri && seenUri.has(baseUri)) continue;
    if (isMeetingLike && normTitle && seenMeetingTitle.has(meetingKey)) continue;

    if (baseUri) seenUri.add(baseUri);
    if (isMeetingLike && normTitle) seenMeetingTitle.add(meetingKey);
    out.push(hit);
  }
  return out;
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
    case "space":
      return FolderKanban;
    default:
      return FileText;
  }
}

function renderEntryIcon(Icon: LucideIcon) {
  return (
    <Icon
      className="h-4 w-4 shrink-0"
      strokeWidth={TONE_ICON_STROKE}
      absoluteStrokeWidth
      aria-hidden="true"
    />
  );
}

export function CommandPalette({
  open,
  onClose,
  triggerSource = "pointer",
  spaces,
  onNavigateNav,
  onSelectSpace,
  onNavigateUri,
  onCreateSpace,
  onNewChat,
  onCycleTheme,
  onToggleLocale,
  onOpenShortcuts,
}: CommandPaletteProps) {
  const { toneLocale, t } = useI18n();

  const [query, setQuery] = useState("");
  const [searchRetryTick, setSearchRetryTick] = useState(0);
  const [searchState, setSearchState] = useState<{
    query: string;
    hits: GlobalSearchHit[];
    settled: boolean;
    failed: boolean;
  }>({ query: "", hits: [], settled: true, failed: false });
  const [resolveState, setResolveState] = useState<{
    uri: string;
    resource: ResolvedResource | null;
    settled: boolean;
  }>({ uri: "", resource: null, settled: true });

  const trimmedQuery = query.trim();
  const isFdbUriQuery =
    trimmedQuery.toLowerCase().startsWith("fdb://") && Boolean(parseFdbUri(trimmedQuery));
  const shouldRemoteSearch =
    open && trimmedQuery.length >= 2 && !trimmedQuery.toLowerCase().startsWith("fdb://");

  // Debounced live fdb:// URI resolver (`GET /api/v1/resources/resolve`)
  useEffect(() => {
    if (!open || !isFdbUriQuery) return;
    let cancelled = false;
    const controller = new AbortController();
    const uri = trimmedQuery;
    const timer = window.setTimeout(() => {
      api
        .resolveResourceUri(uri, { signal: controller.signal })
        .then((res) => {
          if (!cancelled) {
            setResolveState({ uri, resource: res, settled: true });
          }
        })
        .catch((err: unknown) => {
          if (!cancelled && !isAbortError(err)) {
            setResolveState({ uri, resource: null, settled: true });
          }
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [isFdbUriQuery, open, trimmedQuery]);

  const resolvedResource =
    isFdbUriQuery && resolveState.uri === trimmedQuery ? resolveState.resource : null;
  const resolvingUri =
    isFdbUriQuery && (resolveState.uri !== trimmedQuery || !resolveState.settled);

  // Debounced federated search (`GET /api/v1/search`) with graceful recovery state
  useEffect(() => {
    if (!shouldRemoteSearch) return;
    let cancelled = false;
    const controller = new AbortController();
    const q = trimmedQuery;
    const timer = window.setTimeout(() => {
      api
        .globalSearch(q, { limit: 12, signal: controller.signal })
        .then((res) => {
          if (!cancelled) {
            setSearchState({ query: q, hits: res.items ?? [], settled: true, failed: false });
          }
        })
        .catch((err: unknown) => {
          if (!cancelled && !isAbortError(err)) {
            setSearchState({ query: q, hits: [], settled: true, failed: true });
          }
        });
    }, 180);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [searchRetryTick, shouldRemoteSearch, trimmedQuery]);

  const remoteHits = useMemo(
    () =>
      shouldRemoteSearch && searchState.query === trimmedQuery
        ? dedupeSearchHits(searchState.hits)
        : [],
    [searchState.hits, searchState.query, shouldRemoteSearch, trimmedQuery],
  );
  const searchFailed =
    shouldRemoteSearch &&
    searchState.query === trimmedQuery &&
    searchState.settled &&
    searchState.failed;
  const isIncompleteFdbUri = trimmedQuery.toLowerCase().startsWith("fdb://") && !isFdbUriQuery;
  const searching =
    resolvingUri ||
    (shouldRemoteSearch && (searchState.query !== trimmedQuery || !searchState.settled));

  const items = useMemo<ToneCommandItem[]>(() => {
    const q = query.trim();
    const lower = q.toLowerCase();
    const out: ToneCommandItem[] = [];

    // 1. Direct fdb:// URI navigation enriched with live `GET /api/v1/resources/resolve` metadata
    if (isFdbUriQuery) {
      const statsText =
        resolvedResource && resolvedResource.found !== false
          ? [
              resolvedResource.space_name || resolvedResource.space_slug,
              t("palette.resolveStats", {
                backlinks: resolvedResource.backlinks_count ?? 0,
                comments: resolvedResource.comments_count ?? 0,
              }),
            ]
              .filter(Boolean)
              .join(" · ")
          : null;

      const label =
        resolvedResource?.title && resolvedResource.found !== false
          ? resolvedResource.title
          : t("palette.openUri", { uri: formatFdbUriLabel(q) });

      const hint = resolvingUri
        ? t("palette.resolveLoading")
        : resolvedResource?.found === false
          ? t("palette.resolveNotFound")
          : statsText || q;

      const UriIcon = resolvedResource?.kind ? iconForHitType(resolvedResource.kind) : Link2;
      out.push({
        id: `uri:${q}`,
        group: "fdb://",
        label,
        hint,
        icon: renderEntryIcon(UriIcon),
        onSelect: () => {
          onNavigateUri(resolvedResource?.uri || q);
        },
      });
    }

    // 2. Remote federated search results (deduplicated & cleaned)
    const resultsGroup = t("palette.group.results");
    for (const hit of remoteHits) {
      const uri = hit.uri;
      const typeKey = HIT_TYPE_LABELS[hit.type.toLowerCase()];
      const typeLabel = typeKey ? t(typeKey) : hit.type;
      const cleanedSnippet = cleanSearchSnippet(hit.snippet);
      const hintParts = [typeLabel, hit.space_name || hit.space_slug, cleanedSnippet].filter(
        Boolean,
      );
      out.push({
        id: `hit:${hit.type}:${hit.id ?? uri}:${hit.title}`,
        group: resultsGroup,
        label: hit.title || formatFdbUriLabel(uri),
        hint: hintParts.join(" · "),
        icon: renderEntryIcon(iconForHitType(hit.type)),
        onSelect: () => {
          if (uri) {
            onNavigateUri(uri);
          } else if (hit.space_slug) {
            onSelectSpace(hit.space_slug);
          }
        },
      });
    }

    // 3. Views navigation
    const navigateGroup = t("palette.group.navigate");
    const navEntries: Array<{ key: NavKey; label: string; icon: LucideIcon; keywords: string }> = [
      { key: "hub", label: t("nav.hub"), icon: Bot, keywords: "hub ai chat agent 指挥中心 对话" },
      {
        key: "spaces",
        label: t("nav.vault"),
        icon: FolderKanban,
        keywords: "spaces vault files 空间 文件",
      },
      {
        key: "projects",
        label: t("nav.projects"),
        icon: Briefcase,
        keywords: "projects memory 项目",
      },
      {
        key: "tables",
        label: t("nav.tables"),
        icon: Table2,
        keywords: "tables base grid kanban 多维表",
      },
      {
        key: "meetings",
        label: t("nav.meetings"),
        icon: Mic,
        keywords: "meetings notes audio 会议",
      },
      {
        key: "approvals",
        label: t("nav.approvals"),
        icon: CheckSquare,
        keywords: "approvals hitl 审批",
      },
      {
        key: "workflows",
        label: t("nav.automations"),
        icon: Workflow,
        keywords: "workflows automations cron 工作流 自动化",
      },
      {
        key: "dev_studio",
        label: t("nav.devStudio"),
        icon: Blocks,
        keywords: "dev studio apps skills mcp erp 开发工坊",
      },
      {
        key: "dashboard",
        label: t("nav.dashboard"),
        icon: BarChart3,
        keywords: "dashboard cost impact roi 看板 仪表盘",
      },
      {
        key: "settings",
        label: t("nav.settings"),
        icon: Settings,
        keywords: "settings models channels ops 设置",
      },
    ];
    for (const item of navEntries) {
      if (
        !lower ||
        item.label.toLowerCase().includes(lower) ||
        item.keywords.toLowerCase().includes(lower)
      ) {
        out.push({
          id: `nav:${item.key}`,
          group: navigateGroup,
          label: item.label,
          keywords: item.keywords,
          icon: renderEntryIcon(item.icon),
          onSelect: () => {
            onNavigateNav(item.key);
          },
        });
      }
    }

    // 4. Spaces
    const spacesGroup = t("palette.group.spaces");
    for (const sp of spaces) {
      if (
        !lower ||
        sp.name.toLowerCase().includes(lower) ||
        sp.slug.toLowerCase().includes(lower)
      ) {
        out.push({
          id: `space:${sp.id}`,
          group: spacesGroup,
          label: sp.name,
          hint: sp.slug,
          icon: renderEntryIcon(FolderKanban),
          onSelect: () => {
            onSelectSpace(sp.slug);
          },
        });
      }
    }

    // 5. Quick Actions
    const actionsGroup = t("palette.group.actions");
    const actions: Array<{
      id: string;
      label: string;
      icon: LucideIcon;
      keywords: string;
      shortcut?: string;
      run: () => void;
    }> = [
      ...(onNewChat
        ? [
            {
              id: "action:new-chat",
              label: t("palette.action.newChat"),
              icon: Bot,
              keywords: "new chat conversation ai agent 新建 对话 提问",
              run: onNewChat,
            },
          ]
        : []),
      {
        id: "action:new-space",
        label: t("palette.action.newSpace"),
        icon: Plus,
        keywords: "create new space vault 新建 空间 资料库",
        run: onCreateSpace,
      },
      {
        id: "action:open-tables",
        label: t("palette.action.openTables"),
        icon: Table2,
        keywords: "new table base spreadsheet 新建 业务表 多维表",
        run: () => onNavigateNav("tables"),
      },
      {
        id: "action:open-projects",
        label: t("palette.action.openProjects"),
        icon: Briefcase,
        keywords: "new project memory workspace 新建 项目 空间",
        run: () => onNavigateNav("projects"),
      },
      {
        id: "action:open-workflows",
        label: t("palette.action.openWorkflows"),
        icon: Workflow,
        keywords: "new workflow automation schedule 新建 自动流程 工作流",
        run: () => onNavigateNav("workflows"),
      },
      {
        id: "action:open-meetings",
        label: t("palette.action.openMeetings"),
        icon: Mic,
        keywords: "import meeting audio transcript 导入 会议 录音 纪要",
        run: () => onNavigateNav("meetings"),
      },
      {
        id: "action:open-approvals",
        label: t("palette.action.openApprovals"),
        icon: CheckSquare,
        keywords: "review approvals pending hitl 审批 拍板 待办",
        run: () => onNavigateNav("approvals"),
      },
      {
        id: "action:theme",
        label: t("palette.action.toggleTheme"),
        icon: SunMoon,
        keywords: "theme dark light mode appearance 主题 深色 浅色 外观",
        run: onCycleTheme,
      },
      {
        id: "action:locale",
        label: t("palette.action.toggleLocale"),
        icon: Globe,
        keywords: "language locale english chinese 语言 中文 英文",
        run: onToggleLocale,
      },
      ...(onOpenShortcuts
        ? [
            {
              id: "action:shortcuts",
              label: toneLocale === "zh" ? "查看全部快捷键" : "View keyboard shortcuts",
              icon: Keyboard,
              keywords: "shortcuts hotkeys keys keyboard help ? 快捷键 键盘 帮助",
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
          group: actionsGroup,
          label: act.label,
          keywords: act.keywords,
          shortcut: act.shortcut,
          icon: renderEntryIcon(act.icon),
          onSelect: act.run,
        });
      }
    }

    return out;
  }, [
    isFdbUriQuery,
    onCreateSpace,
    onCycleTheme,
    onNavigateNav,
    onNavigateUri,
    onNewChat,
    onOpenShortcuts,
    onSelectSpace,
    onToggleLocale,
    query,
    remoteHits,
    resolvedResource,
    resolvingUri,
    spaces,
    t,
    toneLocale,
  ]);

  const emptyMessage = searching ? (
    t("palette.searching")
  ) : (
    <div className="space-y-2.5 px-4">
      <div className="text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink-secondary)]">
        {searchFailed ? t("palette.searchFailed") : t("palette.empty")}
      </div>
      <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
        {isIncompleteFdbUri ? t("palette.emptyUriHint") : t("palette.emptyHint")}
      </p>
      {(searchFailed || trimmedQuery.length > 0) && (
        <div className="flex items-center justify-center gap-2 pt-0.5">
          {searchFailed && (
            <ToneButton
              variant="secondary"
              size="xs"
              onClick={() => {
                setSearchState((prev) => ({ ...prev, settled: false, failed: false }));
                setSearchRetryTick((n) => n + 1);
              }}
            >
              {t("common.refresh")}
            </ToneButton>
          )}
          {trimmedQuery.length > 0 && (
            <ToneButton variant="ghost" size="xs" onClick={() => setQuery("")}>
              {t("palette.clearQuery")}
            </ToneButton>
          )}
        </div>
      )}
    </div>
  );

  return (
    <ToneCommandDialog
      open={open}
      onClose={onClose}
      triggerSource={triggerSource}
      items={items}
      query={query}
      onQueryChange={setQuery}
      filterItems={false}
      loading={searching}
      locale={toneLocale}
      placeholder={t("palette.placeholder")}
      emptyMessage={emptyMessage}
      closeOnSelect
      className="max-w-xl"
      footer={
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] px-4 py-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1">
              <ToneKbd>↑</ToneKbd>
              <ToneKbd>↓</ToneKbd>
              <span>{t("palette.hint.navigate")}</span>
            </span>
            <span className="inline-flex items-center gap-1">
              <ToneKbd>↵</ToneKbd>
              <span>{t("palette.hint.select")}</span>
            </span>
          </div>
          <span className="inline-flex items-center gap-1">
            <ToneKbd>Esc</ToneKbd>
            <span>{t("palette.hint.close")}</span>
          </span>
        </div>
      }
    />
  );
}

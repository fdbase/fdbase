/**
 * CommandPalette — Native `⌘K` Command Center built on `nsh/base` Dialog + Command (ZC-08).
 * - Uses native `CommandItem.shortcut` and `CommandItem.checked` with custom `renderItem` keycaps.
 * - Sets `filterable={false}` so remote `/api/v1/search` full-text body hits are NEVER filtered out.
 * - Supports MRU recent actions (persisted in NSH `Storage`), `>` / `#` / `@` prefix scoping,
 *   and instant Space / Server instance switching.
 * - Zero hardcoded shortcut glyphs; all shortcut combos come from `src/lib/shortcuts.ts`.
 */
import { cleanup, computed, createMotion, type JSX, signal, Storage, Text, View } from "nsh";
import { Command, type CommandEntry, type CommandItem, Dialog } from "nsh/base";
import { apiClient } from "../lib/api";
import { t } from "../lib/i18n";
import {
  getRouteShortcutCombo,
  getWorkbenchShortcutCombo,
} from "../lib/shortcuts";
import {
  activeRoute,
  activeRouteParams,
  activeServer,
  activeSpace,
  activeSpaceId,
  appearanceMode,
  commandPaletteOpen,
  extensionSlotContributions,
  handleExtensionSlotAction,
  isSpacePluginEnabled,
  navigate,
  quickCaptureOpen,
  requestNewItem,
  selectSpace,
  servers,
  setAppearanceMode,
  spaces,
  switchServer,
  toggleInspector,
  toggleInspectorFullView,
  toggleSidebarCollapsed,
  zenMode,
} from "../lib/store";
import type { SearchHit } from "../lib/types";
import { ExtensionSlotHost, G2, ToneIcon } from "../ui";
import { shellText } from "./shellHelpers";

const PREF_COMMAND_MRU = "fdbase.pref.commandMru";
const MAX_MRU_ITEMS = 5;

const mruCommandIds = signal<string[]>([]);
let mruLoaded = false;

async function ensureMruLoaded(): Promise<void> {
  if (mruLoaded) return;
  mruLoaded = true;
  try {
    const raw = await Storage.getItem(PREF_COMMAND_MRU);
    if (!raw) return;
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      mruCommandIds.set(
        parsed.filter((x): x is string => typeof x === "string").slice(0, MAX_MRU_ITEMS),
      );
    }
  } catch {
    // ignore storage errors
  }
}

export function recordCommandMru(commandId: string): void {
  if (!commandId || commandId.startsWith("hit:")) return;
  mruCommandIds.update((prev) => {
    const next = [commandId, ...prev.filter((id) => id !== commandId)].slice(0, MAX_MRU_ITEMS);
    void Storage.setItem(PREF_COMMAND_MRU, JSON.stringify(next)).catch(() => undefined);
    return next;
  });
}

export function clearCommandMruForTest(): void {
  mruCommandIds.set([]);
  mruLoaded = true;
}

export type CommandPaletteScope = "all" | "commands" | "spaces" | "servers";

export interface ParsedPaletteQuery {
  scope: CommandPaletteScope;
  term: string;
}

/** Parses `>` (commands), `#` (spaces/workspace), `@` (servers/agents) prefix scoping. */
export function parseCommandPaletteQuery(raw: string): ParsedPaletteQuery {
  const trimmed = raw.trimStart();
  if (trimmed.startsWith(">")) {
    return { scope: "commands", term: trimmed.slice(1).trim() };
  }
  if (trimmed.startsWith("#")) {
    return { scope: "spaces", term: trimmed.slice(1).trim() };
  }
  if (trimmed.startsWith("@")) {
    return { scope: "servers", term: trimmed.slice(1).trim() };
  }
  return { scope: "all", term: trimmed.trim() };
}

/** Strips redundant inline ` (⌘...)` / ` (⌥...)` suffix from legacy action labels when native `shortcut` is rendered. */
function stripTrailingShortcutHint(label: string): string {
  return label.replace(/\s*\([^)]*[⌘⌥⇧⌃][^)]*\)\s*$/, "").trim();
}

function matchesQuery(item: CommandItem, lowerTerm: string): boolean {
  if (!lowerTerm) return true;
  if (item.label.toLowerCase().includes(lowerTerm)) return true;
  if (item.group && item.group.toLowerCase().includes(lowerTerm)) return true;
  if (item.keywords) {
    for (const kw of item.keywords) {
      if (kw.toLowerCase().includes(lowerTerm)) return true;
    }
  }
  return false;
}

function isCalendarPluginEnabled(): boolean {
  const enabled = activeSpace()?.enabled_plugins;
  if (!Array.isArray(enabled)) return true;
  return enabled.includes("core.calendar") || enabled.includes("calendar");
}

function buildNavItems(): CommandItem[] {
  const cur = activeRoute();
  const items: CommandItem[] = [
    {
      id: "nav:home",
      label: t("cmd.nav.home"),
      group: t("cmd.group.nav"),
      shortcut: getRouteShortcutCombo("home"),
      checked: cur === "home",
      keywords: ["home", "workspace", "主页"],
    },
    {
      id: "nav:workspace",
      label: t("cmd.nav.workspace"),
      group: t("cmd.group.nav"),
      shortcut: getRouteShortcutCombo("workspace"),
      checked: cur === "workspace" || cur === "pages" || cur === "tables" || cur === "files",
      keywords: ["workspace", "knowledge", "kb", "知识库", "文档", "数据表", "文件"],
    },
    {
      id: "nav:pages",
      label: t("cmd.nav.pages"),
      group: t("cmd.group.nav"),
      keywords: ["pages", "kb", "markdown", "文档"],
    },
    {
      id: "nav:tables",
      label: t("cmd.nav.tables"),
      group: t("cmd.group.nav"),
      keywords: ["tables", "grid", "kanban", "数据表"],
    },
    {
      id: "nav:files",
      label: t("cmd.nav.files"),
      group: t("cmd.group.nav"),
      keywords: ["files", "workspace", "文件"],
    },
    {
      id: "nav:memory",
      label: t("cmd.nav.memory"),
      group: t("cmd.group.nav"),
      shortcut: getRouteShortcutCombo("memory"),
      checked: cur === "memory",
      keywords: ["memory", "recall", "记忆"],
    },
    {
      id: "nav:agent",
      label: t("cmd.nav.agent"),
      group: t("cmd.group.nav"),
      shortcut: getRouteShortcutCombo("agent"),
      checked: cur === "agent",
      keywords: ["agent", "chat", "terminal", "diff", "对话"],
    },
    {
      id: "nav:bots",
      label: t("cmd.nav.bots"),
      group: t("cmd.group.nav"),
      shortcut: getRouteShortcutCombo("bots"),
      checked: cur === "bots",
      keywords: ["bots", "colleagues", "team", "rooms", "AI 同事", "协作群"],
    },
    ...(isCalendarPluginEnabled()
      ? [
          {
            id: "nav:calendar",
            label: t("cmd.nav.calendar"),
            group: t("cmd.group.nav"),
            shortcut: getRouteShortcutCombo("calendar"),
            checked: cur === "calendar",
            keywords: ["calendar", "schedule", "events", "freebusy", "ics", "日历", "日程", "排期"],
          },
        ]
      : []),
    {
      id: "nav:meetings",
      label: t("cmd.nav.meetings"),
      group: t("cmd.group.nav"),
      shortcut: getRouteShortcutCombo("meetings"),
      checked: cur === "meetings",
      keywords: ["meetings", "audio", "record", "minutes", "会议", "录音", "纪要"],
    },
    ...(isSpacePluginEnabled("core.workflows")
      ? [
          {
            id: "nav:workflows",
            label: t("cmd.nav.workflows"),
            group: t("cmd.group.nav"),
            checked: cur === "workflows",
            keywords: ["workflows", "dag", "automation", "runs", "工作流", "自动化", "编排"],
          },
        ]
      : []),
    {
      id: "nav:approvals",
      label: t("cmd.nav.approvals"),
      group: t("cmd.group.nav"),
      checked: cur === "settings" && activeRouteParams().settingsSection === "approvals",
      keywords: ["approvals", "hitl", "review", "audit", "审批", "审批记录", "审批日志", "审批中心"],
    },
    {
      id: "nav:plugins",
      label: t("cmd.nav.plugins"),
      group: t("cmd.group.nav"),
      shortcut: getRouteShortcutCombo("plugins"),
      checked: cur === "plugins",
      keywords: ["plugins", "marketplace", "store", "插件市场", "商店"],
    },
    {
      id: "nav:settings",
      label: t("cmd.nav.settings"),
      group: t("cmd.group.nav"),
      shortcut: getWorkbenchShortcutCombo("nav.preferences"),
      checked: cur === "settings",
      keywords: ["settings", "servers", "audio", "设置"],
    },
  ];
  return items;
}

function buildActionItems(): CommandItem[] {
  const mode = appearanceMode();
  return [
    {
      id: "act:new-item",
      label: stripTrailingShortcutHint(t("cmd.act.newItem")),
      group: t("cmd.group.actions"),
      shortcut: getWorkbenchShortcutCombo("item.new"),
      keywords: ["new", "create", "新建"],
    },
    {
      id: "act:new-bot",
      label: t("cmd.act.newBot"),
      group: t("cmd.group.actions"),
      keywords: ["bot", "new", "colleague", "新建 AI 同事", "同事"],
    },
    {
      id: "act:quick-capture",
      label: stripTrailingShortcutHint(t("cmd.act.quickCapture")),
      group: t("cmd.group.actions"),
      shortcut: getWorkbenchShortcutCombo("quick_capture.toggle"),
      keywords: ["capture", "note", "捕获"],
    },
    {
      id: "act:sidebar",
      label: stripTrailingShortcutHint(t("cmd.act.sidebar")),
      group: t("cmd.group.actions"),
      shortcut: getWorkbenchShortcutCombo("sidebar.cycle"),
      keywords: ["sidebar", "rail", "侧边栏"],
    },
    {
      id: "act:inspector",
      label: stripTrailingShortcutHint(t("cmd.act.inspector")),
      group: t("cmd.group.actions"),
      shortcut: getWorkbenchShortcutCombo("inspector.toggle"),
      keywords: ["inspector", "diff", "terminal", "检查器"],
    },
    {
      id: "act:inspector-full",
      label: shellText("切换检查器宽屏", "Toggle Inspector Full View"),
      group: t("cmd.group.actions"),
      shortcut: getWorkbenchShortcutCombo("inspector.full_view"),
      keywords: ["inspector", "full", "wide", "检查器", "宽屏"],
    },
    {
      id: "act:zen",
      label: stripTrailingShortcutHint(t("cmd.act.zen")),
      group: t("cmd.group.actions"),
      shortcut: getWorkbenchShortcutCombo("zen.toggle"),
      checked: zenMode(),
      keywords: ["zen", "focus", "专注"],
    },
    {
      id: "act:theme-light",
      label: t("cmd.act.themeLight"),
      group: t("cmd.group.appearance"),
      checked: mode === "light",
      keywords: ["light", "theme", "浅色"],
    },
    {
      id: "act:theme-dark",
      label: t("cmd.act.themeDark"),
      group: t("cmd.group.appearance"),
      checked: mode === "dark",
      keywords: ["dark", "theme", "深色"],
    },
    {
      id: "act:theme-system",
      label: t("cmd.act.themeSystem"),
      group: t("cmd.group.appearance"),
      checked: mode === "system",
      keywords: ["system", "theme", "系统"],
    },
  ];
}

function buildSpaceItems(): CommandItem[] {
  const activeId = activeSpaceId();
  const groupLabel = t("nav.spaces");
  return spaces().map((sp) => ({
    id: `space:${sp.id}`,
    label: sp.name,
    group: groupLabel,
    checked: sp.id === activeId,
    keywords: ["space", "空间", sp.slug ?? "", sp.id],
  }));
}

function buildServerItems(): CommandItem[] {
  const activeId = activeServer()?.id;
  const groupLabel = t("nav.servers");
  return servers().map((srv) => ({
    id: `server:${srv.id}`,
    label: srv.name || srv.origin,
    group: groupLabel,
    checked: srv.id === activeId,
    keywords: ["server", "instance", "服务器", "实例", srv.origin, srv.isLocal ? "local" : "remote"],
  }));
}

export function CommandPalette(): JSX.Element {
  return (
    <If when={commandPaletteOpen()}>
      <CommandPaletteInner />
    </If>
  );
}

function CommandPaletteInner(): JSX.Element {
  void ensureMruLoaded();

  const query = signal("");
  const loading = signal(false);
  const remoteHits = signal<SearchHit[]>([]);
  const panelMotion = createMotion({
    enter: {
      keyframes: { opacity: [0, 1], scale: [0.97, 1], translateY: [6, 0] },
      spring: { stiffness: 420, damping: 34 },
    },
  });
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let activeController: AbortController | null = null;

  const cancelPendingSearch = () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (activeController) {
      activeController.abort();
      activeController = null;
    }
  };

  cleanup(cancelPendingSearch);

  const handleQueryChange = (next: string) => {
    query.set(next);
    cancelPendingSearch();
    const parsed = parseCommandPaletteQuery(next);
    if (parsed.scope === "commands" || parsed.term.length < 2) {
      remoteHits.set([]);
      loading.set(false);
      return;
    }
    loading.set(true);
    const controller = new AbortController();
    activeController = controller;
    debounceTimer = setTimeout(() => {
      void apiClient
        .search(parsed.term, activeSpaceId(), controller.signal)
        .then((res) => {
          const items = res.items ?? [];
          if (parsed.scope === "spaces") {
            remoteHits.set(
              items.filter((h) => h.kind === "page" || h.kind === "table" || h.kind === "file"),
            );
          } else if (parsed.scope === "servers") {
            remoteHits.set(items.filter((h) => h.kind === "conversation"));
          } else {
            remoteHits.set(items);
          }
        })
        .catch(() => {
          remoteHits.set([]);
        })
        .finally(() => {
          if (activeController === controller) loading.set(false);
        });
    }, 180);
  };

  const allItems = computed<CommandItem[]>(() => {
    const parsed = parseCommandPaletteQuery(query());
    const lowerTerm = parsed.term.toLowerCase();

    const navItems = buildNavItems();
    const actionItems = buildActionItems();
    const spaceItems = buildSpaceItems();
    const serverItems = buildServerItems();

    // Remote hits are NEVER filtered locally (filterable={false} prevents killing body-text matches)
    const hitItems: CommandItem[] = remoteHits().map((hit) => ({
      id: `hit:${hit.id}`,
      label: hit.subtitle ? `${hit.title} · ${hit.subtitle}` : hit.title,
      group: t("cmd.group.search"),
      keywords: [hit.kind, hit.subtitle ?? ""],
    }));

    if (parsed.scope === "commands") {
      return [...actionItems, ...navItems].filter((item) => matchesQuery(item, lowerTerm));
    }

    if (parsed.scope === "spaces") {
      const matchedSpaces = spaceItems.filter((item) => matchesQuery(item, lowerTerm));
      const workspaceNav = navItems
        .filter((item) =>
          item.id === "nav:workspace" ||
          item.id === "nav:pages" ||
          item.id === "nav:tables" ||
          item.id === "nav:files",
        )
        .filter((item) => matchesQuery(item, lowerTerm));
      return [...hitItems, ...matchedSpaces, ...workspaceNav];
    }

    if (parsed.scope === "servers") {
      const matchedServers = serverItems.filter((item) => matchesQuery(item, lowerTerm));
      const agentNav = navItems
        .filter((item) => item.id === "nav:agent" || item.id === "nav:bots")
        .filter((item) => matchesQuery(item, lowerTerm));
      return [...hitItems, ...matchedServers, ...agentNav];
    }

    // Default "all" scope
    const catalog = [...navItems, ...actionItems, ...spaceItems, ...serverItems];

    if (!lowerTerm) {
      const catalogById = new Map(catalog.map((item) => [item.id, item]));
      const mruGroupLabel = shellText("最近操作", "Recent");
      const mruItems: CommandItem[] = [];
      for (const id of mruCommandIds()) {
        const found = catalogById.get(id);
        if (found) {
          mruItems.push({ ...found, id: `mru:${found.id}`, group: mruGroupLabel });
        }
      }
      return [...mruItems, ...navItems, ...spaceItems, ...serverItems, ...actionItems];
    }

    const localMatched = catalog.filter((item) => matchesQuery(item, lowerTerm));
    return [...hitItems, ...localMatched];
  });

  const handleSelect = (rawId: string) => {
    const id = rawId.startsWith("mru:") ? rawId.slice(4) : rawId;
    commandPaletteOpen.set(false);

    if (id.startsWith("hit:")) {
      const hitId = id.slice(4);
      const hit = remoteHits().find((h) => h.id === hitId);
      if (hit) navigate(hit.route, hit.params ?? {});
      return;
    }

    recordCommandMru(id);

    if (id.startsWith("space:")) {
      selectSpace(id.slice("space:".length));
      return;
    }
    if (id.startsWith("server:")) {
      void switchServer(id.slice("server:".length));
      return;
    }

    switch (id) {
      case "nav:home":
        navigate("home");
        break;
      case "nav:workspace":
        navigate("workspace");
        break;
      case "nav:pages":
        navigate("pages");
        break;
      case "nav:tables":
        navigate("tables");
        break;
      case "nav:files":
        navigate("files");
        break;
      case "nav:memory":
        navigate("memory");
        break;
      case "nav:agent":
        navigate("agent");
        break;
      case "nav:bots":
        navigate("bots");
        break;
      case "nav:calendar":
        navigate("calendar");
        break;
      case "nav:meetings":
        navigate("meetings");
        break;
      case "nav:workflows":
        navigate("workflows");
        break;
      case "nav:approvals":
        navigate("settings", { settingsSection: "approvals" });
        break;
      case "nav:plugins":
        navigate("plugins");
        break;
      case "nav:settings":
        navigate("settings");
        break;
      case "act:new-item":
        requestNewItem();
        break;
      case "act:new-bot":
        navigate("bots", { openCreateBot: true });
        break;
      case "act:quick-capture":
        quickCaptureOpen.set(true);
        break;
      case "act:sidebar":
        toggleSidebarCollapsed();
        break;
      case "act:inspector":
        toggleInspector();
        break;
      case "act:inspector-full":
        toggleInspectorFullView();
        break;
      case "act:zen":
        zenMode.update((v) => !v);
        break;
      case "act:theme-light":
        setAppearanceMode("light");
        break;
      case "act:theme-dark":
        setAppearanceMode("dark");
        break;
      case "act:theme-system":
        setAppearanceMode("system");
        break;
    }
  };

  const renderCommandRow = (entry: CommandEntry): JSX.Element => (
    <View class="flex-1 flex-row items-center justify-between gap-3 min-w-0">
      <View class="flex-row items-center gap-2 min-w-0 flex-1">
        <If when={entry.checked}>
          <ToneIcon name="check" size={13} class="tint-foreground shrink-0" />
        </If>
        <Text class="text-sm text-foreground truncate">{entry.label}</Text>
      </View>
      <If when={Boolean(entry.shortcutLabel)}>
        <Text class="text-xs font-mono text-ink-tertiary tabular-nums shrink-0">
          {entry.shortcutLabel}
        </Text>
      </If>
    </View>
  );

  return (
    <Dialog
      open={true}
      animation="fade"
      accessibilityLabel={t("cmd.a11y")}
      testID="command-palette-dialog"
      backdropClass="bg-scrim"
      class="items-center justify-start pt-[14%] px-6"
      onOpenChange={({ open }) => {
        if (!open) commandPaletteOpen.set(false);
      }}
      onCancel={() => commandPaletteOpen.set(false)}
    >
      <View
        style={{ ...G2, ...panelMotion.style }}
        class="w-[560px] max-w-full rounded-[16px] bg-panel border border-outline shadow-tone-l overflow-hidden"
      >
        <Command
          items={allItems()}
          query={query()}
          searchable={true}
          filterable={false}
          autoFocus={true}
          loading={loading()}
          placeholder={t("cmd.placeholder")}
          searchBarClass="px-4 py-3 border-b border-border"
          searchClass="text-base text-foreground placeholder:text-ink-tertiary"
          listClass="max-h-[380px] p-2"
          groupClass="px-2.5 py-1 text-xs font-medium text-ink-tertiary"
          itemClass="rounded-[8px] px-3 py-2 text-sm text-foreground transition-colors duration-100 focus:bg-tint-field hover:bg-tint-field"
          renderItem={renderCommandRow}
          empty={
            <View class="py-8 items-center">
              <Text class="text-sm text-ink-secondary">{t("cmd.noResults")}</Text>
            </View>
          }
          footer={
            <View class="px-4 py-2 border-t border-border flex-row items-center justify-between gap-2">
              <Text class="text-xs text-ink-tertiary">
                {shellText("> 命令  ·  # 空间  ·  @ 实例", "> Commands  ·  # Spaces  ·  @ Servers")}
              </Text>
              <Text class="text-xs font-mono text-ink-tertiary tabular-nums">Esc</Text>
            </View>
          }
          onQueryChange={({ query: next }) => handleQueryChange(next)}
          onSelect={({ id }) => handleSelect(id)}
          onCancel={() => commandPaletteOpen.set(false)}
        />
        <ExtensionSlotHost
          slot="command_palette"
          contributions={extensionSlotContributions()}
          onAction={(ev) => {
            commandPaletteOpen.set(false);
            handleExtensionSlotAction(ev);
          }}
          class="px-3 pb-3 pt-2.5 border-t border-border"
        />
      </View>
    </Dialog>
  );
}

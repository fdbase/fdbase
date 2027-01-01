/**
 * CommandPalette — Native `⌘K` palette built on `nsh/base` Dialog + Command (ZC-08).
 * - Uses `filterable={false}` with explicit local filtering so async `/api/v1/search` hits are never killed.
 * - Supports `>` (commands), `#` (spaces & navigation), `@` (servers & AI colleagues) prefix scoping.
 * - Displays MRU recent items, `shortcut` hints from `WORKBENCH_COMMANDS`, and `checked` active states.
 * - Conditionally mounted via `<If when={commandPaletteOpen()}>` so closed state holds zero focus.
 */
import { cleanup, computed, createMotion, type JSX, signal, Text, View } from "nsh";
import { Command, type CommandItem, Dialog } from "nsh/base";
import { apiClient } from "../lib/api";
import { t } from "../lib/i18n";
import { WORKBENCH_COMMANDS } from "../lib/shortcuts";
import {
  activeRoute,
  activeServer,
  activeSpaceId,
  appearanceMode,
  commandPaletteOpen,
  extensionSlotContributions,
  handleExtensionSlotAction,
  inspectorOpen,
  navigate,
  quickCaptureOpen,
  requestNewItem,
  selectSpace,
  servers,
  setAppearanceMode,
  sidebarCollapsed,
  spaces,
  switchServer,
  toggleInspector,
  toggleSidebarCollapsed,
  zenMode,
} from "../lib/store";
import type { SearchHit } from "../lib/types";
import { ExtensionSlotHost, G2 } from "../ui";

const MAX_RECENT_IDS = 5;
const recentCommandIds = signal<string[]>([]);

export function recordCommandPaletteMru(id: string): void {
  if (!id || id.startsWith("hit:")) return;
  recentCommandIds.update((prev) => [id, ...prev.filter((item) => item !== id)].slice(0, MAX_RECENT_IDS));
}

export function resetCommandPaletteMruForTest(): void {
  recentCommandIds.set([]);
}

type PaletteScope = "all" | "commands" | "spaces" | "servers";

function parseScopedQuery(raw: string): { scope: PaletteScope; term: string } {
  const trimmed = raw.trim();
  if (trimmed.startsWith(">")) {
    return { scope: "commands", term: trimmed.slice(1).trim().toLowerCase() };
  }
  if (trimmed.startsWith("#")) {
    return { scope: "spaces", term: trimmed.slice(1).trim().toLowerCase() };
  }
  if (trimmed.startsWith("@")) {
    return { scope: "servers", term: trimmed.slice(1).trim().toLowerCase() };
  }
  return { scope: "all", term: trimmed.toLowerCase() };
}

function matchesItem(item: CommandItem, term: string): boolean {
  if (!term) return true;
  const tokens = term.split(/\s+/).filter(Boolean);
  const haystack = [item.label, item.group ?? "", ...(item.keywords ?? [])]
    .join(" ")
    .toLowerCase();
  return tokens.every((tok) => haystack.includes(tok));
}

function buildStaticActions(): {
  navItems: CommandItem[];
  actionItems: CommandItem[];
  appearanceItems: CommandItem[];
  spaceItems: CommandItem[];
  serverItems: CommandItem[];
} {
  const curRoute = activeRoute();
  const curAppearance = appearanceMode();
  const curSpaceId = activeSpaceId();
  const curServerId = activeServer()?.id ?? "";

  const navItems: CommandItem[] = [
    {
      id: "nav:agent",
      label: t("cmd.nav.agent"),
      group: t("cmd.group.nav"),
      shortcut: WORKBENCH_COMMANDS.navAgent.combo,
      checked: curRoute === "agent",
      keywords: ["agent", "chat", "terminal", "diff", "对话"],
    },
    {
      id: "nav:home",
      label: t("cmd.nav.home"),
      group: t("cmd.group.nav"),
      shortcut: WORKBENCH_COMMANDS.navHomeSlot.combo,
      checked: curRoute === "home",
      keywords: ["home", "workspace", "主页"],
    },
    {
      id: "nav:workspace",
      label: t("cmd.nav.workspace"),
      group: t("cmd.group.nav"),
      shortcut: WORKBENCH_COMMANDS.navWorkspace.combo,
      checked: curRoute === "workspace",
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
      shortcut: WORKBENCH_COMMANDS.navMemory.combo,
      checked: curRoute === "memory",
      keywords: ["memory", "recall", "记忆"],
    },
    {
      id: "nav:bots",
      label: t("cmd.nav.bots"),
      group: t("cmd.group.nav"),
      shortcut: WORKBENCH_COMMANDS.navBots.combo,
      checked: curRoute === "bots",
      keywords: ["bots", "colleagues", "team", "rooms", "AI 同事", "协作群"],
    },
    {
      id: "nav:meetings",
      label: t("cmd.nav.meetings"),
      group: t("cmd.group.nav"),
      shortcut: WORKBENCH_COMMANDS.navMeetings.combo,
      checked: curRoute === "meetings",
      keywords: ["meetings", "audio", "record", "minutes", "会议", "录音", "纪要"],
    },
    {
      id: "nav:approvals",
      label: t("cmd.nav.approvals"),
      group: t("cmd.group.nav"),
      shortcut: WORKBENCH_COMMANDS.navApprovals.combo,
      checked: curRoute === "approvals",
      keywords: ["approvals", "hitl", "review", "审批", "审批中心"],
    },
    {
      id: "nav:plugins",
      label: t("cmd.nav.plugins"),
      group: t("cmd.group.nav"),
      shortcut: WORKBENCH_COMMANDS.navPlugins.combo,
      checked: curRoute === "plugins",
      keywords: ["plugins", "marketplace", "store", "插件市场", "商店"],
    },
    {
      id: "nav:settings",
      label: t("cmd.nav.settings"),
      group: t("cmd.group.nav"),
      shortcut: WORKBENCH_COMMANDS.openSettings.combo,
      checked: curRoute === "settings",
      keywords: ["settings", "servers", "audio", "设置"],
    },
  ];

  const actionItems: CommandItem[] = [
    {
      id: "act:new-item",
      label: t("cmd.act.newItem"),
      group: t("cmd.group.actions"),
      shortcut: WORKBENCH_COMMANDS.newItem.combo,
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
      label: t("cmd.act.quickCapture"),
      group: t("cmd.group.actions"),
      shortcut: WORKBENCH_COMMANDS.quickCapture.combo,
      keywords: ["capture", "note", "捕获"],
    },
    {
      id: "act:sidebar",
      label: t("cmd.act.sidebar"),
      group: t("cmd.group.actions"),
      shortcut: WORKBENCH_COMMANDS.toggleSidebar.combo,
      checked: !sidebarCollapsed(),
      keywords: ["sidebar", "rail", "侧边栏"],
    },
    {
      id: "act:inspector",
      label: t("cmd.act.inspector"),
      group: t("cmd.group.actions"),
      shortcut: WORKBENCH_COMMANDS.toggleInspector.combo,
      checked: inspectorOpen(),
      keywords: ["inspector", "diff", "terminal", "检查器"],
    },
    {
      id: "act:zen",
      label: t("cmd.act.zen"),
      group: t("cmd.group.actions"),
      shortcut: WORKBENCH_COMMANDS.toggleZen.combo,
      checked: zenMode(),
      keywords: ["zen", "focus", "专注"],
    },
  ];

  const appearanceItems: CommandItem[] = [
    {
      id: "act:theme-light",
      label: t("cmd.act.themeLight"),
      group: t("cmd.group.appearance"),
      checked: curAppearance === "light",
      keywords: ["light", "theme", "浅色"],
    },
    {
      id: "act:theme-dark",
      label: t("cmd.act.themeDark"),
      group: t("cmd.group.appearance"),
      checked: curAppearance === "dark",
      keywords: ["dark", "theme", "深色"],
    },
    {
      id: "act:theme-system",
      label: t("cmd.act.themeSystem"),
      group: t("cmd.group.appearance"),
      checked: curAppearance === "system",
      keywords: ["system", "theme", "系统"],
    },
  ];

  const spaceItems: CommandItem[] = spaces().map((sp) => ({
    id: `space:${sp.id}`,
    label: sp.name,
    group: t("cmd.group.spaces"),
    checked: sp.id === curSpaceId,
    keywords: ["space", "空间", sp.slug ?? "", sp.name],
  }));

  const serverItems: CommandItem[] = servers().map((srv) => ({
    id: `server:${srv.id}`,
    label: srv.name,
    group: t("cmd.group.servers"),
    checked: srv.id === curServerId,
    keywords: ["server", "instance", "实例", srv.origin, srv.name],
  }));

  return { navItems, actionItems, appearanceItems, spaceItems, serverItems };
}

export function CommandPalette(): JSX.Element {
  return (
    <If when={commandPaletteOpen()}>
      <CommandPaletteInner />
    </If>
  );
}

function CommandPaletteInner(): JSX.Element {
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
    const { scope, term } = parseScopedQuery(next);
    // Scoped prefixes (`>` / `#` / `@`) filter local entities/commands without hitting remote search.
    if (scope !== "all" || term.length < 2) {
      remoteHits.set([]);
      loading.set(false);
      return;
    }
    loading.set(true);
    const controller = new AbortController();
    activeController = controller;
    debounceTimer = setTimeout(() => {
      void apiClient
        .search(term, activeSpaceId(), controller.signal)
        .then((res) => {
          remoteHits.set(res.items ?? []);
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
    const { scope, term } = parseScopedQuery(query());
    const { navItems, actionItems, appearanceItems, spaceItems, serverItems } =
      buildStaticActions();

    if (scope === "commands") {
      return [...actionItems, ...appearanceItems].filter((item) => matchesItem(item, term));
    }
    if (scope === "spaces") {
      return [...spaceItems, ...navItems].filter((item) => matchesItem(item, term));
    }
    if (scope === "servers") {
      const botNav = navItems.filter((item) => item.id === "nav:bots");
      return [...serverItems, ...botNav].filter((item) => matchesItem(item, term));
    }

    const hits: CommandItem[] = remoteHits().map((hit) => ({
      id: `hit:${hit.id}`,
      label: hit.title,
      group: t("cmd.group.search"),
      keywords: [hit.kind, hit.subtitle ?? ""],
    }));

    const localPool = [...navItems, ...actionItems, ...spaceItems, ...serverItems, ...appearanceItems];

    if (!term) {
      const byId = new Map<string, CommandItem>(localPool.map((item) => [item.id, item]));
      const mruItems: CommandItem[] = [];
      for (const id of recentCommandIds()) {
        const found = byId.get(id);
        if (found) {
          mruItems.push({ ...found, id: `mru:${found.id}`, group: t("cmd.group.recent") });
        }
      }
      return [...mruItems, ...localPool];
    }

    const filteredLocal = localPool.filter((item) => matchesItem(item, term));
    return [...hits, ...filteredLocal];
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

    recordCommandPaletteMru(id);

    if (id.startsWith("space:")) {
      selectSpace(id.slice(6));
      return;
    }
    if (id.startsWith("server:")) {
      void switchServer(id.slice(7));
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
      case "nav:meetings":
        navigate("meetings");
        break;
      case "nav:approvals":
        navigate("approvals");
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
          empty={
            <View class="py-8 items-center">
              <Text class="text-sm text-ink-secondary">{t("cmd.noResults")}</Text>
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

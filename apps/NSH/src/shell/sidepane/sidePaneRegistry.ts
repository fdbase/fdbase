/**
 * Plugin-driven Tab Renderer, Launcher, and Contextual Recommendation Registry
 * for the Global Companion Side Pane.
 *
 * Strictly enforces ADR-0008 two-layer parent-child `effective_enabled` cascade:
 * - `core.workspace` -> `core.tables`, `core.meetings`, `core.calendar`
 * - `core.agent` (`core.chat`) -> `core.agent.bots`, `core.agent.workflows`, `core.agent.harness`
 * - `core.agent.harness` additionally requires local desktop capability.
 * - ZERO un-installed plugin ads or marketplace promotions.
 */
import { type Signal, signal } from "nsh";
import { t } from "../../lib/i18n";
import { isSamePluginId, resolvePluginParentId } from "../../lib/pluginHierarchy";
import {
  activeServer,
  activeSpace,
  extensionSlotContributions,
  isSpacePluginEnabled,
} from "../../lib/store";
import { normalizeExtensionSlotId } from "../../ui/extensionSlotSchema";
import {
  SIDE_PANE_KIND_META,
  type SidePaneLauncherItem,
  type SidePaneRecommendationItem,
  type SidePaneRecommendationProvider,
  type SidePaneTabKind,
  type SidePaneTabRenderer,
} from "./sidePaneTypes";

/** Pre-bootstrap 7-plugin fallback from `authServer.ts` before backend bootstrap completes. */
const LEGACY_SEVEN_PLUGINS = new Set([
  "core.workspace",
  "core.chat",
  "core.tables",
  "core.bots",
  "core.meetings",
  "core.workflows",
  "core.calendar",
]);

const rendererSignals = new Map<SidePaneTabKind, Signal<SidePaneTabRenderer | null>>();
const launcherMap = new Map<string, SidePaneLauncherItem>();
const recommendationProviders = new Map<string, SidePaneRecommendationProvider>();

/** Reactive revision signal bumped on launcher/recommendation mutations (never remounts keep-alive panes). */
export const sidePaneRegistryVersion = signal<number>(0);

function getKindRendererSignal(kind: SidePaneTabKind): Signal<SidePaneTabRenderer | null> {
  let sig = rendererSignals.get(kind);
  if (!sig) {
    sig = signal<SidePaneTabRenderer | null>(null);
    rendererSignals.set(kind, sig);
  }
  return sig;
}

function bumpRegistryVersion(): void {
  sidePaneRegistryVersion.update((v) => v + 1);
}

/** Returns true when the active server connection supports local desktop harness execution. */
export function isLocalHarnessAvailable(): boolean {
  const srv = activeServer();
  if (!srv) return true;
  return srv.isLocal !== false || Boolean(srv.allowLocalCli);
}

function isUntouchedLegacySevenPluginList(enabled: readonly string[]): boolean {
  if (enabled.length !== LEGACY_SEVEN_PLUGINS.size) return false;
  for (const id of enabled) {
    if (!LEGACY_SEVEN_PLUGINS.has(id)) return false;
  }
  return true;
}

/**
 * Evaluates whether a plugin (and its ADR-0008 parent container, plus local harness
 * capability when required) is effectively enabled in the active Space.
 */
export function isSidePanePluginEffectiveEnabled(
  pluginId?: string | null,
  requiresLocalHarness = false,
): boolean {
  if (requiresLocalHarness && !isLocalHarnessAvailable()) {
    return false;
  }
  if (!pluginId) return true;

  // Enforce strict parent -> child cascade (`effective_enabled = parent && child`)
  const parentId = resolvePluginParentId(pluginId);
  if (parentId && !isSpacePluginEnabled(parentId)) {
    return false;
  }

  if (isSpacePluginEnabled(pluginId)) {
    return true;
  }

  // Compatibility bridge: pre-bootstrap default space in `authServer.ts` lists the 7 legacy
  // core plugins while `core.agent.harness` defaults to enabled on local desktop servers.
  if (isSamePluginId(pluginId, "core.agent.harness")) {
    const enabled = activeSpace()?.enabled_plugins;
    if (Array.isArray(enabled) && isUntouchedLegacySevenPluginList(enabled)) {
      return isSpacePluginEnabled("core.chat") && isLocalHarnessAvailable();
    }
  }

  return false;
}

/** Returns whether a Tab Kind is effectively enabled in the active Space. */
export function isSidePaneTabKindEnabled(kind: SidePaneTabKind): boolean {
  const meta = SIDE_PANE_KIND_META[kind];
  return isSidePanePluginEffectiveEnabled(meta.pluginId, meta.requiresLocalHarness);
}

/* ── Renderer Registry ──────────────────────────────────────────────────── */

export function registerSidePaneRenderer(kind: SidePaneTabKind, renderer: SidePaneTabRenderer): () => void {
  const sig = getKindRendererSignal(kind);
  sig.set(renderer);
  return () => {
    if (sig() === renderer) sig.set(null);
  };
}

export function getSidePaneRenderer(kind: SidePaneTabKind): SidePaneTabRenderer | null {
  return getKindRendererSignal(kind)();
}

/* ── Launcher Registry ──────────────────────────────────────────────────── */

function isLauncherItemEnabled(item: SidePaneLauncherItem): boolean {
  if (!isSidePanePluginEffectiveEnabled(item.pluginId, Boolean(item.requiresLocalHarness))) {
    return false;
  }
  return item.isEnabled ? item.isEnabled() : true;
}

export function registerSidePaneLauncherItem(item: SidePaneLauncherItem): () => void {
  launcherMap.set(item.id, item);
  bumpRegistryVersion();
  return () => {
    if (launcherMap.get(item.id) === item) {
      launcherMap.delete(item.id);
      bumpRegistryVersion();
    }
  };
}

/** Single-row `打开` cards (strictly capped at 4 items, all effectively enabled). */
export function getPrimaryLauncherItems(): SidePaneLauncherItem[] {
  void sidePaneRegistryVersion();
  ensureDefaultLauncherItems();
  return Array.from(launcherMap.values())
    .filter((item) => item.placement === "primary" && isLauncherItemEnabled(item))
    .sort((a, b) => a.order - b.order)
    .slice(0, 4);
}

/** `...` overflow menu items: remaining enabled core tools + installed `detail_inspector` extensions. */
export function getOverflowLauncherItems(): SidePaneLauncherItem[] {
  void sidePaneRegistryVersion();
  ensureDefaultLauncherItems();
  const coreOverflow = Array.from(launcherMap.values())
    .filter((item) => item.placement === "overflow" && isLauncherItemEnabled(item))
    .sort((a, b) => a.order - b.order);

  // Absorb installed & enabled `inspector` (incl. legacy `detail_inspector`) extensions as `plugin_view` tabs
  const seenPlugins = new Set<string>();
  const extensionItems: SidePaneLauncherItem[] = [];
  for (const contrib of extensionSlotContributions()) {
    if (normalizeExtensionSlotId(contrib.slot) !== "inspector") continue;
    if (seenPlugins.has(contrib.pluginId)) continue;
    seenPlugins.add(contrib.pluginId);
    const pluginId = contrib.pluginId;
    const pluginName = contrib.pluginName || pluginId;
    extensionItems.push({
      id: `ext-plugin:${pluginId}`,
      kind: "plugin_view",
      label: () => pluginName,
      icon: "blocks",
      placement: "overflow",
      order: 200 + extensionItems.length,
      createDescriptor: () => ({
        key: `plugin:${pluginId}`,
        kind: "plugin_view",
        title: pluginName,
        icon: "blocks",
        scope: "workspace",
        meta: { pluginId },
      }),
    });
  }

  return [...coreOverflow, ...extensionItems];
}

/* ── Live Contextual Recommendation Providers ───────────────────────────── */

export function registerSidePaneRecommendationProvider(
  id: string,
  provider: SidePaneRecommendationProvider,
): () => void {
  recommendationProviders.set(id, provider);
  bumpRegistryVersion();
  return () => {
    if (recommendationProviders.get(id) === provider) {
      recommendationProviders.delete(id);
      bumpRegistryVersion();
    }
  };
}

export function collectSidePaneRecommendations(limit = 4): SidePaneRecommendationItem[] {
  void sidePaneRegistryVersion();
  const collected: SidePaneRecommendationItem[] = [];
  const seenKeys = new Set<string>();

  for (const provider of recommendationProviders.values()) {
    let items: readonly SidePaneRecommendationItem[] = [];
    try {
      items = provider();
    } catch {
      items = [];
    }
    for (const item of items) {
      if (!isSidePaneTabKindEnabled(item.kind)) continue;
      if (seenKeys.has(item.descriptor.key)) continue;
      seenKeys.add(item.descriptor.key);
      collected.push(item);
    }
  }

  return collected.sort((a, b) => a.priority - b.priority).slice(0, limit);
}

/* ── Built-in ADR-0008 Default Launcher Entries ─────────────────────────── */

let defaultsSeeded = false;

export function ensureDefaultLauncherItems(): void {
  if (defaultsSeeded) return;
  defaultsSeeded = true;

  const defaults: SidePaneLauncherItem[] = [
    {
      id: "primary:chat",
      kind: "agent_chat",
      label: () => t("sidepane.launcher.chat"),
      icon: "message-square",
      placement: "primary",
      order: 10,
      pluginId: "core.agent",
      createDescriptor: () => ({
        key: "agent_chat:companion",
        kind: "agent_chat",
        title: t("sidepane.launcher.chat"),
        icon: "message-square",
        scope: "workspace",
      }),
    },
    {
      id: "primary:files",
      kind: "local_file",
      label: () => t("sidepane.launcher.files"),
      icon: "file-text",
      placement: "primary",
      order: 20,
      pluginId: null,
      isEnabled: () =>
        isSidePanePluginEffectiveEnabled("core.workspace") ||
        isSidePanePluginEffectiveEnabled("core.agent.harness", true),
      createDescriptor: () => {
        const useLocal = isSidePanePluginEffectiveEnabled("core.agent.harness", true);
        return {
          key: useLocal ? "local_file:browser" : "workspace_doc:browser",
          kind: useLocal ? "local_file" : "workspace_doc",
          title: t("sidepane.launcher.files"),
          icon: "file-text",
          scope: "workspace",
        };
      },
    },
    {
      id: "primary:changes",
      kind: "git_diff",
      label: () => t("sidepane.launcher.changes"),
      icon: "git-branch",
      placement: "primary",
      order: 30,
      pluginId: "core.agent.harness",
      requiresLocalHarness: true,
      createDescriptor: () => ({
        key: "git_diff:session",
        kind: "git_diff",
        title: t("sidepane.launcher.changes"),
        icon: "git-branch",
        scope: "session",
      }),
    },
    {
      id: "primary:terminal",
      kind: "terminal",
      label: () => t("sidepane.launcher.terminal"),
      icon: "terminal",
      placement: "primary",
      order: 40,
      pluginId: "core.agent.harness",
      requiresLocalHarness: true,
      createDescriptor: () => ({
        key: "terminal:default",
        kind: "terminal",
        title: t("sidepane.launcher.terminal"),
        icon: "terminal",
        scope: "workspace",
      }),
    },
    {
      id: "overflow:tables",
      kind: "workspace_table",
      label: () => t("sidepane.launcher.tables"),
      icon: "table-2",
      placement: "overflow",
      order: 100,
      pluginId: "core.tables",
      createDescriptor: () => ({
        key: "workspace_table:list",
        kind: "workspace_table",
        title: t("sidepane.launcher.tables"),
        icon: "table-2",
        scope: "workspace",
      }),
    },
    {
      id: "overflow:worktrees",
      kind: "worktrees",
      label: () => t("sidepane.launcher.worktrees"),
      icon: "layers",
      placement: "overflow",
      order: 110,
      pluginId: "core.agent.harness",
      requiresLocalHarness: true,
      createDescriptor: () => ({
        key: "worktrees:default",
        kind: "worktrees",
        title: t("sidepane.launcher.worktrees"),
        icon: "layers",
        scope: "workspace",
      }),
    },
    {
      id: "overflow:runtime",
      kind: "agent_inspect",
      label: () => t("sidepane.launcher.runtime"),
      icon: "cpu",
      placement: "overflow",
      order: 120,
      pluginId: "core.agent",
      createDescriptor: () => ({
        key: "inspect:runtime",
        kind: "agent_inspect",
        title: t("sidepane.launcher.runtime"),
        icon: "cpu",
        scope: "session",
        meta: { mode: "runtime" },
      }),
    },
    {
      id: "overflow:diagnostics",
      kind: "agent_inspect",
      label: () => t("sidepane.launcher.diagnostics"),
      icon: "sliders-horizontal",
      placement: "overflow",
      order: 130,
      pluginId: "core.agent",
      createDescriptor: () => ({
        key: "inspect:diagnostics",
        kind: "agent_inspect",
        title: t("sidepane.launcher.diagnostics"),
        icon: "sliders-horizontal",
        scope: "session",
        meta: { mode: "diagnostics" },
      }),
    },
  ];

  for (const item of defaults) {
    launcherMap.set(item.id, item);
  }
}

export function resetSidePaneRegistryForTest(): void {
  for (const sig of rendererSignals.values()) sig.set(null);
  launcherMap.clear();
  recommendationProviders.clear();
  defaultsSeeded = false;
  ensureDefaultLauncherItems();
  bumpRegistryVersion();
}

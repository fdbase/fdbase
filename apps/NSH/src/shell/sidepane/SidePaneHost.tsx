/**
 * SidePaneHost — App Shell Global Companion Side Pane (`docs/design/side-pane.md` §§1, 2, 5).
 *
 * - Independent G² rounded card (`rounded-[16px] border border-border bg-background`).
 * - Delegates single-row 48px tab strip to `SidePaneTabBar`.
 * - True keep-alive mounting for PTY/chat tabs across tab switches, collapse, and system-page
 *   auto-suspend (zero `display:none` — uses stable `<Each>` mount positions with zero-height hiding).
 * - Absorbs `ExtensionSlotHost(slot="detail_inspector")` cleanly into `plugin_view` tabs.
 */
import { effect, type JSX, Text, View } from "nsh";
import type { ResizeHandleContext } from "nsh/base";
import { t } from "../../lib/i18n";
import {
  activeSpaceId,
  extensionSlotContributions,
  handleExtensionSlotAction,
  inspectorOpen,
  navigate,
} from "../../lib/store";
import { ExtensionSlotHost, G2, normalizeExtensionSlotId, ToneButton, ToneIcon } from "../../ui";
import { renderDefaultCrossModuleTab } from "./sidePaneDefaultRenderers";
import { SidePaneNewTabLauncher } from "./SidePaneNewTabLauncher";
import { SidePaneQuickChatPane } from "./SidePaneQuickChatPane";
import { getSidePaneRenderer } from "./sidePaneRegistry";
import {
  activeSidePaneTab,
  activeSidePaneTabId,
  closeSidePaneTab,
  effectiveSidePaneVisible,
  ensureSidePaneHasTabWhenOpened,
  hydrateSidePaneForSpace,
  isSidePaneSuspended,
  keepAliveSidePaneTabs,
  openSidePaneTab,
} from "./sidePaneStore";
import { SidePaneTabBar } from "./SidePaneTabBar";
import {
  defaultIconForTabKind,
  SIDE_PANE_KIND_META,
  type SidePaneRendererContext,
  type SidePaneTab,
} from "./sidePaneTypes";

/**
 * 4px transparent resize gap (`bg-chrome`) between center main stage and right Side Pane,
 * surfacing a centered 2px indicator line only on hover or drag (`docs/design/side-pane.md` §1).
 */
export function renderSidePaneResizeHandle(ctx: ResizeHandleContext): JSX.Element {
  const active = ctx.state === "dragging" || ctx.state === "pressed";
  const hovered = ctx.state === "hovered";
  return (
    <View
      testID="sidepane-resize-handle"
      class="w-[4px] h-full bg-chrome items-center justify-center"
    >
      <View
        class={`h-full ${
          active
            ? "w-[2px] bg-ring"
            : hovered
              ? "w-[2px] bg-outline"
              : "w-[2px] bg-transparent"
        }`}
      />
    </View>
  );
}

export interface SidePaneHostProps {
  class?: string;
}

export function SidePaneHost(props: SidePaneHostProps): JSX.Element {
  effect(() => {
    void hydrateSidePaneForSpace(activeSpaceId());
  });

  effect(() => {
    if (inspectorOpen() && !isSidePaneSuspended()) {
      queueMicrotask(() => ensureSidePaneHasTabWhenOpened());
    }
  });

  const renderTabBody = (tab: SidePaneTab, isActive: boolean): JSX.Element => {
    const ctx: SidePaneRendererContext = {
      tab,
      isActive,
      closeSelf: () => closeSidePaneTab(tab.id),
      replaceSelf: (next) => {
        openSidePaneTab(next, { replaceTabId: tab.id, activate: true, openPane: true });
      },
      openTab: (desc) => openSidePaneTab(desc),
    };

    if (tab.kind === "new_tab") {
      return <SidePaneNewTabLauncher onLaunchTab={(desc) => ctx.replaceSelf(desc)} />;
    }

    const customRenderer = getSidePaneRenderer(tab.kind);
    if (customRenderer) return customRenderer(ctx);

    const defaultCrossModule = renderDefaultCrossModuleTab(ctx);
    if (defaultCrossModule) return defaultCrossModule;

    if (tab.kind === "agent_chat") {
      return (
        <SidePaneQuickChatPane
          tab={tab}
          onOpenFile={(relPath, line) =>
            openSidePaneTab({
              key: `file:${relPath}`,
              kind: "local_file",
              title: relPath.split("/").pop() || relPath,
              subtitle: relPath,
              scope: "workspace",
              meta: { relPath, line: line ?? null },
            })
          }
        />
      );
    }

    if (tab.kind === "plugin_view") {
      const targetPluginId =
        typeof tab.meta?.pluginId === "string" ? tab.meta.pluginId : null;
      const contribs = extensionSlotContributions().filter(
        (c) =>
          normalizeExtensionSlotId(c.slot) === "inspector" &&
          (!targetPluginId || c.pluginId === targetPluginId),
      );
      return (
        <View testID="sidepane-plugin-view" class="flex-1 bg-background p-3 overflow-hidden">
          <If
            when={contribs.length > 0}
            else={
              <View class="flex-1 items-center justify-center px-6 gap-2">
                <ToneIcon name="blocks" size={20} class="tint-ink-tertiary" />
                <Text class="text-base font-medium text-foreground">{tab.title}</Text>
                <If when={Boolean(tab.uri)}>
                  <Text class="text-sm font-mono text-ink-tertiary truncate max-w-full">
                    {tab.uri}
                  </Text>
                </If>
              </View>
            }
          >
            <ExtensionSlotHost
              slot="inspector"
              contributions={contribs}
              onAction={handleExtensionSlotAction}
              testID="sidepane-detail-inspector-slot"
              class="flex-1"
            />
          </If>
        </View>
      );
    }

    const isAgentKind =
      tab.kind === "git_diff" ||
      tab.kind === "terminal" ||
      tab.kind === "worktrees" ||
      tab.kind === "agent_inspect" ||
      tab.kind === "local_file";

    return (
      <View
        testID={`sidepane-fallback-${tab.kind}`}
        class="flex-1 bg-background items-center justify-center px-6 gap-3"
      >
        <ToneIcon name={defaultIconForTabKind(tab.kind)} size={20} class="tint-ink-tertiary" />
        <View class="items-center gap-1">
          <Text class="text-base font-medium text-foreground">{tab.title}</Text>
          <Text class="text-sm text-ink-tertiary text-center">
            {t("sidepane.fallback.unavailable")}
          </Text>
        </View>
        <ToneButton
          variant="secondary"
          size="sm"
          label={
            isAgentKind
              ? t("sidepane.fallback.openInAgent")
              : t("sidepane.fallback.openInWorkspace")
          }
          onPress={() => navigate(isAgentKind ? "agent" : "workspace")}
        />
      </View>
    );
  };

  const activeTab = () => activeSidePaneTab();
  const activeTabIsKeepAlive = () => {
    const cur = activeTab();
    return Boolean(cur && SIDE_PANE_KIND_META[cur.kind].keepAlive);
  };

  return (
    <View
      testID="sidepane-host"
      style={G2}
      class={`flex-1 bg-background rounded-[16px] border border-border overflow-hidden flex-col min-w-[280px] ${props.class ?? ""}`}
    >
      <If when={effectiveSidePaneVisible()}>
        <SidePaneTabBar />
      </If>

      {/* Active Non-Keep-Alive Tab Surface */}
      <If when={effectiveSidePaneVisible() && Boolean(activeTab()) && !activeTabIsKeepAlive()}>
        <View
          testID="sidepane-active-content"
          class="flex-1 min-h-0 flex-col bg-background overflow-hidden"
        >
          {activeTab() ? renderTabBody(activeTab()!, true) : null}
        </View>
      </If>

      {/* True Keep-Alive Mount Pool: stable mount position preserves PTY & chat drafts without `display:none` */}
      <If when={keepAliveSidePaneTabs().length > 0}>
        <Each of={keepAliveSidePaneTabs()} key={(tab) => tab.id}>
          {(tab) => {
            const isActiveVisible = () =>
              effectiveSidePaneVisible() && activeSidePaneTabId() === tab().id;
            const kind = tab().kind;
            // Mount the inner pane once per tab (re-creating only if the registered renderer itself changes)
            const renderer = () => getSidePaneRenderer(kind);
            const makeCtx = (): SidePaneRendererContext => ({
              get tab() {
                return tab();
              },
              get isActive() {
                return isActiveVisible();
              },
              closeSelf: () => closeSidePaneTab(tab().id),
              replaceSelf: (next) => {
                openSidePaneTab(next, { replaceTabId: tab().id, activate: true, openPane: true });
              },
              openTab: (desc) => openSidePaneTab(desc),
            });
            return (
              <View
                testID={
                  isActiveVisible()
                    ? "sidepane-active-content"
                    : `sidepane-keepalive-${tab().key}`
                }
                class={
                  isActiveVisible()
                    ? "flex-1 min-h-0 flex-col bg-background overflow-hidden"
                    : "h-0 w-0 overflow-hidden opacity-0"
                }
              >
                {(() => {
                  const fn = renderer();
                  if (fn) return fn(makeCtx());
                  return renderTabBody(tab(), true);
                })()}
              </View>
            );
          }}
        </Each>
      </If>
    </View>
  );
}

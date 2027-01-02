/**
 * SidePaneTabBar — Single-row 40px draggable `<TitleBar>` tab strip for `SidePaneHost` (`docs/design/side-pane.md` §2).
 * Left: `⌄` overview + horizontally scrollable adaptive tabs (156px -> 60px) with `+` placed directly after the last tab.
 * Right: `[⛶ Fullscreen]` neatly aligned beside the globally unique fixed-anchor `[◫右]` toggle (`paddingRight: 42`).
 */
import { cleanup, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, ContextMenu, MenuItem, MenuSeparator, TitleBar } from "nsh/base";
import { t } from "../../lib/i18n";
import {
  ESCAPE_PRIORITY,
  getWorkbenchShortcutLabel,
  registerEscapeLayer,
} from "../../lib/shortcuts";
import { MOTION, ToneIcon, ToneTooltip } from "../../ui";
import { mainHeaderLeftClearance } from "../chromeInsets";
import {
  activateSidePaneTab,
  activeSidePaneTabId,
  closeAllTabs,
  closeOtherTabs,
  closeSidePaneTab,
  openNewTab,
  sidePaneFullscreen,
  toggleFullscreen,
  togglePinTab,
  visibleSidePaneTabs,
} from "./sidePaneStore";
import { defaultIconForTabKind } from "./sidePaneTypes";
import { SidePaneTabOverview } from "./SidePaneTabOverview";

export function SidePaneTabBar(): JSX.Element {
  const openCtxTabId = signal<string | null>(null);

  const unregisterEsc = registerEscapeLayer(ESCAPE_PRIORITY.POPOVER, () => {
    if (!openCtxTabId()) return false;
    openCtxTabId.set(null);
    return true;
  });
  cleanup(unregisterEsc);

  return (
    <TitleBar
      testID="sidepane-tab-bar"
      style={{
        paddingLeft: sidePaneFullscreen() ? mainHeaderLeftClearance() : 8,
        paddingRight: 42,
      }}
      class="h-[40px] border-b border-border flex-row items-center justify-between gap-1 shrink-0 select-none"
    >
      {/* Left: Overview `⌄` + Horizontally Scrollable Adaptive Tabs (156px -> 60px) with `+` directly after last tab */}
      <View class="flex-1 min-w-0 flex-row items-center gap-1">
        <SidePaneTabOverview />

        <Scroll
          horizontal={true}
          testID="sidepane-tab-strip"
          class="flex-1 min-w-0"
          contentClass="flex-row items-center gap-0.5"
        >
          <Each of={visibleSidePaneTabs()} key={(tab) => tab.id}>
            {(tab) => {
              const isActive = () => activeSidePaneTabId() === tab().id;
              return (
                <ContextMenu
                  open={openCtxTabId() === tab().id}
                  onOpenChange={({ open }) => {
                    if (open) openCtxTabId.set(tab().id);
                    else if (openCtxTabId() === tab().id) openCtxTabId.set(null);
                  }}
                  onCancel={() => {
                    if (openCtxTabId() === tab().id) openCtxTabId.set(null);
                  }}
                  trigger={
                    <View
                      testID={`sidepane-tab-${tab().key}`}
                      class={`group w-[156px] max-w-[156px] min-w-[60px] shrink h-7 rounded-[8px] flex-row items-center gap-1 pl-2 pr-1 ${
                        isActive()
                          ? "bg-tint-field"
                          : "bg-transparent hover:bg-tint-group"
                      }`}
                    >
                      <Button
                        testID={`sidepane-tab-btn-${tab().key}`}
                        selected={isActive()}
                        onPress={() => activateSidePaneTab(tab().id)}
                        class="flex-1 min-w-0 h-full flex-row items-center gap-1.5"
                      >
                        <ToneIcon
                          name={tab().icon ?? defaultIconForTabKind(tab().kind)}
                          size={13}
                          class={
                            isActive()
                              ? "tint-foreground shrink-0"
                              : "tint-ink-secondary shrink-0"
                          }
                        />
                        <Text
                          class={`text-base truncate ${
                            isActive()
                              ? "font-medium text-foreground"
                              : "text-ink-secondary"
                          }`}
                        >
                          {tab().title}
                        </Text>
                        <If when={tab().pinned}>
                          <ToneIcon
                            name="bookmark"
                            size={10}
                            class="tint-ink-tertiary shrink-0"
                          />
                        </If>
                      </Button>
                      <Button
                        testID={`sidepane-tab-close-${tab().key}`}
                        accessibilityLabel={t("sidepane.closeTab")}
                        onPress={() => closeSidePaneTab(tab().id)}
                        class={`h-5 w-5 items-center justify-center rounded-[5px] hover:bg-tint-strong shrink-0 ${
                          isActive() ? "opacity-100" : "opacity-0 group-hover:opacity-100"
                        }`}
                      >
                        <ToneIcon name="x" size={11} class="tint-ink-tertiary" />
                      </Button>
                    </View>
                  }
                >
                  <MenuItem
                    testID={`sidepane-ctx-pin-${tab().key}`}
                    onSelect={() => {
                      openCtxTabId.set(null);
                      togglePinTab(tab().id);
                    }}
                  >
                    <Text class="text-base text-foreground">
                      {tab().pinned ? t("sidepane.unpin") : t("sidepane.pin")}
                    </Text>
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem
                    testID={`sidepane-ctx-close-${tab().key}`}
                    onSelect={() => {
                      openCtxTabId.set(null);
                      closeSidePaneTab(tab().id);
                    }}
                  >
                    <Text class="text-base text-foreground">{t("sidepane.closeTab")}</Text>
                  </MenuItem>
                  <MenuItem
                    testID={`sidepane-ctx-close-others-${tab().key}`}
                    onSelect={() => {
                      openCtxTabId.set(null);
                      closeOtherTabs(tab().id);
                    }}
                  >
                    <Text class="text-base text-foreground">{t("sidepane.closeOthers")}</Text>
                  </MenuItem>
                  <MenuItem
                    testID={`sidepane-ctx-close-all-${tab().key}`}
                    onSelect={() => {
                      openCtxTabId.set(null);
                      closeAllTabs();
                    }}
                  >
                    <Text class="text-base text-foreground">{t("sidepane.closeAll")}</Text>
                  </MenuItem>
                </ContextMenu>
              );
            }}
          </Each>

          <Button
            testID="sidepane-new-tab-btn"
            accessibilityLabel={t("sidepane.newTabA11y")}
            tooltip={<ToneTooltip label={t("sidepane.newTab")} placement="bottom" />}
            style={MOTION.press}
            onPress={() => openNewTab()}
            class="h-7 w-7 items-center justify-center rounded-[8px] hover:bg-tint-field active:scale-[0.96] shrink-0"
          >
            <ToneIcon name="plus" size={14} class="tint-ink-secondary" />
          </Button>
        </Scroll>
      </View>

      {/* Right Window Control: Fullscreen [⛶] (fixed-anchor [◫右] lives in WorkbenchShell) */}
      <View class="flex-row items-center gap-0.5 shrink-0">
        <Button
          testID="sidepane-fullscreen-btn"
          accessibilityLabel={
            sidePaneFullscreen() ? t("sidepane.fullscreenExit") : t("sidepane.fullscreenEnter")
          }
          tooltip={
            <ToneTooltip
              label={
                sidePaneFullscreen()
                  ? t("sidepane.fullscreenExit")
                  : t("sidepane.fullscreenEnter")
              }
              shortcut={getWorkbenchShortcutLabel("inspector.full_view")}
              placement="bottom"
            />
          }
          style={MOTION.press}
          onPress={toggleFullscreen}
          class={`h-7 w-7 items-center justify-center rounded-[8px] hover:bg-tint-field active:scale-[0.96] ${
            sidePaneFullscreen() ? "bg-tint-strong" : ""
          }`}
        >
          <ToneIcon
            name={sidePaneFullscreen() ? "minimize-2" : "maximize-2"}
            size={13}
            class={sidePaneFullscreen() ? "tint-foreground" : "tint-ink-secondary"}
          />
        </Button>
      </View>
    </TitleBar>
  );
}

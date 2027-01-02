/**
 * WorkspaceSwitcherSection — Compact inline server + space switcher embedded inside
 * bottom-left `UserAccountPopover` (eliminates floating top-bar workspace pill).
 *
 * Displays a single status trigger row by default; pressing it expands servers, spaces,
 * inline `+` space creation, and `Manage servers...` cleanly without nested popovers.
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../lib/i18n";
import {
  activeServer,
  activeSpace,
  activeSpaceId,
  createSpace,
  navigate,
  pushToast,
  selectSpace,
  servers,
  spaces,
  switchServer,
} from "../lib/store";
import { animateLayout, MOTION, ToneButton, ToneIcon, ToneInput } from "../ui";

export interface WorkspaceSwitcherSectionProps {
  /** Called after selecting a server/space or navigating to server settings. */
  onCloseMenu: () => void;
  /** Optional status label appended after instance name (e.g. `运行中` / `已连接`). */
  statusLabel?: string;
}

export function WorkspaceSwitcherSection(props: WorkspaceSwitcherSectionProps): JSX.Element {
  const expanded = signal(false);
  const creatingSpace = signal(false);
  const newSpaceName = signal("");
  const creatingBusy = signal(false);

  const serverLabel = () => activeServer()?.name ?? t("common.localMachine");
  const spaceLabel = () => activeSpace()?.name ?? t("common.personalSpace");
  const serverIcon = () => (activeServer()?.isLocal !== false ? "laptop" : "users");

  const toggleExpanded = () => {
    animateLayout(160);
    expanded.update((v) => {
      const next = !v;
      if (!next) {
        creatingSpace.set(false);
        newSpaceName.set("");
      }
      return next;
    });
  };

  const handleCreateSpace = async () => {
    const trimmed = newSpaceName().trim();
    if (!trimmed || creatingBusy()) return;
    creatingBusy.set(true);
    try {
      await createSpace(trimmed);
      newSpaceName.set("");
      creatingSpace.set(false);
      expanded.set(false);
      props.onCloseMenu();
    } catch (err) {
      pushToast({
        title: t("nav.createSpaceFailed"),
        description: err instanceof Error ? err.message : t("common.checkServerConnection"),
        severity: "danger",
      });
    } finally {
      creatingBusy.set(false);
    }
  };

  return (
    <View class="gap-1">
      <Button
        accessibilityLabel={t("nav.switchWorkspace")}
        testID="workspace-switcher"
        style={MOTION.hover}
        onPress={toggleExpanded}
        class={`w-full flex-row items-center justify-between gap-1.5 rounded-[8px] px-2 py-1.5 focus-visible:outline-2 focus-visible:outline-ring ${
          expanded() ? "bg-tint-group" : "bg-tint-field/70 hover:bg-tint-field"
        }`}
      >
        <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
          <ToneIcon name={serverIcon()} size={13} class="tint-ink-secondary shrink-0" />
          <Text class="text-sm text-foreground truncate">
            {props.statusLabel ? `${serverLabel()} · ${props.statusLabel}` : serverLabel()}
          </Text>
        </View>
        <View class="flex-row items-center gap-1 shrink-0">
          <Text class="text-xs text-ink-tertiary max-w-[84px] truncate">{spaceLabel()}</Text>
          <ToneIcon
            name={expanded() ? "chevron-up" : "chevron-down"}
            size={12}
            class="tint-ink-tertiary shrink-0"
          />
        </View>
      </Button>

      <If when={expanded()}>
        <View class="rounded-[10px] bg-surface/80 border border-border p-1 gap-0.5">
          <Text class="px-2 py-0.5 text-xs font-medium text-ink-tertiary">
            {t("nav.servers")}
          </Text>
          <Each of={servers()} key={(s) => s.id}>
            {(srv) => (
              <Button
                style={MOTION.hover}
                onPress={() => {
                  expanded.set(false);
                  props.onCloseMenu();
                  void switchServer(srv().id);
                }}
                class={`w-full flex-row items-center justify-between rounded-[7px] px-2 py-1 hover:bg-tint-field ${
                  srv().id === activeServer()?.id ? "bg-tint-group" : ""
                }`}
              >
                <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
                  <ToneIcon
                    name={srv().isLocal ? "laptop" : "users"}
                    size={13}
                    class="tint-ink-secondary shrink-0"
                  />
                  <Text
                    class={`text-sm text-foreground truncate ${
                      srv().id === activeServer()?.id ? "font-medium" : ""
                    }`}
                  >
                    {srv().name}
                  </Text>
                </View>
                <If when={srv().id === activeServer()?.id}>
                  <ToneIcon name="check" size={13} class="tint-foreground shrink-0" />
                </If>
              </Button>
            )}
          </Each>

          <View class="h-[1px] bg-border my-0.5" />

          <View class="flex-row items-center justify-between px-2 py-0.5">
            <Text class="text-xs font-medium text-ink-tertiary">{t("nav.spaces")}</Text>
            <Button
              accessibilityLabel={t("nav.newSpace")}
              testID="toggle-create-space"
              style={MOTION.press}
              onPress={() => creatingSpace.update((v) => !v)}
              class="h-5 w-5 items-center justify-center rounded-[5px] hover:bg-tint-field active:scale-[0.95]"
            >
              <ToneIcon name="plus" size={11} class="tint-ink-secondary" />
            </Button>
          </View>
          <Each of={spaces()} key={(sp) => sp.id}>
            {(sp) => (
              <Button
                style={MOTION.hover}
                onPress={() => {
                  selectSpace(sp().id);
                  expanded.set(false);
                  props.onCloseMenu();
                }}
                class={`w-full flex-row items-center justify-between rounded-[7px] px-2 py-1 hover:bg-tint-field ${
                  sp().id === activeSpaceId() ? "bg-tint-group" : ""
                }`}
              >
                <Text
                  class={`text-sm text-foreground truncate ${
                    sp().id === activeSpaceId() ? "font-medium" : ""
                  }`}
                >
                  {sp().name}
                </Text>
                <If when={sp().id === activeSpaceId()}>
                  <ToneIcon name="check" size={13} class="tint-foreground shrink-0" />
                </If>
              </Button>
            )}
          </Each>
          <If when={creatingSpace()}>
            <View class="px-1 pt-1 gap-1.5">
              <ToneInput
                value={newSpaceName()}
                autoFocus={true}
                placeholder={t("nav.newSpacePlaceholder")}
                testID="new-space-input"
                onChange={(v) => newSpaceName.set(v)}
                onSubmit={() => void handleCreateSpace()}
              />
              <View class="flex-row items-center justify-end gap-1.5">
                <ToneButton
                  variant="ghost"
                  size="sm"
                  label={t("common.cancel")}
                  onPress={() => {
                    creatingSpace.set(false);
                    newSpaceName.set("");
                  }}
                />
                <ToneButton
                  variant="primary"
                  size="sm"
                  label={t("common.create")}
                  busy={creatingBusy()}
                  disabled={newSpaceName().trim().length === 0}
                  testID="confirm-create-space"
                  onPress={() => void handleCreateSpace()}
                />
              </View>
            </View>
          </If>

          <View class="h-[1px] bg-border my-0.5" />

          <Button
            style={MOTION.hover}
            onPress={() => {
              expanded.set(false);
              props.onCloseMenu();
              navigate("settings", { settingsSection: "servers" });
            }}
            class="w-full flex-row items-center gap-1.5 rounded-[7px] px-2 py-1 hover:bg-tint-field"
          >
            <ToneIcon name="plus" size={12} class="tint-ink-secondary shrink-0" />
            <Text class="text-sm text-ink-secondary">{t("nav.manageServers")}</Text>
          </Button>
        </View>
      </If>
    </View>
  );
}

/**
 * GeneralSettingsPane — Default landing pane (`general`):
 * - Interface language single-row entry drilling into `LanguageGallerySubpane`
 * - macOS menu bar icon toggle (`showMenuBarIcon`)
 * - Trusted Network Proxy & Custom CA (`ZC-23`, moved out of ServersSettingsPane)
 * - In-app incremental UpdaterSection (`P2-2`, moved out of DiagnosticsSettingsPane)
 */
import { type JSX, platform, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import { localePreference, resolvedLocaleMeta, t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { pushToast } from "../../lib/store";
import { ToneBadge, ToneButton, ToneIcon, ToneInput, ToneSwitch } from "../../ui";
import { animateAgentLayout } from "../agent/motionPresets";
import { setShowMenuBarIcon, showMenuBarIcon } from "./AppearanceAndDiagnosticsPane";
import { LanguageGallerySubpane } from "./LanguageGallerySubpane";
import {
  SettingsGroupCard,
  SettingsPageHeader,
  SettingsRow,
  SettingsRowIconBadge,
} from "./SettingsPrimitives";
import { settingsHighlightAnchor } from "./settingsSearchIndex";
import { UpdaterSection } from "./UpdaterSection";

export function GeneralSettingsPane(): JSX.Element {
  const languageGalleryOpen = signal(false);

  // Trusted Network Proxy & Custom CA (`ZC-23`)
  const proxySectionOpen = signal(false);
  const proxyEnabled = signal(false);
  const httpProxy = signal("");
  const httpsProxy = signal("");
  const noProxy = signal("");
  const customCaPath = signal("");
  const savingProxy = signal(false);

  const loadProxyConfig = async () => {
    try {
      const state = await nativeBridge.networkProxyGet();
      proxyEnabled.set(Boolean(state.config.enabled));
      httpProxy.set(state.config.httpProxy ?? "");
      httpsProxy.set(state.config.httpsProxy ?? "");
      noProxy.set(state.config.noProxy ?? "");
      customCaPath.set(state.config.customCaPath ?? "");
      if (state.config.enabled || state.config.customCaPath) {
        proxySectionOpen.set(true);
      }
    } catch {
      // ignore if native bridge unavailable in minimal test harness
    }
  };

  void loadProxyConfig();

  const handlePickCaFile = async () => {
    try {
      const picked = await FileDialog.openFile();
      if (picked) customCaPath.set(picked);
    } catch {
      // ignore cancelled file dialog
    }
  };

  const handleSaveProxy = async () => {
    savingProxy.set(true);
    try {
      await nativeBridge.networkProxySet({
        enabled: proxyEnabled(),
        httpProxy: httpProxy().trim() || null,
        httpsProxy: httpsProxy().trim() || null,
        noProxy: noProxy().trim() || null,
        customCaPath: customCaPath().trim() || null,
      });
      pushToast({ title: t("settings.network.savedToast"), severity: "success" });
    } catch (err) {
      pushToast({
        title: t("settings.network.saveFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      savingProxy.set(false);
    }
  };

  const isProxyExpanded = () =>
    proxySectionOpen() || settingsHighlightAnchor() === "network-proxy";

  return (
    <If
      when={languageGalleryOpen()}
      else={
        <View testID="general-settings-pane" class="gap-5">
          <SettingsPageHeader title={t("settings.nav.general")} />

          {/* General Preferences */}
          <SettingsGroupCard highlighted={settingsHighlightAnchor() === "general-language"}>
            <Button
              testID="language-entry-btn"
              accessibilityLabel={t("settings.language.a11y")}
              onPress={() => {
                animateAgentLayout(150);
                languageGalleryOpen.set(true);
              }}
              class={`min-h-[52px] px-4 py-3 flex-row items-center justify-between gap-3 hover:bg-tint-field ${
                platform.os === "macos" ? "border-b border-border" : ""
              }`}
            >
              <View class="flex-row items-center gap-2.5 min-w-0 flex-1">
                <SettingsRowIconBadge name="globe" />
                <Text class="text-base font-medium text-foreground truncate">
                  {t("settings.language.label")}
                </Text>
              </View>
              <View class="flex-row items-center gap-2 shrink-0">
                <If when={localePreference() === "system"}>
                  <ToneBadge label={t("settings.language.autoTag")} tone="neutral" />
                </If>
                <Text testID="language-entry-summary" class="text-sm text-ink-secondary">
                  {resolvedLocaleMeta().nativeName}
                </Text>
                <ToneIcon name="chevron-right" size={14} class="tint-ink-tertiary shrink-0" />
              </View>
            </Button>
            <If when={platform.os === "macos"}>
              <SettingsRow
                icon="layout-dashboard"
                title={t("settings.general.menuBarIcon")}
                control={
                  <ToneSwitch
                    checked={showMenuBarIcon()}
                    accessibilityLabel={t("settings.general.menuBarIcon")}
                    testID="appearance-show-menubar-switch"
                    onChange={(next) => setShowMenuBarIcon(next)}
                  />
                }
              />
            </If>
          </SettingsGroupCard>

          {/* Trusted Network Proxy & Custom CA (`ZC-23`) */}
          <SettingsGroupCard
            testID="servers-network-proxy-card"
            highlighted={settingsHighlightAnchor() === "network-proxy"}
          >
            <Button
              testID="servers-network-proxy-toggle"
              accessibilityLabel={t("settings.network.title")}
              onPress={() => {
                animateAgentLayout(160);
                proxySectionOpen.update((v) => !v);
              }}
              class="min-h-[48px] px-4 py-3 flex-row items-center justify-between gap-3 hover:bg-tint-field"
            >
              <View class="flex-row items-center gap-2.5 min-w-0 flex-1">
                <SettingsRowIconBadge name="shield" />
                <Text class="text-sm font-medium text-foreground">
                  {t("settings.network.title")}
                </Text>
                <If when={proxyEnabled()}>
                  <ToneBadge label={t("settings.runtime.proxyActive")} tone="success" />
                </If>
              </View>
              <ToneIcon
                name={isProxyExpanded() ? "chevron-down" : "chevron-right"}
                size={14}
                class="tint-ink-tertiary shrink-0"
              />
            </Button>

            <If when={isProxyExpanded()}>
              <View class="px-4 pb-4 pt-3 border-t border-border gap-3">
                <View class="flex-row items-center justify-between gap-3">
                  <Text class="text-sm text-foreground">{t("settings.network.enableProxy")}</Text>
                  <ToneSwitch
                    size="sm"
                    checked={proxyEnabled()}
                    accessibilityLabel={t("settings.network.enableProxy")}
                    testID="servers-proxy-enable-switch"
                    onChange={(checked) => proxyEnabled.set(checked)}
                  />
                </View>
                <View class="flex-row gap-2.5">
                  <ToneInput
                    label={t("settings.network.httpProxyLabel")}
                    value={httpProxy()}
                    placeholder="http://127.0.0.1:7890"
                    class="flex-1"
                    testID="servers-http-proxy-input"
                    onChange={(v) => httpProxy.set(v)}
                  />
                  <ToneInput
                    label={t("settings.network.httpsProxyLabel")}
                    value={httpsProxy()}
                    placeholder="http://127.0.0.1:7890"
                    class="flex-1"
                    testID="servers-https-proxy-input"
                    onChange={(v) => httpsProxy.set(v)}
                  />
                </View>
                <ToneInput
                  label={t("settings.network.noProxyLabel")}
                  value={noProxy()}
                  placeholder={t("settings.network.noProxyPlaceholder")}
                  testID="servers-no-proxy-input"
                  onChange={(v) => noProxy.set(v)}
                />
                <View class="flex-row items-end gap-2">
                  <ToneInput
                    label={t("settings.network.customCaLabel")}
                    value={customCaPath()}
                    placeholder={t("settings.network.customCaPlaceholder")}
                    class="flex-1"
                    testID="servers-custom-ca-input"
                    onChange={(v) => customCaPath.set(v)}
                  />
                  <ToneButton
                    variant="secondary"
                    size="sm"
                    label={t("settings.network.chooseCaFile")}
                    onPress={() => void handlePickCaFile()}
                  />
                </View>
                <View class="flex-row items-center justify-between gap-2 pt-1">
                  <Text class="text-xs text-ink-tertiary flex-1">
                    {t("settings.network.reconnectNotice")}
                  </Text>
                  <ToneButton
                    variant="primary"
                    size="sm"
                    label={t("settings.network.save")}
                    busy={savingProxy()}
                    testID="servers-proxy-save-btn"
                    onPress={() => void handleSaveProxy()}
                  />
                </View>
              </View>
            </If>
          </SettingsGroupCard>

          {/* Software Updates (`P2-2`) */}
          <View
            class={`${settingsHighlightAnchor() === "general-updater" ? "rounded-[12px] outline-2 outline-ring" : ""}`}
          >
            <UpdaterSection />
          </View>
        </View>
      }
    >
      <LanguageGallerySubpane
        onBack={() => {
          animateAgentLayout(150);
          languageGalleryOpen.set(false);
        }}
      />
    </If>
  );
}

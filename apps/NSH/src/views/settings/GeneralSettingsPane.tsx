/**
 * GeneralSettingsPane — New default landing pane (`general`):
 * - Interface language selector (live switch without reload)
 * - macOS menu bar icon toggle (`showMenuBarIcon`)
 * - Trusted Network Proxy & Custom CA (`ZC-23`, moved out of ServersSettingsPane)
 * - In-app incremental UpdaterSection (`P2-2`, moved out of DiagnosticsSettingsPane)
 */
import { type JSX, platform, signal, Text, View } from "nsh";
import { Button, type SelectItem } from "nsh/base";
import { FileDialog } from "nsh/desktop";
import {
  isValidLocalePreference,
  localePreference,
  setLocalePreference,
  SUPPORTED_LOCALES,
  t,
} from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { pushToast } from "../../lib/store";
import { ToneBadge, ToneButton, ToneIcon, ToneInput, ToneSwitch } from "../../ui";
import { animateAgentLayout } from "../agent/motionPresets";
import { StyledSelect } from "../workspace/StyledSelect";
import { setShowMenuBarIcon, showMenuBarIcon } from "./AppearanceAndDiagnosticsPane";
import {
  SettingsGroupCard,
  SettingsPageHeader,
  SettingsRow,
  SettingsSectionHeading,
} from "./SettingsPrimitives";
import { settingsHighlightAnchor } from "./settingsSearchIndex";
import { UpdaterSection } from "./UpdaterSection";

export function GeneralSettingsPane(): JSX.Element {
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

  const languageItems = (): SelectItem[] => [
    { value: "system", title: t("settings.language.system") },
    ...SUPPORTED_LOCALES.map((loc) => ({ value: loc.id, title: loc.nativeName })),
  ];

  const isProxyExpanded = () =>
    proxySectionOpen() || settingsHighlightAnchor() === "network-proxy";

  return (
    <View testID="general-settings-pane" class="gap-6">
      <SettingsPageHeader
        title={t("settings.nav.general")}
        subtitle={t("settings.general.subtitle")}
      />

      {/* General Preferences */}
      <View class="gap-2">
        <SettingsSectionHeading title={t("settings.general.preferencesSection")} />
        <SettingsGroupCard highlighted={settingsHighlightAnchor() === "general-language"}>
          <SettingsRow
            title={t("settings.language.label")}
            description={t("settings.general.languageDesc")}
            borderBottom={platform.os === "macos"}
            control={
              <StyledSelect
                items={languageItems()}
                value={localePreference()}
                accessibilityLabel={t("settings.language.a11y")}
                testID="language-select"
                class="w-[192px]"
                onChange={(val) => {
                  if (isValidLocalePreference(val)) {
                    setLocalePreference(val);
                  }
                }}
              />
            }
          />
          <If when={platform.os === "macos"}>
            <SettingsRow
              title={t("settings.general.menuBarIcon")}
              description={t("settings.general.menuBarIconDesc")}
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
      </View>

      {/* Trusted Network Proxy & Custom CA (`ZC-23`) */}
      <View class="gap-2">
        <SettingsSectionHeading title={t("settings.general.networkSection")} />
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
            class="min-h-[54px] px-4 py-3 flex-row items-center justify-between gap-3 hover:bg-tint-field"
          >
            <View class="flex-1 min-w-0 gap-0.5">
              <View class="flex-row items-center gap-2 min-w-0">
                <ToneIcon
                  name={isProxyExpanded() ? "chevron-down" : "chevron-right"}
                  size={14}
                  class="tint-ink-tertiary"
                />
                <Text class="text-sm font-medium text-foreground">
                  {t("settings.network.title")}
                </Text>
                <If when={proxyEnabled()}>
                  <ToneBadge label={t("settings.runtime.proxyActive")} tone="success" />
                </If>
              </View>
              <Text class="text-xs text-ink-secondary pl-5">
                {t("settings.general.networkDesc")}
              </Text>
            </View>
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
      </View>

      {/* Software Updates (`P2-2`) */}
      <View
        class={`gap-2 ${settingsHighlightAnchor() === "general-updater" ? "rounded-[12px] outline-2 outline-ring" : ""}`}
      >
        <SettingsSectionHeading title={t("settings.general.updaterSection")} />
        <UpdaterSection />
      </View>
    </View>
  );
}

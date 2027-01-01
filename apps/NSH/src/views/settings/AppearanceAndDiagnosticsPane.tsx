/**
 * AppearanceSettingsPane & DiagnosticsSettingsPane —
 * ZCode-style rounded 12px grouped rows with Tone UI v1.3:
 * - Appearance: Theme (`System` | `Light` | `Dark`) + runtime Typography controls & live preview
 * - Diagnostics & Privacy (`ZC-22`): `diagnosticsPreferencesPatch` (air-gapped `offlineMode`,
 *   telemetry & crash toggles), `installId` reset, pending redacted crash report review,
 *   and redacted desktop snapshot view & copy
 * (Language, macOS menu bar icon, Network Proxy, and Updater now live in `GeneralSettingsPane`.)
 */
import { cleanup, Clipboard, type JSX, signal, Storage, Text, View } from "nsh";
import { localePreference, type MessageKey, resolvedLocale, t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import {
  activeServer,
  activeServerId,
  appearanceMode,
  localServerStatus,
  pushToast,
  resetTypographyPrefs,
  setAppearanceMode,
  setTypographyPrefs,
  typographyPrefs,
} from "../../lib/store";
import type {
  AppearanceMode,
  DesktopSnapshot,
  DiagnosticsPreferences,
  DiagnosticsPreferencesPatch,
  PendingCrashReport,
} from "../../lib/types";
import {
  CODE_FONT_SIZE_MAX,
  CODE_FONT_SIZE_MIN,
  HEADING_FONT_WEIGHT_MAX,
  HEADING_FONT_WEIGHT_MIN,
  isDefaultTypography,
  type LineHeightPreset,
  type MonoFontPreset,
  resolveMonoFontFamily,
  resolvePreviewLineHeight,
  resolveSansFontFamily,
  TERMINAL_FONT_SIZE_MAX,
  TERMINAL_FONT_SIZE_MIN,
  UI_FONT_SIZE_MAX,
  UI_FONT_SIZE_MIN,
  UI_FONT_WEIGHT_MAX,
  UI_FONT_WEIGHT_MIN,
  type UiFontPreset,
} from "../../lib/typography";
import { ToneBadge, ToneButton, ToneInput, ToneSlider, ToneSwitch } from "../../ui";
import { animateAgentLayout, G2 } from "../agent/motionPresets";
import {
  SettingsGroupCard,
  SettingsPageHeader,
  SettingsRow,
  SettingsRowIconBadge,
  SettingsSectionHeading,
} from "./SettingsPrimitives";
import {
  SETTINGS_THEME_ASSETS,
  SettingsHiddenDetail,
  type SettingsOptionCardItem,
  SettingsOptionCards,
} from "./SettingsVisualCards";
import { settingsHighlightAnchor } from "./settingsSearchIndex";

const PREF_SHOW_MENU_BAR_ICON = "fdbase.nsh.showMenuBarIcon";

/**
 * macOS-only menu bar tray icon visibility preference (defaults to `true`).
 * Exposed strictly inside Settings — NEVER placed inside the tray menu itself.
 */
export const showMenuBarIcon = signal<boolean>(true);

export function setShowMenuBarIcon(visible: boolean): void {
  showMenuBarIcon.set(visible);
  void Storage.setItem(PREF_SHOW_MENU_BAR_ICON, visible ? "1" : "0").catch(() => undefined);
}

export async function hydrateShowMenuBarIcon(): Promise<void> {
  try {
    const saved = await Storage.getItem(PREF_SHOW_MENU_BAR_ICON);
    if (saved === "0") showMenuBarIcon.set(false);
    else if (saved === "1") showMenuBarIcon.set(true);
  } catch {
    // keep default true when storage is unavailable
  }
}

function weightLabel(weight: number): string {
  const key = `settings.typography.weight.${weight}` as MessageKey;
  return `${weight} · ${t(key)}`;
}

export function AppearanceSettingsPane(): JSX.Element {
  const appearanceOptions = (): readonly SettingsOptionCardItem<AppearanceMode>[] => [
    { value: "system", title: t("settings.appearance.system"), image: SETTINGS_THEME_ASSETS.system, imageVariant: "preview", icon: "laptop", testID: "appearance-mode-system" },
    { value: "light", title: t("settings.appearance.light"), image: SETTINGS_THEME_ASSETS.light, imageVariant: "preview", icon: "sun", testID: "appearance-mode-light" },
    { value: "dark", title: t("settings.appearance.dark"), image: SETTINGS_THEME_ASSETS.dark, imageVariant: "preview", icon: "moon", testID: "appearance-mode-dark" },
  ];

  const sansFamilyOptions = (): readonly SettingsOptionCardItem<UiFontPreset>[] => [
    { value: "bundled", title: t("settings.typography.sans.bundled"), glyph: "Aa", glyphFontFamily: resolveSansFontFamily("bundled"), testID: "typography-sans-opt-bundled" },
    { value: "system", title: t("settings.typography.sans.system"), glyph: "Aa", glyphFontFamily: resolveSansFontFamily("system"), testID: "typography-sans-opt-system" },
    { value: "mono", title: t("settings.typography.sans.mono"), glyph: "Aa", glyphFontFamily: resolveSansFontFamily("mono"), testID: "typography-sans-opt-mono" },
  ];

  const monoFamilyOptions = (): readonly SettingsOptionCardItem<MonoFontPreset>[] => [
    { value: "bundled", title: t("settings.typography.mono.bundled"), glyph: "</>", glyphFontFamily: resolveMonoFontFamily("bundled"), testID: "typography-mono-opt-bundled" },
    { value: "system", title: t("settings.typography.mono.system"), glyph: "</>", glyphFontFamily: resolveMonoFontFamily("system"), testID: "typography-mono-opt-system" },
  ];

  const lineHeightOptions = (): readonly SettingsOptionCardItem<LineHeightPreset>[] => [
    { value: "compact", title: t("settings.typography.lineHeight.compact"), icon: "align-left", testID: "typography-lh-compact" },
    { value: "normal", title: t("settings.typography.lineHeight.normal"), icon: "align-left", testID: "typography-lh-normal" },
    { value: "relaxed", title: t("settings.typography.lineHeight.relaxed"), icon: "align-left", testID: "typography-lh-relaxed" },
    { value: "loose", title: t("settings.typography.lineHeight.loose"), icon: "align-left", testID: "typography-lh-loose" },
  ];

  return (
    <View testID="appearance-settings-pane" class="gap-6">
      <SettingsPageHeader title={t("settings.nav.appearance")} />

      <SettingsGroupCard highlighted={settingsHighlightAnchor() === "appearance-theme"}>
        <SettingsRow icon="palette" title={t("settings.appearance.label")}>
          <SettingsOptionCards
            items={appearanceOptions()}
            value={appearanceMode}
            accessibilityLabel={t("settings.appearance.a11y")}
            onChange={(mode) => setAppearanceMode(mode)}
          />
        </SettingsRow>
      </SettingsGroupCard>

      {/* Typography Section */}
      <View class="gap-2">
        <SettingsSectionHeading
          title={t("settings.typography.section")}
          accessory={
            <If when={!isDefaultTypography(typographyPrefs())}>
              <ToneButton
                variant="ghost"
                size="sm"
                label={t("settings.typography.reset")}
                testID="typography-reset-btn"
                onPress={() => resetTypographyPrefs()}
              />
            </If>
          }
        />

        <SettingsGroupCard>
          <SettingsRow
            icon="type"
            title={t("settings.typography.sansFamily")}
            borderBottom={true}
          >
            <SettingsOptionCards
              items={sansFamilyOptions()}
              value={() => typographyPrefs().sansFamily}
              accessibilityLabel={t("settings.typography.sansFamilyA11y")}
              testID="typography-sans-select"
              onChange={(val) => setTypographyPrefs({ sansFamily: val })}
            />
          </SettingsRow>

          <SettingsRow
            icon="code"
            title={t("settings.typography.monoFamily")}
            borderBottom={true}
          >
            <SettingsOptionCards
              items={monoFamilyOptions()}
              value={() => typographyPrefs().monoFamily}
              accessibilityLabel={t("settings.typography.monoFamilyA11y")}
              testID="typography-mono-select"
              onChange={(val) => setTypographyPrefs({ monoFamily: val })}
            />
          </SettingsRow>

          <View class="min-h-[52px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
            <View class="flex-row items-center gap-2.5">
              <SettingsRowIconBadge name="sliders-horizontal" />
              <Text class="text-sm font-medium text-foreground">
                {t("settings.typography.uiFontSize")}
              </Text>
            </View>
            <ToneSlider
              value={typographyPrefs().uiFontSize}
              min={UI_FONT_SIZE_MIN}
              max={UI_FONT_SIZE_MAX}
              step={1}
              accessibilityLabel={t("settings.typography.uiFontSizeA11y")}
              testID="typography-ui-size-slider"
              valueLabel={`${typographyPrefs().uiFontSize}px`}
              onChange={(next) => setTypographyPrefs({ uiFontSize: next })}
            />
          </View>

          <View class="min-h-[52px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
            <View class="flex-row items-center gap-2.5">
              <SettingsRowIconBadge name="heading-2" />
              <Text class="text-sm font-medium text-foreground">
                {t("settings.typography.bodyWeight")}
              </Text>
            </View>
            <ToneSlider
              value={typographyPrefs().uiFontWeight}
              min={UI_FONT_WEIGHT_MIN}
              max={UI_FONT_WEIGHT_MAX}
              step={50}
              accessibilityLabel={t("settings.typography.bodyWeightA11y")}
              testID="typography-body-weight-slider"
              valueLabel={weightLabel(typographyPrefs().uiFontWeight)}
              onChange={(next) => setTypographyPrefs({ uiFontWeight: next })}
            />
          </View>

          <View class="min-h-[52px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
            <View class="flex-row items-center gap-2.5">
              <SettingsRowIconBadge name="heading-1" />
              <Text class="text-sm font-medium text-foreground">
                {t("settings.typography.headingWeight")}
              </Text>
            </View>
            <ToneSlider
              value={typographyPrefs().headingFontWeight}
              min={HEADING_FONT_WEIGHT_MIN}
              max={HEADING_FONT_WEIGHT_MAX}
              step={50}
              accessibilityLabel={t("settings.typography.headingWeightA11y")}
              testID="typography-heading-weight-slider"
              valueLabel={weightLabel(typographyPrefs().headingFontWeight)}
              onChange={(next) => setTypographyPrefs({ headingFontWeight: next })}
            />
          </View>

          <SettingsRow
            icon="align-left"
            title={t("settings.typography.lineHeight")}
            borderBottom={true}
          >
            <SettingsOptionCards
              items={lineHeightOptions()}
              value={() => typographyPrefs().lineHeight}
              compact={true}
              accessibilityLabel={t("settings.typography.lineHeightA11y")}
              onChange={(preset) => setTypographyPrefs({ lineHeight: preset })}
            />
          </SettingsRow>

          <View class="min-h-[52px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
            <View class="flex-row items-center gap-2.5">
              <SettingsRowIconBadge name="code" />
              <Text class="text-sm font-medium text-foreground">
                {t("settings.typography.codeFontSize")}
              </Text>
            </View>
            <ToneSlider
              value={typographyPrefs().codeFontSize}
              min={CODE_FONT_SIZE_MIN}
              max={CODE_FONT_SIZE_MAX}
              step={1}
              accessibilityLabel={t("settings.typography.codeFontSizeA11y")}
              testID="typography-code-size-slider"
              valueLabel={`${typographyPrefs().codeFontSize}px`}
              onChange={(next) => setTypographyPrefs({ codeFontSize: next })}
            />
          </View>

          <View class="min-h-[52px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
            <View class="flex-row items-center gap-2.5">
              <SettingsRowIconBadge name="terminal" />
              <Text class="text-sm font-medium text-foreground">
                {t("settings.typography.terminalFontSize")}
              </Text>
            </View>
            <ToneSlider
              value={typographyPrefs().terminalFontSize}
              min={TERMINAL_FONT_SIZE_MIN}
              max={TERMINAL_FONT_SIZE_MAX}
              step={1}
              accessibilityLabel={t("settings.typography.terminalFontSizeA11y")}
              testID="typography-terminal-size-slider"
              valueLabel={`${typographyPrefs().terminalFontSize}px`}
              onChange={(next) => setTypographyPrefs({ terminalFontSize: next })}
            />
          </View>

          {/* Live Bilingual Typography Preview */}
          <View class="p-4">
            <View
              style={G2}
              testID="typography-preview"
              class="rounded-[12px] bg-background border border-border p-3.5 gap-2"
            >
              <Text class="text-xs text-ink-tertiary">{t("settings.typography.previewLabel")}</Text>
              <Text
                testID="typography-preview-heading"
                style={{
                  fontFamily: resolveSansFontFamily(typographyPrefs().sansFamily),
                  fontSize: typographyPrefs().uiFontSize + 2,
                  fontWeight: typographyPrefs().headingFontWeight,
                  lineHeight: resolvePreviewLineHeight(
                    typographyPrefs().uiFontSize + 2,
                    typographyPrefs().lineHeight,
                  ),
                }}
                class="text-foreground"
              >
                {t("settings.typography.previewHeading")}
              </Text>
              <Text
                testID="typography-preview-body"
                style={{
                  fontFamily: resolveSansFontFamily(typographyPrefs().sansFamily),
                  fontSize: typographyPrefs().uiFontSize,
                  fontWeight: typographyPrefs().uiFontWeight,
                  lineHeight: resolvePreviewLineHeight(
                    typographyPrefs().uiFontSize,
                    typographyPrefs().lineHeight,
                  ),
                }}
                class="text-ink-secondary"
              >
                {t("settings.typography.previewBody")}
              </Text>
              <View style={G2} class="rounded-[8px] bg-code-bg px-2.5 py-1.5">
                <Text
                  testID="typography-preview-code"
                  style={{
                    fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
                    fontSize: typographyPrefs().codeFontSize,
                    lineHeight: resolvePreviewLineHeight(
                      typographyPrefs().codeFontSize,
                      typographyPrefs().lineHeight,
                    ),
                  }}
                  class="text-foreground"
                >
                  {t("settings.typography.previewCode")}
                </Text>
              </View>
            </View>
          </View>
        </SettingsGroupCard>
      </View>
    </View>
  );
}

export function DiagnosticsSettingsPane(): JSX.Element {
  const snapshotData = signal<DesktopSnapshot | null>(null);
  const diagPrefs = signal<DiagnosticsPreferences | null>(null);
  const pendingCrashes = signal<PendingCrashReport[]>([]);
  const crashNotes = signal<Record<string, string>>({});
  const busyCrashId = signal<string | null>(null);
  const patchingPrefs = signal(false);
  const resettingInstallId = signal(false);
  const snapshotError = signal<string | null>(null);
  const loadingSnapshot = signal<boolean>(false);
  const snapshotPreview = signal<string | null>(null);
  const copied = signal<boolean>(false);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;

  cleanup(() => {
    if (copyTimer) clearTimeout(copyTimer);
  });

  const formatRedactedSnapshot = (
    snap: DesktopSnapshot,
    prefs: DiagnosticsPreferences | null,
  ): string =>
    JSON.stringify(
      {
        app: "FDBase Desktop",
        appVersion: snap.appVersion,
        sidecarVersion: snap.sidecarVersion,
        generatedAt: snap.generatedAt,
        latencyMs: snap.latencyMs,
        appearance: appearanceMode(),
        typography: typographyPrefs(),
        localePreference: localePreference(),
        resolvedLocale: resolvedLocale(),
        serverOrigin: activeServer()?.origin ?? null,
        localServerPhase: localServerStatus().phase,
        compute: snap.compute,
        localModels: snap.localModels,
        watchFolders: snap.watchFolders,
        audioCapture: snap.audioCapture,
        assetCache: snap.assetCache,
        dropIngest: snap.dropIngest,
        diagnostics: prefs
          ? {
              crashReportingEnabled: prefs.crashReportingEnabled,
              telemetryEnabled: prefs.telemetryEnabled,
              offlineMode: prefs.offlineMode,
              lastTelemetrySentAt: prefs.lastTelemetrySentAt ?? null,
            }
          : null,
        piplVoiceprintLocked: false,
      },
      null,
      2,
    );

  const loadDiagnostics = async (): Promise<DesktopSnapshot | null> => {
    loadingSnapshot.set(true);
    snapshotError.set(null);
    try {
      const [snap, prefs, crashes] = await Promise.all([
        nativeBridge.desktopSnapshot(activeServerId()),
        nativeBridge.diagnosticsPreferences().catch(() => null),
        nativeBridge.diagnosticsPendingCrashes().catch((): PendingCrashReport[] => []),
      ]);
      snapshotData.set(snap);
      if (prefs) diagPrefs.set(prefs);
      pendingCrashes.set(Array.isArray(crashes) ? crashes : []);
      return snap;
    } catch (err) {
      const msg = err instanceof Error ? err.message : t("settings.diag.snapshotFailed");
      snapshotError.set(msg);
      return null;
    } finally {
      loadingSnapshot.set(false);
    }
  };

  void loadDiagnostics();

  const patchDiagnosticsPrefs = async (patch: DiagnosticsPreferencesPatch) => {
    patchingPrefs.set(true);
    try {
      const updated = await nativeBridge.diagnosticsPreferencesPatch(patch);
      diagPrefs.set(updated);
    } catch (err) {
      pushToast({
        title: t("common.updateFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      patchingPrefs.set(false);
    }
  };

  const handleResetInstallId = async () => {
    resettingInstallId.set(true);
    try {
      const updated = await nativeBridge.diagnosticsResetInstallId();
      diagPrefs.set(updated);
      pushToast({ title: t("settings.diag.installIdResetToast"), severity: "success" });
    } catch (err) {
      pushToast({
        title: t("common.updateFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      resettingInstallId.set(false);
    }
  };

  const handleSubmitCrash = async (crash: PendingCrashReport) => {
    busyCrashId.set(crash.crashId);
    try {
      const note = (crashNotes()[crash.crashId] ?? "").trim();
      const res = await nativeBridge.diagnosticsSubmitCrash(crash.crashId, {
        userNote: note || null,
      });
      animateAgentLayout(160);
      pendingCrashes.update((list) => list.filter((c) => c.crashId !== crash.crashId));
      pushToast({
        title: t("settings.diag.crashSubmittedToast", {
          ticket: res.ticketCode ?? crash.crashId.slice(0, 8),
        }),
        severity: "success",
      });
    } catch (err) {
      pushToast({
        title: t("common.updateFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      busyCrashId.set(null);
    }
  };

  const handleDismissCrash = async (crashId: string) => {
    busyCrashId.set(crashId);
    try {
      await nativeBridge.diagnosticsDismissCrash(crashId);
      animateAgentLayout(160);
      pendingCrashes.update((list) => list.filter((c) => c.crashId !== crashId));
      pushToast({ title: t("settings.diag.crashDismissedToast"), severity: "neutral" });
    } catch (err) {
      pushToast({
        title: t("common.updateFailed"),
        description: err instanceof Error ? err.message : String(err),
        severity: "danger",
      });
    } finally {
      busyCrashId.set(null);
    }
  };

  const handleViewSnapshot = async () => {
    const snap = (await loadDiagnostics()) ?? snapshotData();
    if (!snap) {
      pushToast({
        title: t("settings.diag.snapshotFailed"),
        description: snapshotError() ?? undefined,
        severity: "danger",
      });
      return;
    }
    animateAgentLayout(160);
    snapshotPreview.set(formatRedactedSnapshot(snap, diagPrefs()));
  };

  const handleCopySnapshot = async () => {
    const snap = snapshotData() ?? (await loadDiagnostics());
    if (!snap) {
      pushToast({
        title: t("settings.diag.snapshotFailed"),
        description: snapshotError() ?? undefined,
        severity: "danger",
      });
      return;
    }
    const json = formatRedactedSnapshot(snap, diagPrefs());
    animateAgentLayout(160);
    snapshotPreview.set(json);
    try {
      await Clipboard.writeText(json);
    } catch {
      // keep UI feedback in headless runners without OS clipboard
    }
    copied.set(true);
    if (copyTimer) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copied.set(false);
    }, 1800);
  };

  const isOffline = () => Boolean(diagPrefs()?.offlineMode);

  return (
    <View testID="diagnostics-settings-pane" class="gap-6">
      <SettingsPageHeader title={t("settings.diag.title")} />

      {/* Runtime & Snapshot Card */}
      <SettingsGroupCard>
        <View class="min-h-[48px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
          <View class="flex-row items-center gap-2.5">
            <SettingsRowIconBadge name="info" />
            <Text class="text-sm font-medium text-foreground">{t("settings.diag.appVersion")}</Text>
          </View>
          <Text class="text-sm text-ink-secondary font-mono tabular-nums" testID="diag-app-version">
            {snapshotData()?.appVersion || t("settings.diag.unknownVersion")}
          </Text>
        </View>
        <View class="min-h-[48px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
          <View class="flex-row items-center gap-2.5">
            <SettingsRowIconBadge name="server" />
            <Text class="text-sm font-medium text-foreground">{t("settings.diag.serverVersion")}</Text>
          </View>
          <Text
            class="text-sm text-ink-secondary font-mono tabular-nums"
            testID="diag-server-version"
          >
            {snapshotData()?.sidecarVersion || t("settings.diag.unknownVersion")}
          </Text>
        </View>
        <View class="min-h-[48px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
          <View class="flex-row items-center gap-2.5">
            <SettingsRowIconBadge name="globe" />
            <Text class="text-sm font-medium text-foreground">{t("settings.diag.currentServer")}</Text>
          </View>
          <If
            when={Boolean(activeServer()?.origin)}
            else={<Text class="text-xs text-ink-tertiary">{t("settings.diag.disconnected")}</Text>}
          >
            <SettingsHiddenDetail
              label={activeServer()?.name || t("settings.detail.serverAddress")}
              value={activeServer()?.origin ?? ""}
              icon="server"
              testID="diag-server-origin-detail"
            />
          </If>
        </View>
        <View class="min-h-[48px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
          <View class="flex-row items-center gap-2.5">
            <SettingsRowIconBadge name="database" />
            <Text class="text-sm font-medium text-foreground">{t("settings.diag.localPg")}</Text>
          </View>
          <Text class="text-sm text-ink-secondary">{localServerStatus().phase}</Text>
        </View>
        <View class="min-h-[48px] px-4 py-3 flex-row items-center justify-between gap-4">
          <View class="flex-row items-center gap-2.5">
            <SettingsRowIconBadge name="activity" />
            <Text class="text-sm font-medium text-foreground">{t("settings.diag.snapshot")}</Text>
          </View>
          <View class="flex-row items-center gap-1.5">
            <ToneButton
              variant="ghost"
              size="sm"
              label={t("settings.diag.viewSnapshot")}
              busy={loadingSnapshot()}
              testID="diag-snapshot-btn"
              onPress={() => void handleViewSnapshot()}
            />
            <ToneButton
              variant="secondary"
              size="sm"
              label={copied() ? t("settings.diag.copied") : t("settings.diag.copySnapshot")}
              busy={loadingSnapshot()}
              class="min-w-[76px]"
              testID="diag-copy-btn"
              onPress={() => void handleCopySnapshot()}
            />
          </View>
        </View>
      </SettingsGroupCard>

      {/* Air-Gap, Telemetry & Install ID Controls (`ZC-22`) */}
      <SettingsGroupCard
        testID="diag-prefs-card"
        highlighted={settingsHighlightAnchor() === "diagnostics-prefs"}
      >
        <View class="min-h-[52px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
          <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
            <SettingsRowIconBadge name="shield" />
            <Text class="text-sm font-medium text-foreground flex-1">
              {t("settings.diag.offlineMode")}
            </Text>
          </View>
          <ToneSwitch
            size="sm"
            checked={isOffline()}
            disabled={patchingPrefs()}
            accessibilityLabel={t("settings.diag.offlineMode")}
            testID="diag-offline-switch"
            onChange={(checked) =>
              void patchDiagnosticsPrefs({
                offlineMode: checked,
                ...(checked ? { telemetryEnabled: false, crashReportingEnabled: false } : {}),
              })
            }
          />
        </View>

        <View class="min-h-[52px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
          <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
            <SettingsRowIconBadge name="bar-chart-3" />
            <Text class="text-sm font-medium text-foreground flex-1">
              {t("settings.diag.telemetryToggle")}
            </Text>
          </View>
          <ToneSwitch
            size="sm"
            checked={Boolean(diagPrefs()?.telemetryEnabled) && !isOffline()}
            disabled={patchingPrefs() || isOffline()}
            accessibilityLabel={t("settings.diag.telemetryToggle")}
            testID="diag-telemetry-switch"
            onChange={(checked) => void patchDiagnosticsPrefs({ telemetryEnabled: checked })}
          />
        </View>

        <View class="min-h-[52px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
          <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
            <SettingsRowIconBadge name="alert-circle" />
            <Text class="text-sm font-medium text-foreground flex-1">
              {t("settings.diag.crashToggle")}
            </Text>
          </View>
          <ToneSwitch
            size="sm"
            checked={Boolean(diagPrefs()?.crashReportingEnabled) && !isOffline()}
            disabled={patchingPrefs() || isOffline()}
            accessibilityLabel={t("settings.diag.crashToggle")}
            testID="diag-crash-switch"
            onChange={(checked) => void patchDiagnosticsPrefs({ crashReportingEnabled: checked })}
          />
        </View>

        <View class="min-h-[52px] px-4 py-3 flex-row items-center justify-between gap-4">
          <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
            <SettingsRowIconBadge name="hash" />
            <Text class="text-sm font-medium text-foreground">
              {t("settings.diag.installIdLabel")}
            </Text>
          </View>
          <View class="flex-row items-center gap-2 shrink-0">
            <SettingsHiddenDetail
              label={t("settings.detail.generated")}
              value={diagPrefs()?.installId ?? ""}
              icon="hash"
              testID="diag-install-id"
            />
            <ToneButton
              variant="secondary"
              size="sm"
              label={t("settings.diag.resetInstallId")}
              busy={resettingInstallId()}
              testID="diag-reset-install-id-btn"
              onPress={() => void handleResetInstallId()}
            />
          </View>
        </View>
      </SettingsGroupCard>

      {/* Pending Redacted Crash Reports (`ZC-22`) */}
      <View class="gap-2">
        <SettingsSectionHeading title={t("settings.diag.pendingCrashesTitle")} />
        <If
          when={pendingCrashes().length > 0}
          else={
            <SettingsGroupCard class="px-4 py-4">
              <Text class="text-xs text-ink-tertiary">{t("settings.diag.pendingCrashesEmpty")}</Text>
            </SettingsGroupCard>
          }
        >
          <SettingsGroupCard>
            <Each of={pendingCrashes()} key={(c) => c.crashId}>
              {(crash, idx) => (
                <View
                  testID={`diag-crash-row-${crash().crashId}`}
                  class={`px-4 py-3 gap-2 ${idx() < pendingCrashes().length - 1 ? "border-b border-border" : ""}`}
                >
                  <View class="flex-row items-center justify-between gap-2">
                    <View class="flex-row items-center gap-2 min-w-0">
                      <ToneBadge label={crash().source} tone="warning" />
                      <Text class="text-xs font-mono text-ink-secondary tabular-nums">
                        {`${crash().appVersion} · ${crash().os}/${crash().arch}`}
                      </Text>
                    </View>
                    <Text class="text-xs text-ink-tertiary tabular-nums">{crash().occurredAt}</Text>
                  </View>
                  <Text class="text-xs font-mono text-foreground">{crash().message}</Text>
                  <ToneInput
                    value={crashNotes()[crash().crashId] ?? ""}
                    placeholder={t("settings.diag.crashNotePlaceholder")}
                    testID={`diag-crash-note-${crash().crashId}`}
                    onChange={(v) =>
                      crashNotes.update((prev) => ({ ...prev, [crash().crashId]: v }))
                    }
                  />
                  <View class="flex-row items-center justify-end gap-1.5">
                    <ToneButton
                      variant="ghost"
                      size="sm"
                      label={t("settings.diag.dismissCrash")}
                      busy={busyCrashId() === crash().crashId}
                      testID={`diag-crash-dismiss-${crash().crashId}`}
                      onPress={() => void handleDismissCrash(crash().crashId)}
                    />
                    <ToneButton
                      variant="secondary"
                      size="sm"
                      label={t("settings.diag.submitCrash")}
                      disabled={isOffline()}
                      busy={busyCrashId() === crash().crashId}
                      testID={`diag-crash-submit-${crash().crashId}`}
                      onPress={() => void handleSubmitCrash(crash())}
                    />
                  </View>
                </View>
              )}
            </Each>
          </SettingsGroupCard>
        </If>
      </View>

      <If when={Boolean(snapshotError())}>
        <SettingsGroupCard class="px-4 py-3">
          <Text class="text-xs text-destructive">{snapshotError() ?? ""}</Text>
        </SettingsGroupCard>
      </If>

      <If when={Boolean(snapshotPreview())}>
        <View style={G2} class="rounded-[12px] bg-code-bg p-4">
          <Text class="text-xs font-mono text-foreground">{snapshotPreview()}</Text>
        </View>
      </If>
    </View>
  );
}

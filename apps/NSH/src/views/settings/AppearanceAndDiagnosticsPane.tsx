/**
 * AppearanceSettingsPane & DiagnosticsSettingsPane —
 * Codync-aligned compact grouped rows with smooth NSH motion:
 * - General & Appearance: Appearance (`System` | `Light` | `Dark`), Language selector,
 *   full runtime Typography controls & live bilingual preview strip
 * - Diagnostics (`ZC-22`): `diagnosticsPreferencesPatch` (air-gapped `offlineMode`,
 *   telemetry & crash toggles), `installId` reset, pending redacted crash report review
 *   (submit with optional note / dismiss), and redacted desktop snapshot view & copy
 */
import { cleanup, Clipboard, type JSX, platform, signal, Storage, Text, View } from "nsh";
import type { SelectItem } from "nsh/base";
import {
  isValidLocalePreference,
  localePreference,
  type MessageKey,
  resolvedLocale,
  setLocalePreference,
  SUPPORTED_LOCALES,
  t,
} from "../../lib/i18n";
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
import {
  ToneBadge,
  ToneButton,
  ToneInput,
  ToneSegmented,
  type ToneSegmentedItem,
  ToneSlider,
  ToneSwitch,
} from "../../ui";
import { animateAgentLayout, G2 } from "../agent/motionPresets";
import { StyledSelect } from "../workspace/StyledSelect";
import { UpdaterSection } from "./UpdaterSection";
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
  const appearanceOptions = (): readonly ToneSegmentedItem<AppearanceMode>[] => [
    { value: "system", label: t("settings.appearance.system"), testID: "appearance-mode-system" },
    { value: "light", label: t("settings.appearance.light"), testID: "appearance-mode-light" },
    { value: "dark", label: t("settings.appearance.dark"), testID: "appearance-mode-dark" },
  ];

  const languageItems = (): SelectItem[] => [
    { value: "system", title: t("settings.language.system") },
    ...SUPPORTED_LOCALES.map((loc) => ({ value: loc.id, title: loc.nativeName })),
  ];

  const sansFamilyItems = (): SelectItem[] => [
    { value: "bundled", title: t("settings.typography.sans.bundled") },
    { value: "system", title: t("settings.typography.sans.system") },
    { value: "mono", title: t("settings.typography.sans.mono") },
  ];

  const monoFamilyItems = (): SelectItem[] => [
    { value: "bundled", title: t("settings.typography.mono.bundled") },
    { value: "system", title: t("settings.typography.mono.system") },
  ];

  const lineHeightOptions = (): readonly ToneSegmentedItem<LineHeightPreset>[] => [
    {
      value: "compact",
      label: t("settings.typography.lineHeight.compact"),
      testID: "typography-lh-compact",
    },
    {
      value: "normal",
      label: t("settings.typography.lineHeight.normal"),
      testID: "typography-lh-normal",
    },
    {
      value: "relaxed",
      label: t("settings.typography.lineHeight.relaxed"),
      testID: "typography-lh-relaxed",
    },
    {
      value: "loose",
      label: t("settings.typography.lineHeight.loose"),
      testID: "typography-lh-loose",
    },
  ];

  const currentLineHeight = () => typographyPrefs().lineHeight;

  return (
    <View class="gap-5">
      <Text class="text-2xl font-semibold text-foreground">{t("settings.nav.appearance")}</Text>

      <View
        style={G2}
        class={`rounded-[16px] bg-surface overflow-hidden ${settingsHighlightAnchor() === "appearance-theme" ? "outline-2 outline-ring" : ""}`}
      >
        <View class="min-h-[52px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
          <Text class="text-sm font-medium text-foreground">{t("settings.appearance.label")}</Text>
          <ToneSegmented
            items={appearanceOptions()}
            value={appearanceMode}
            accessibilityLabel={t("settings.appearance.a11y")}
            onChange={(mode) => setAppearanceMode(mode)}
          />
        </View>
        <View
          class={`min-h-[52px] px-4 py-3 ${platform.os === "macos" ? "border-b border-border " : ""}flex-row items-center justify-between gap-4`}
        >
          <Text class="text-sm font-medium text-foreground">{t("settings.language.label")}</Text>
          <StyledSelect
            items={languageItems()}
            value={localePreference()}
            accessibilityLabel={t("settings.language.a11y")}
            testID="language-select"
            class="w-[172px]"
            onChange={(val) => {
              if (isValidLocalePreference(val)) {
                setLocalePreference(val);
              }
            }}
          />
        </View>
        <If when={platform.os === "macos"}>
          <View class="min-h-[52px] px-4 py-3 flex-row items-center justify-between gap-4">
            <View class="gap-0.5 flex-1 min-w-0">
              <Text class="text-sm font-medium text-foreground">
                {resolvedLocale() === "en" ? "Show menu bar icon" : "显示菜单栏图标"}
              </Text>
              <Text class="text-xs text-ink-tertiary">
                {resolvedLocale() === "en"
                  ? "Keep FDBase status and pending approvals accessible from the macOS menu bar"
                  : "在 macOS 菜单栏显示待审批、录音与本地算力状态（隐藏后可点程序坞图标拉起主窗）"}
              </Text>
            </View>
            <ToneSwitch
              checked={showMenuBarIcon()}
              accessibilityLabel={
                resolvedLocale() === "en" ? "Show menu bar icon" : "显示菜单栏图标"
              }
              testID="appearance-show-menubar-switch"
              onChange={(next) => setShowMenuBarIcon(next)}
            />
          </View>
        </If>
      </View>

      {/* Typography Section */}
      <View class="gap-2.5">
        <View class="flex-row items-center justify-between gap-3 px-1">
          <Text class="text-sm font-semibold text-foreground">
            {t("settings.typography.section")}
          </Text>
          <If when={!isDefaultTypography(typographyPrefs())}>
            <ToneButton
              variant="ghost"
              size="sm"
              label={t("settings.typography.reset")}
              testID="typography-reset-btn"
              onPress={() => resetTypographyPrefs()}
            />
          </If>
        </View>

        <View style={G2} class="rounded-[16px] bg-surface overflow-hidden">
          <View class="min-h-[52px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
            <Text class="text-sm font-medium text-foreground">
              {t("settings.typography.sansFamily")}
            </Text>
            <StyledSelect
              items={sansFamilyItems()}
              value={typographyPrefs().sansFamily}
              accessibilityLabel={t("settings.typography.sansFamilyA11y")}
              testID="typography-sans-select"
              class="w-[232px]"
              onChange={(val) => {
                if (val === "bundled" || val === "system" || val === "mono") {
                  setTypographyPrefs({ sansFamily: val as UiFontPreset });
                }
              }}
            />
          </View>

          <View class="min-h-[52px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
            <Text class="text-sm font-medium text-foreground">
              {t("settings.typography.monoFamily")}
            </Text>
            <StyledSelect
              items={monoFamilyItems()}
              value={typographyPrefs().monoFamily}
              accessibilityLabel={t("settings.typography.monoFamilyA11y")}
              testID="typography-mono-select"
              class="w-[232px]"
              onChange={(val) => {
                if (val === "bundled" || val === "system") {
                  setTypographyPrefs({ monoFamily: val as MonoFontPreset });
                }
              }}
            />
          </View>

          <View class="min-h-[52px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
            <Text class="text-sm font-medium text-foreground">
              {t("settings.typography.uiFontSize")}
            </Text>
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
            <Text class="text-sm font-medium text-foreground">
              {t("settings.typography.bodyWeight")}
            </Text>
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
            <Text class="text-sm font-medium text-foreground">
              {t("settings.typography.headingWeight")}
            </Text>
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

          <View class="min-h-[52px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
            <Text class="text-sm font-medium text-foreground">
              {t("settings.typography.lineHeight")}
            </Text>
            <ToneSegmented
              items={lineHeightOptions()}
              value={currentLineHeight}
              accessibilityLabel={t("settings.typography.lineHeightA11y")}
              onChange={(preset) => setTypographyPrefs({ lineHeight: preset })}
            />
          </View>

          <View class="min-h-[52px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
            <Text class="text-sm font-medium text-foreground">
              {t("settings.typography.codeFontSize")}
            </Text>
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
            <Text class="text-sm font-medium text-foreground">
              {t("settings.typography.terminalFontSize")}
            </Text>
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
        </View>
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
    <View testID="diagnostics-settings-pane" class="gap-5">
      <Text class="text-2xl font-semibold text-foreground">{t("settings.diag.title")}</Text>

      {/* Runtime & Snapshot Card */}
      <View style={G2} class="rounded-[16px] bg-surface overflow-hidden">
        <View class="min-h-[48px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
          <Text class="text-sm font-medium text-foreground">{t("settings.diag.appVersion")}</Text>
          <Text class="text-sm text-ink-secondary font-mono tabular-nums" testID="diag-app-version">
            {snapshotData()?.appVersion || t("settings.diag.unknownVersion")}
          </Text>
        </View>
        <View class="min-h-[48px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
          <Text class="text-sm font-medium text-foreground">{t("settings.diag.serverVersion")}</Text>
          <Text
            class="text-sm text-ink-secondary font-mono tabular-nums"
            testID="diag-server-version"
          >
            {snapshotData()?.sidecarVersion || t("settings.diag.unknownVersion")}
          </Text>
        </View>
        <View class="min-h-[48px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
          <Text class="text-sm font-medium text-foreground">{t("settings.diag.currentServer")}</Text>
          <Text class="text-xs text-ink-secondary font-mono">
            {activeServer()?.origin ?? t("settings.diag.disconnected")}
          </Text>
        </View>
        <View class="min-h-[48px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
          <Text class="text-sm font-medium text-foreground">{t("settings.diag.localPg")}</Text>
          <Text class="text-sm text-ink-secondary">{localServerStatus().phase}</Text>
        </View>
        <View class="min-h-[48px] px-4 py-3 flex-row items-center justify-between gap-4">
          <Text class="text-sm font-medium text-foreground">{t("settings.diag.snapshot")}</Text>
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
      </View>

      {/* Air-Gap, Telemetry & Install ID Controls (`ZC-22`) */}
      <View
        style={G2}
        testID="diag-prefs-card"
        class={`rounded-[16px] bg-surface overflow-hidden ${settingsHighlightAnchor() === "diagnostics-prefs" ? "outline-2 outline-ring" : ""}`}
      >
        <View class="min-h-[52px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
          <Text class="text-sm font-medium text-foreground flex-1">
            {t("settings.diag.offlineMode")}
          </Text>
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
          <Text class="text-sm font-medium text-foreground flex-1">
            {t("settings.diag.telemetryToggle")}
          </Text>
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
          <Text class="text-sm font-medium text-foreground flex-1">
            {t("settings.diag.crashToggle")}
          </Text>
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
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-sm font-medium text-foreground">
              {t("settings.diag.installIdLabel")}
            </Text>
            <Text
              testID="diag-install-id"
              class="text-xs font-mono text-ink-tertiary tabular-nums truncate"
            >
              {diagPrefs()?.installId ?? "—"}
            </Text>
          </View>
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

      {/* Pending Redacted Crash Reports (`ZC-22`) */}
      <View class="gap-2">
        <Text class="text-xs font-medium text-ink-tertiary px-1">
          {t("settings.diag.pendingCrashesTitle")}
        </Text>
        <If
          when={pendingCrashes().length > 0}
          else={
            <View style={G2} class="rounded-[16px] bg-surface px-4 py-4">
              <Text class="text-xs text-ink-tertiary">{t("settings.diag.pendingCrashesEmpty")}</Text>
            </View>
          }
        >
          <View style={G2} class="rounded-[16px] bg-surface overflow-hidden">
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
          </View>
        </If>
      </View>

      <If when={Boolean(snapshotError())}>
        <View style={G2} class="rounded-[14px] bg-surface px-4 py-3">
          <Text class="text-xs text-destructive">{snapshotError() ?? ""}</Text>
        </View>
      </If>

      <If when={Boolean(snapshotPreview())}>
        <View style={G2} class="rounded-[14px] bg-code-bg p-4">
          <Text class="text-xs font-mono text-foreground">{snapshotPreview()}</Text>
        </View>
      </If>

      <UpdaterSection />
    </View>
  );
}

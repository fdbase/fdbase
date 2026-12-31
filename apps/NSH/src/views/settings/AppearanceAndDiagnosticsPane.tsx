/**
 * AppearanceSettingsPane & DiagnosticsSettingsPane —
 * Codync-aligned compact grouped rows with smooth NSH motion:
 * - General & Appearance: Appearance (`System` | `Light` | `Dark`) + extensible Language selector
 * - Diagnostics: real `nativeBridge.desktopSnapshot()` + `diagnosticsPreferences()` status & copy
 */
import { cleanup, Clipboard, type JSX, signal, Text, View } from "nsh";
import type { SelectItem } from "nsh/base";
import {
  isValidLocalePreference,
  localePreference,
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
  setAppearanceMode,
} from "../../lib/store";
import type {
  AppearanceMode,
  DesktopSnapshot,
  DiagnosticsPreferences,
} from "../../lib/types";
import { ToneButton, ToneSegmented, type ToneSegmentedItem } from "../../ui";
import { animateAgentLayout, G2 } from "../agent/motionPresets";
import { StyledSelect } from "../workspace/StyledSelect";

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

  return (
    <View class="gap-5">
      <Text class="text-2xl font-semibold text-foreground">{t("settings.nav.appearance")}</Text>

      <View style={G2} class="rounded-[16px] bg-surface overflow-hidden">
        <View class="min-h-[52px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
          <Text class="text-sm font-medium text-foreground">{t("settings.appearance.label")}</Text>
          <ToneSegmented
            items={appearanceOptions()}
            value={appearanceMode}
            accessibilityLabel={t("settings.appearance.a11y")}
            onChange={(mode) => setAppearanceMode(mode)}
          />
        </View>
        <View class="min-h-[52px] px-4 py-3 flex-row items-center justify-between gap-4">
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
      </View>
    </View>
  );
}

export function DiagnosticsSettingsPane(): JSX.Element {
  const snapshotData = signal<DesktopSnapshot | null>(null);
  const diagPrefs = signal<DiagnosticsPreferences | null>(null);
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
      const [snap, prefs] = await Promise.all([
        nativeBridge.desktopSnapshot(activeServerId()),
        nativeBridge.diagnosticsPreferences().catch(() => null),
      ]);
      snapshotData.set(snap);
      if (prefs) diagPrefs.set(prefs);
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

  return (
    <View class="gap-5">
      <Text class="text-2xl font-semibold text-foreground">{t("settings.diag.title")}</Text>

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
        <If when={diagPrefs() !== null}>
          <View class="min-h-[48px] px-4 py-3 border-b border-border flex-row items-center justify-between gap-4">
            <Text class="text-sm font-medium text-foreground">{t("settings.diag.telemetry")}</Text>
            <Text class="text-xs text-ink-secondary">
              {diagPrefs()?.crashReportingEnabled
                ? t("settings.diag.crashReportingEnabled")
                : t("settings.diag.crashReportingDisabled")}
            </Text>
          </View>
        </If>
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
    </View>
  );
}

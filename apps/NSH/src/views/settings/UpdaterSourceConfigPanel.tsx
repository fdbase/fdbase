/**
 * UpdaterSourceConfigPanel — Collapsed-by-default ADR-0010 10% configuration disclosure
 * for optional custom desktop update source URL and Ed25519 verification public key.
 * Persists safely to `<data_dir>/updater-state.json` (`0600`) via `nativeBridge.updaterConfigSet`.
 *
 * Strictly adheres to NSH fine-grained reactivity (never destructures `props`, independent
 * `signal("")` per controlled input, conditional mount via `<If>`).
 */
import { type JSX, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { pushToast } from "../../lib/store";
import type { DesktopUpdaterStatus } from "../../lib/types";
import {
  G2,
  MOTION,
  resolveMotionStyle,
  ToneBadge,
  ToneButton,
  ToneIcon,
  ToneInput,
} from "../../ui";
import { animateAgentLayout } from "../agent/motionPresets";

export const DEFAULT_DESKTOP_MANIFEST_URL = "https://fdbase.com/releases/desktop-manifest.json";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * Pure URL validator for custom desktop update manifests (empty string is allowed = official default).
 * Enforces `https://` for all non-loopback hosts while permitting `http://` only on loopback.
 */
export function validateUpdaterManifestUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const match = /^(https?):\/\/([^/?#:]+)(?::\d+)?(?:[/?#].*)?$/i.exec(trimmed);
  if (!match) {
    return t("settings.updater.config.invalidUrl");
  }
  const scheme = match[1]?.toLowerCase() ?? "";
  const host = match[2]?.toLowerCase() ?? "";
  if (scheme === "http" && !LOOPBACK_HOSTS.has(host)) {
    return t("settings.updater.config.invalidUrl");
  }
  return null;
}

export interface UpdaterSourceConfigPanelProps {
  status: () => DesktopUpdaterStatus;
  disabled?: boolean;
  onUpdated: (next: DesktopUpdaterStatus) => void;
}

export function UpdaterSourceConfigPanel(props: UpdaterSourceConfigPanelProps): JSX.Element {
  const expanded = signal(false);
  const manifestUrlInput = signal("");
  const publicKeyInput = signal("");
  const saving = signal(false);
  const resetting = signal(false);
  const configError = signal<string | null>(null);

  const effectiveSource = () => {
    const snap = props.status();
    return (
      snap.effectiveSourceUrl?.trim() ||
      snap.customManifestUrl?.trim() ||
      snap.defaultSourceUrl?.trim() ||
      DEFAULT_DESKTOP_MANIFEST_URL
    );
  };

  const hasCustomOverride = () => {
    const snap = props.status();
    return Boolean(snap.customManifestUrl?.trim() || snap.customManifestPublicKey?.trim());
  };

  const handleToggle = () => {
    const nextOpen = !expanded();
    if (nextOpen) {
      const snap = props.status();
      manifestUrlInput.set(snap.customManifestUrl ?? "");
      publicKeyInput.set(snap.customManifestPublicKey ?? "");
      configError.set(null);
    }
    animateAgentLayout(150);
    expanded.set(nextOpen);
  };

  const handleSave = async () => {
    const urlVal = manifestUrlInput().trim();
    const keyVal = publicKeyInput().trim();
    const urlErr = validateUpdaterManifestUrl(urlVal);
    if (urlErr) {
      configError.set(urlErr);
      return;
    }
    saving.set(true);
    configError.set(null);
    try {
      const next = await nativeBridge.updaterConfigSet({
        manifestUrl: urlVal || null,
        manifestPublicKey: keyVal || null,
        resetToDefault: false,
      });
      animateAgentLayout(150);
      props.onUpdated(next);
      manifestUrlInput.set(next.customManifestUrl ?? "");
      publicKeyInput.set(next.customManifestPublicKey ?? "");
      pushToast({
        title: t("settings.updater.config.savedToast"),
        severity: "success",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      configError.set(msg);
    } finally {
      saving.set(false);
    }
  };

  const handleReset = async () => {
    resetting.set(true);
    configError.set(null);
    try {
      const next = await nativeBridge.updaterConfigSet({
        resetToDefault: true,
      });
      animateAgentLayout(150);
      props.onUpdated(next);
      manifestUrlInput.set("");
      publicKeyInput.set("");
      pushToast({
        title: t("settings.updater.config.resetToast"),
        severity: "neutral",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      configError.set(msg);
    } finally {
      resetting.set(false);
    }
  };

  return (
    <View class="border-t border-border">
      <Button
        testID="updater-config-toggle"
        accessibilityLabel={t("settings.updater.config.title")}
        style={resolveMotionStyle(MOTION.hover)}
        onPress={handleToggle}
        class="min-h-10 px-4 py-2.5 flex-row items-center justify-between gap-2 hover:bg-tint-field"
      >
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <ToneIcon name="sliders-horizontal" size={14} class="tint-ink-tertiary shrink-0" />
          <Text class="text-sm text-ink-secondary">{t("settings.updater.config.title")}</Text>
          <If when={hasCustomOverride()}>
            <View testID="updater-config-custom-badge">
              <ToneBadge label={t("settings.updater.config.customBadge")} tone="accent" />
            </View>
          </If>
        </View>
        <ToneIcon
          name={expanded() ? "chevron-up" : "chevron-down"}
          size={14}
          class="tint-ink-tertiary shrink-0"
        />
      </Button>

      <If when={expanded()}>
        <View
          testID="updater-config-panel"
          class="px-4 pb-3.5 pt-2.5 border-t border-border bg-background gap-3"
        >
          <View style={G2} class="rounded-[10px] bg-surface border border-border px-3 py-2 gap-0.5">
            <Text class="text-xs text-ink-tertiary">
              {t("settings.updater.config.effectiveSource")}
            </Text>
            <Text testID="updater-effective-source" class="text-xs font-mono text-foreground">
              {effectiveSource()}
            </Text>
          </View>

          <ToneInput
            testID="updater-config-url-input"
            label={t("settings.updater.config.manifestUrlLabel")}
            placeholder={DEFAULT_DESKTOP_MANIFEST_URL}
            value={manifestUrlInput()}
            subtleFocus
            onChange={(val) => {
              manifestUrlInput.set(val);
              if (configError()) configError.set(null);
            }}
          />

          <ToneInput
            testID="updater-config-pubkey-input"
            label={t("settings.updater.config.publicKeyLabel")}
            placeholder={t("settings.updater.config.publicKeyPlaceholder")}
            value={publicKeyInput()}
            multiline
            subtleFocus
            inputClass="font-mono text-xs min-h-[52px]"
            onChange={(val) => {
              publicKeyInput.set(val);
              if (configError()) configError.set(null);
            }}
          />

          <Text class="text-xs text-ink-tertiary">{t("settings.updater.config.hint")}</Text>

          <If when={Boolean(configError())}>
            <Text testID="updater-config-error" class="text-sm text-destructive">
              {configError() ?? ""}
            </Text>
          </If>

          <View class="flex-row items-center justify-between gap-2 pt-0.5 flex-wrap">
            <ToneButton
              variant="ghost"
              size="sm"
              label={t("settings.updater.config.resetBtn")}
              busy={resetting()}
              disabled={saving() || Boolean(props.disabled)}
              testID="updater-config-reset-btn"
              onPress={() => void handleReset()}
            />
            <ToneButton
              variant="primary"
              size="sm"
              label={t("settings.updater.config.saveBtn")}
              busy={saving()}
              disabled={resetting() || Boolean(props.disabled)}
              testID="updater-config-save-btn"
              onPress={() => void handleSave()}
            />
          </View>
        </View>
      </If>
    </View>
  );
}

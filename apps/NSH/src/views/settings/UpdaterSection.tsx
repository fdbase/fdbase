/**
 * UpdaterSection — In-app incremental updater panel (ROADMAP §7 P2-2).
 * Connects to `fdbase-nshm/src/updater.rs` via `nativeBridge` (`updaterStatus`,
 * `updaterCheck`, `updaterDownloadAndVerify`, `updaterTriggerRestart`) and listens
 * to live `updater_state` EdgeEvents.
 */
import { cleanup, type JSX, signal, Text, View } from "nsh";
import { Application } from "nsh/desktop";
import { type LocaleId, resolvedLocale, t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { activeServerId, pushToast, subscribeEdgeEvent } from "../../lib/store";
import type {
  DesktopUpdaterPhase,
  DesktopUpdaterStatus,
  UpdaterRestartResult,
} from "../../lib/types";
import { ToneBadge, type ToneBadgeTone, ToneButton } from "../../ui";
import { animateAgentLayout, G2 } from "../agent/motionPresets";
import { SettingsGroupCard, SettingsRowIconBadge } from "./SettingsPrimitives";
import {
  DEFAULT_DESKTOP_MANIFEST_URL,
  UpdaterSourceConfigPanel,
} from "./UpdaterSourceConfigPanel";

export type SignatureVerifyState = "idle" | "pending" | "verified" | "failed";

export interface UpdaterSectionProps {
  highlighted?: boolean;
}

const EN_SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * Formats an RFC3339 / ISO-8601 timestamp into localized human-friendly relative or local time.
 * Never returns raw UTC ISO strings (no `T`, `+00:00`, `Z`, or microseconds).
 */
export function formatUpdaterTimestamp(
  raw: string | null | undefined,
  locale: LocaleId,
  now: Date = new Date(),
): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  // Normalize microsecond/nanosecond fractional digits (e.g. `.823783+00:00`) to 3ms digits for JS Date.
  const normalized = trimmed.replace(/(\.\d{3})\d+/, "$1");
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return "";

  const isEn = locale === "en";
  const diffMs = now.getTime() - date.getTime();
  const hhmm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;

  if (diffMs >= -60_000 && diffMs < 60_000) {
    return isEn ? "Just now" : "刚刚";
  }
  if (diffMs >= 60_000 && diffMs < 3_600_000) {
    const mins = Math.floor(diffMs / 60_000);
    return isEn ? `${mins}m ago` : `${mins} 分钟前`;
  }

  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) {
    return isEn ? `Today ${hhmm}` : `今天 ${hhmm}`;
  }

  const year = date.getFullYear();
  const monthIdx = date.getMonth();
  const day = date.getDate();
  if (isEn) {
    const monthName = EN_SHORT_MONTHS[monthIdx] ?? "Jan";
    return `${monthName} ${day}, ${year} ${hhmm}`;
  }
  return `${year}-${pad2(monthIdx + 1)}-${pad2(day)} ${hhmm}`;
}

export function resolveUpdaterProgressPct(phase: DesktopUpdaterPhase): number {
  switch (phase) {
    case "downloading":
      return 60;
    case "verified":
      return 95;
    case "ready_to_restart":
      return 100;
    default:
      return 0;
  }
}

export function formatSha256Prefix(sha?: string | null): string {
  const clean = (sha ?? "").trim();
  if (!clean) return "—";
  return clean.length > 14 ? `${clean.slice(0, 12)}…` : clean;
}

export function resolveSignatureVerificationState(
  status: DesktopUpdaterStatus,
): SignatureVerifyState {
  if (status.phase === "error") return "failed";
  if (
    (status.phase === "verified" || status.phase === "ready_to_restart") &&
    Boolean(status.verifiedSha256)
  ) {
    return "verified";
  }
  if (status.updateAvailable || status.phase === "available" || status.phase === "downloading") {
    return "pending";
  }
  return "idle";
}

function defaultUpdaterStatus(): DesktopUpdaterStatus {
  return {
    phase: "idle",
    currentVersion: "1.0.0",
    latestVersion: null,
    updateAvailable: false,
    channel: "stable",
    notesMd: "",
    publishedAt: null,
    artifactUrl: null,
    expectedSha256: null,
    downloadedPath: null,
    verifiedSha256: null,
    lastCheckedAt: null,
    error: null,
    sourceUrl: null,
    serverVersion: null,
    serverUpdateAvailable: false,
    message: null,
    defaultSourceUrl: DEFAULT_DESKTOP_MANIFEST_URL,
    customManifestUrl: null,
    customManifestPublicKey: null,
    effectiveSourceUrl: DEFAULT_DESKTOP_MANIFEST_URL,
    hasPublicKey: false,
  };
}

export function UpdaterSection(props: UpdaterSectionProps): JSX.Element {
  const status = signal<DesktopUpdaterStatus>(defaultUpdaterStatus());
  const checking = signal(false);
  const downloading = signal(false);
  const restarting = signal(false);
  const restartResult = signal<UpdaterRestartResult | null>(null);
  const localError = signal<string | null>(null);

  const loadInitialStatus = async () => {
    try {
      const snap = await nativeBridge.updaterStatus();
      status.set(snap);
    } catch {
      // Keep default idle state if native bridge not initialized yet
    }
  };

  void loadInitialStatus();

  const unsub = subscribeEdgeEvent("updater_state", (ev) => {
    const payload = ev.payload as Partial<DesktopUpdaterStatus> | undefined;
    if (payload && typeof payload.phase === "string") {
      animateAgentLayout(150);
      status.update((prev) => ({ ...prev, ...payload }));
    }
  });
  cleanup(unsub);

  const handleCheckUpdates = async () => {
    checking.set(true);
    localError.set(null);
    restartResult.set(null);
    status.update((prev) => ({ ...prev, phase: "checking", error: null }));
    try {
      const next = await nativeBridge.updaterCheck({
        serverId: activeServerId() || undefined,
      });
      animateAgentLayout(160);
      status.set(next);
      if (next.phase === "up_to_date" && Boolean(next.latestVersion)) {
        pushToast({
          title: t("settings.updater.upToDateToast"),
          severity: "success",
        });
      } else if (next.phase === "not_published") {
        pushToast({
          title: t("settings.updater.notPublishedToast"),
          severity: "neutral",
        });
      } else if (next.phase === "unconfigured") {
        pushToast({
          title: t("settings.updater.unconfiguredToast"),
          severity: "warning",
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      localError.set(msg);
      status.update((prev) => ({ ...prev, phase: "error", error: msg }));
    } finally {
      checking.set(false);
    }
  };

  const handleDownloadAndVerify = async () => {
    const snap = status();
    downloading.set(true);
    localError.set(null);
    status.update((prev) => ({ ...prev, phase: "downloading", error: null }));
    try {
      const next = await nativeBridge.updaterDownloadAndVerify({
        serverId: activeServerId() || undefined,
        version: snap.latestVersion ?? undefined,
        artifactUrl: snap.artifactUrl ?? undefined,
        expectedSha256: snap.expectedSha256 ?? undefined,
      });
      animateAgentLayout(160);
      status.set(next);
      pushToast({
        title: t("settings.updater.verifiedToast"),
        severity: "success",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      localError.set(msg);
      status.update((prev) => ({ ...prev, phase: "error", error: msg }));
    } finally {
      downloading.set(false);
    }
  };

  const handleTriggerRestart = async () => {
    restarting.set(true);
    localError.set(null);
    try {
      const res = await nativeBridge.updaterTriggerRestart({ dryRun: false });
      animateAgentLayout(160);
      restartResult.set(res);
      pushToast({
        title: t("settings.updater.restartingToast", { version: res.targetVersion }),
        severity: "success",
      });
      if (res.scheduled && !res.dryRun && Boolean(res.helperScriptPath)) {
        setTimeout(() => {
          try {
            Application.quit();
          } catch {
            // Ignore outside standalone desktop runtime
          }
        }, 350);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      localError.set(msg);
      status.update((prev) => ({ ...prev, phase: "error", error: msg }));
    } finally {
      restarting.set(false);
    }
  };

  const phaseBadge = (): { label: string; tone: ToneBadgeTone } => {
    const p = status().phase;
    if (p === "checking") {
      return { label: t("settings.updater.phase.checking"), tone: "neutral" };
    }
    if (p === "not_published") {
      return { label: t("settings.updater.phase.notPublished"), tone: "neutral" };
    }
    if (p === "unconfigured") {
      return { label: t("settings.updater.phase.unconfigured"), tone: "warning" };
    }
    if (p === "up_to_date") {
      return { label: t("settings.updater.phase.upToDate"), tone: "success" };
    }
    if (p === "available") {
      return { label: t("settings.updater.phase.available"), tone: "accent" };
    }
    if (p === "downloading") {
      return { label: t("settings.updater.phase.downloading"), tone: "warning" };
    }
    if (p === "verified" || p === "ready_to_restart") {
      return { label: t("settings.updater.phase.readyToRestart"), tone: "success" };
    }
    if (p === "error") {
      return { label: t("settings.updater.phase.error"), tone: "danger" };
    }
    return { label: t("settings.updater.phase.idle"), tone: "neutral" };
  };

  const verifyBadge = (): { label: string; tone: ToneBadgeTone } => {
    const state = resolveSignatureVerificationState(status());
    if (state === "verified") {
      return { label: t("settings.updater.verify.verified"), tone: "success" };
    }
    if (state === "failed") {
      return { label: t("settings.updater.verify.failed"), tone: "danger" };
    }
    if (state === "pending") {
      return { label: t("settings.updater.verify.pending"), tone: "warning" };
    }
    return { label: t("settings.updater.verify.idle"), tone: "neutral" };
  };

  const showReleaseCard = () => {
    const p = status().phase;
    return (
      status().updateAvailable ||
      p === "available" ||
      p === "downloading" ||
      p === "verified" ||
      p === "ready_to_restart"
    );
  };

  const formattedLastChecked = () =>
    formatUpdaterTimestamp(status().lastCheckedAt, resolvedLocale());
  const formattedPublishedAt = () =>
    formatUpdaterTimestamp(status().publishedAt, resolvedLocale());
  const progressPct = () => resolveUpdaterProgressPct(status().phase);
  const effectiveError = () => localError() || status().error;
  const showPhaseBadge = () => status().phase !== "idle";
  const showNotPublishedNotice = () => status().phase === "not_published";
  const showUnconfiguredNotice = () => status().phase === "unconfigured";
  const showServerUpdateHint = () =>
    Boolean(status().serverUpdateAvailable && status().serverVersion) && !showReleaseCard();

  return (
    <SettingsGroupCard testID="updater-section" highlighted={props.highlighted}>
      {/* Software updates header row — aligned with GeneralSettingsPane */}
      <View class="min-h-[52px] px-4 py-3 flex-row items-center justify-between gap-3">
        <View class="flex-row items-center gap-2.5 flex-1 min-w-0">
          <SettingsRowIconBadge name="refresh-cw" />
          <View class="flex-1 min-w-0 gap-0.5">
            <View class="flex-row items-center gap-2 flex-wrap">
              <Text class="text-base text-foreground">
                {t("settings.updater.title")}
              </Text>
              <Text
                testID="updater-current-version"
                class="text-xs font-mono tabular-nums text-ink-secondary"
              >
                {`FDBase v${status().currentVersion}`}
              </Text>
              <If when={showPhaseBadge()}>
                <View testID="updater-phase-badge">
                  <ToneBadge label={phaseBadge().label} tone={phaseBadge().tone} />
                </View>
              </If>
            </View>
            <If when={Boolean(formattedLastChecked())}>
              <Text
                testID="updater-last-checked"
                class="text-xs text-ink-tertiary tabular-nums"
              >
                {t("settings.updater.lastChecked", { time: formattedLastChecked() })}
              </Text>
            </If>
          </View>
        </View>
        <ToneButton
          variant="secondary"
          size="sm"
          label={t("settings.updater.checkBtn")}
          busy={checking()}
          disabled={downloading() || restarting()}
          testID="updater-check-btn"
          onPress={() => void handleCheckUpdates()}
        />
      </View>

      {/* Calm notice when official desktop channel manifest returns 404 (not yet published) */}
      <If when={showNotPublishedNotice()}>
        <View
          testID="updater-not-published-notice"
          class="px-4 py-3 border-t border-border bg-background gap-1"
        >
          <Text class="text-sm text-ink-secondary">
            {t("settings.updater.notPublishedNotice")}
          </Text>
        </View>
      </If>

      {/* Honest unconfigured state notice (never faked as green UpToDate) */}
      <If when={showUnconfiguredNotice()}>
        <View
          testID="updater-unconfigured-notice"
          class="px-4 py-3 border-t border-border bg-background gap-1"
        >
          <Text class="text-sm text-ink-secondary">
            {status().message?.trim() || t("settings.updater.unconfiguredNotice")}
          </Text>
        </View>
      </If>

      {/* Optional decoupled server update hint */}
      <If when={showServerUpdateHint()}>
        <View class="px-4 py-2.5 border-t border-border bg-background">
          <Text class="text-sm text-ink-secondary">
            {t("settings.updater.serverUpdateHint", {
              version: status().serverVersion ?? "",
            })}
          </Text>
        </View>
      </If>

      {/* Available / Downloading / Verified / Ready-to-restart release card */}
      <If when={showReleaseCard()}>
        <View testID="updater-release-card" class="px-4 py-3.5 border-t border-border gap-3">
          <View class="flex-row items-center justify-between gap-2 flex-wrap">
            <View class="flex-row items-center gap-2">
              <Text class="text-base font-semibold text-foreground">
                {t("settings.updater.newRelease")}
              </Text>
              <Text
                testID="updater-latest-version"
                class="text-sm font-mono tabular-nums font-semibold text-foreground"
              >
                {status().latestVersion ? `v${status().latestVersion}` : "—"}
              </Text>
            </View>
            <View testID="updater-verify-status">
              <ToneBadge label={verifyBadge().label} tone={verifyBadge().tone} />
            </View>
          </View>

          <If when={Boolean(status().notesMd.trim())}>
            <View style={G2} class="rounded-[10px] bg-background border border-border px-3 py-2.5">
              <Text testID="updater-notes" class="text-sm text-ink-secondary">
                {status().notesMd.trim()}
              </Text>
            </View>
          </If>

          <View class="flex-row items-center justify-between gap-2 flex-wrap">
            <Text class="text-xs text-ink-tertiary font-mono tabular-nums">
              {`SHA-256: ${formatSha256Prefix(status().verifiedSha256 || status().expectedSha256)}`}
            </Text>
            <If when={Boolean(formattedPublishedAt())}>
              <Text
                testID="updater-published-at"
                class="text-xs text-ink-tertiary tabular-nums"
              >
                {t("settings.updater.publishedAt", { time: formattedPublishedAt() })}
              </Text>
            </If>
          </View>

          {/* Download & verification progress indicator */}
          <If when={progressPct() > 0}>
            <View testID="updater-progress" class="gap-1.5">
              <View class="flex-row items-center justify-between">
                <Text class="text-sm text-ink-secondary">
                  {status().phase === "downloading"
                    ? t("settings.updater.progressDownloading")
                    : t("settings.updater.progressStaged")}
                </Text>
                <Text class="text-sm font-mono tabular-nums text-foreground">
                  {`${progressPct()}%`}
                </Text>
              </View>
              <View class="h-1.5 rounded-full bg-border overflow-hidden">
                <View
                  style={{ width: `${progressPct()}%` }}
                  class="h-full rounded-full bg-primary"
                />
              </View>
            </View>
          </If>

          {/* Action buttons */}
          <View class="flex-row items-center justify-end gap-2 pt-0.5">
            <If when={status().phase === "available"}>
              <ToneButton
                variant="primary"
                size="sm"
                label={t("settings.updater.downloadBtn")}
                busy={downloading()}
                testID="updater-download-btn"
                onPress={() => void handleDownloadAndVerify()}
              />
            </If>
            <If when={status().phase === "ready_to_restart" || status().phase === "verified"}>
              <ToneButton
                variant="primary"
                size="sm"
                label={t("settings.updater.restartBtn")}
                busy={restarting()}
                testID="updater-restart-btn"
                onPress={() => void handleTriggerRestart()}
              />
            </If>
          </View>

          <If when={Boolean(restartResult())}>
            <View testID="updater-restart-scheduled" class="pt-1">
              <Text class="text-sm text-ink-secondary">
                {t("settings.updater.restartScheduled", {
                  version: restartResult()?.targetVersion ?? "",
                })}
              </Text>
            </View>
          </If>
        </View>
      </If>

      {/* Error + Auto-rollback guarantee */}
      <If when={Boolean(effectiveError())}>
        <View
          testID="updater-error-banner"
          class="px-4 py-3 border-t border-border bg-background gap-1"
        >
          <Text class="text-base font-medium text-destructive">{effectiveError() ?? ""}</Text>
          <Text class="text-sm text-ink-secondary">{t("settings.updater.rollbackNotice")}</Text>
        </View>
      </If>

      {/* ADR-0010 10% Configuration Layer: collapsed by default */}
      <UpdaterSourceConfigPanel
        status={() => status()}
        disabled={checking() || downloading() || restarting()}
        onUpdated={(next) => {
          localError.set(null);
          restartResult.set(null);
          status.set(next);
        }}
      />
    </SettingsGroupCard>
  );
}

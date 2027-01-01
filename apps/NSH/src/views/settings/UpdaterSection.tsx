/**
 * UpdaterSection — In-app incremental updater panel (ROADMAP §7 P2-2).
 * Connects to `fdbase-nshm/src/updater.rs` via `nativeBridge` (`updaterStatus`,
 * `updaterCheck`, `updaterDownloadAndVerify`, `updaterTriggerRestart`) and listens
 * to live `updater_state` EdgeEvents.
 */
import { cleanup, type JSX, signal, Text, View } from "nsh";
import { resolvedLocale } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { activeServerId, pushToast, subscribeEdgeEvent } from "../../lib/store";
import type {
  DesktopUpdaterPhase,
  DesktopUpdaterStatus,
  UpdaterRestartResult,
} from "../../lib/types";
import { ToneBadge, type ToneBadgeTone, ToneButton } from "../../ui";
import { animateAgentLayout, G2 } from "../agent/motionPresets";

export type SignatureVerifyState = "idle" | "pending" | "verified" | "failed";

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
    currentVersion: "0.0.0",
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
  };
}

export function UpdaterSection(): JSX.Element {
  const isEn = () => resolvedLocale() === "en";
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
      if (next.phase === "up_to_date") {
        pushToast({
          title: isEn() ? "You are up to date" : "当前已是最新版本",
          severity: "success",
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
        title: isEn()
          ? "Update verified and ready to restart"
          : "更新包验签通过，可一键重启更新",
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
        title: isEn()
          ? `Restarting to apply v${res.targetVersion}`
          : `正在应用 v${res.targetVersion} 并重启…`,
        severity: "success",
      });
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
      return { label: isEn() ? "Checking…" : "检查中…", tone: "neutral" };
    }
    if (p === "up_to_date") {
      return { label: isEn() ? "Up to date" : "已是最新", tone: "success" };
    }
    if (p === "available") {
      return { label: isEn() ? "Update available" : "发现新版本", tone: "accent" };
    }
    if (p === "downloading") {
      return { label: isEn() ? "Downloading…" : "下载与验签中…", tone: "warning" };
    }
    if (p === "verified" || p === "ready_to_restart") {
      return { label: isEn() ? "Ready to restart" : "就绪待重启", tone: "success" };
    }
    if (p === "error") {
      return { label: isEn() ? "Rolled back" : "失败已回滚", tone: "danger" };
    }
    return { label: isEn() ? "Idle" : "未检查", tone: "neutral" };
  };

  const verifyBadge = (): { label: string; tone: ToneBadgeTone } => {
    const state = resolveSignatureVerificationState(status());
    if (state === "verified") {
      return {
        label: isEn()
          ? "Ed25519 Signed · SHA-256 Verified"
          : "Ed25519 验签通过 · SHA-256 已校验",
        tone: "success",
      };
    }
    if (state === "failed") {
      return {
        label: isEn()
          ? "Verification Failed · Auto-Rollback Protected"
          : "验签校验失败 · 自动回滚保护",
        tone: "danger",
      };
    }
    if (state === "pending") {
      return {
        label: isEn()
          ? "Ed25519 Release · Pending Verification"
          : "Ed25519 签名发布 · 待下载校验",
        tone: "warning",
      };
    }
    return {
      label: isEn() ? "Ed25519 Verification Ready" : "Ed25519 验签就绪",
      tone: "neutral",
    };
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

  const progressPct = () => resolveUpdaterProgressPct(status().phase);
  const effectiveError = () => localError() || status().error;

  return (
    <View testID="updater-section" class="gap-2.5">
      <View class="flex-row items-center justify-between px-1">
        <Text class="text-sm font-semibold text-foreground">
          {isEn() ? "In-App Incremental Updates" : "应用内自动增量更新"}
        </Text>
        <View testID="updater-phase-badge">
          <ToneBadge label={phaseBadge().label} tone={phaseBadge().tone} />
        </View>
      </View>

      <View style={G2} class="rounded-[16px] bg-surface overflow-hidden">
        {/* Current version + check button */}
        <View class="min-h-[52px] px-4 py-3 flex-row items-center justify-between gap-3">
          <View class="flex-1 min-w-0 gap-0.5">
            <View class="flex-row items-center gap-2">
              <Text class="text-sm font-medium text-foreground">
                {isEn() ? "Current Version" : "当前版本"}
              </Text>
              <Text
                testID="updater-current-version"
                class="text-xs font-mono tabular-nums text-ink-secondary"
              >
                {`v${status().currentVersion}`}
              </Text>
              <If when={Boolean(status().channel)}>
                <ToneBadge label={status().channel ?? "stable"} tone="neutral" />
              </If>
            </View>
            <If when={Boolean(status().lastCheckedAt)}>
              <Text class="text-xs text-ink-tertiary tabular-nums">
                {isEn()
                  ? `Last checked: ${status().lastCheckedAt}`
                  : `上次检查：${status().lastCheckedAt}`}
              </Text>
            </If>
          </View>
          <ToneButton
            variant="secondary"
            size="sm"
            label={isEn() ? "Check for Updates" : "检查更新"}
            busy={checking()}
            disabled={downloading() || restarting()}
            testID="updater-check-btn"
            onPress={() => void handleCheckUpdates()}
          />
        </View>

        {/* Up-to-date notice */}
        <If when={status().phase === "up_to_date"}>
          <View
            testID="updater-uptodate-note"
            class="px-4 py-2.5 border-t border-border flex-row items-center justify-between"
          >
            <Text class="text-xs text-ink-secondary">
              {isEn()
                ? "FDBase Desktop is already running the latest signed release."
                : "当前已运行最新签名版本，无需更新。"}
            </Text>
          </View>
        </If>

        {/* Available / Downloading / Verified / Ready-to-restart release card */}
        <If when={showReleaseCard()}>
          <View testID="updater-release-card" class="px-4 py-3.5 border-t border-border gap-3">
            <View class="flex-row items-center justify-between gap-2">
              <View class="flex-row items-center gap-2">
                <Text class="text-sm font-semibold text-foreground">
                  {isEn() ? "New Release" : "可用新版本"}
                </Text>
                <Text
                  testID="updater-latest-version"
                  class="text-xs font-mono tabular-nums font-semibold text-foreground"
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
                <Text testID="updater-notes" class="text-xs text-ink-secondary">
                  {status().notesMd.trim()}
                </Text>
              </View>
            </If>

            <View class="flex-row items-center justify-between gap-2">
              <Text class="text-xs text-ink-tertiary font-mono tabular-nums">
                {`SHA-256: ${formatSha256Prefix(status().verifiedSha256 || status().expectedSha256)}`}
              </Text>
              <If when={Boolean(status().publishedAt)}>
                <Text class="text-xs text-ink-tertiary tabular-nums">
                  {status().publishedAt ?? ""}
                </Text>
              </If>
            </View>

            {/* Download & verification progress indicator */}
            <If when={progressPct() > 0}>
              <View testID="updater-progress" class="gap-1.5">
                <View class="flex-row items-center justify-between">
                  <Text class="text-xs text-ink-secondary">
                    {status().phase === "downloading"
                      ? isEn()
                        ? "Downloading incremental package & verifying SHA-256…"
                        : "正在下载增量更新包并执行 SHA-256 / Ed25519 校验…"
                      : isEn()
                        ? "Verified package staged locally"
                        : "已完成完整性校验并暂存至本地"}
                  </Text>
                  <Text class="text-xs font-mono tabular-nums text-foreground">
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
                  label={isEn() ? "Download & Verify" : "下载并校验更新"}
                  busy={downloading()}
                  testID="updater-download-btn"
                  onPress={() => void handleDownloadAndVerify()}
                />
              </If>
              <If when={status().phase === "ready_to_restart" || status().phase === "verified"}>
                <ToneButton
                  variant="primary"
                  size="sm"
                  label={isEn() ? "Update & Restart Now" : "一键更新并重启"}
                  busy={restarting()}
                  testID="updater-restart-btn"
                  onPress={() => void handleTriggerRestart()}
                />
              </If>
            </View>

            <If when={Boolean(restartResult())}>
              <View testID="updater-restart-scheduled" class="pt-1">
                <Text class="text-xs text-ink-secondary">
                  {isEn()
                    ? `Restart handoff scheduled for v${restartResult()?.targetVersion ?? ""}.`
                    : `已写入更新交接标记，即将切换至 v${restartResult()?.targetVersion ?? ""} 并重启。`}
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
            <Text class="text-xs font-medium text-destructive">{effectiveError() ?? ""}</Text>
            <Text class="text-xs text-ink-secondary">
              {isEn()
                ? "Automatic rollback protection kept your current installation intact. You can safely retry."
                : "更新失败已自动回滚保护，当前版本与数据不受影响，可安全重试。"}
            </Text>
          </View>
        </If>
      </View>
    </View>
  );
}

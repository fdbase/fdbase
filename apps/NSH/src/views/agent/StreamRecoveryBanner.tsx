/**
 * StreamRecoveryBanner — SSE disconnect/reconnect micro-banner & actionable inline
 * recovery bar for 429 rate-limits, auth failures, quota exhaustion, and missing models (ZC-29).
 * - Never appends error strings into `message.content`; preserves partial replies intact.
 * - Long diagnostic payloads open in a `ToneDialog` with `<ToneCopyButton />` (never bloats stream).
 */
import { cleanup, effect, type JSX, signal, Text, View } from "nsh";
import { t } from "../../lib/i18n";
import { windowActive } from "../../lib/store";
import { ToneButton, ToneCopyButton, ToneDialog, ToneIcon } from "../../ui";
import { G2 } from "./motionPresets";
import type { StreamRecoveryErrorInfo } from "./zcodeChatModel";

export interface StreamRecoveryBannerProps {
  connectionState?: "connected" | "reconnecting" | "offline";
  reconnectAttempt?: number;
  error?: StreamRecoveryErrorInfo | null;
  hasBackupModel?: boolean;
  onRetryNow?: () => void;
  onRetryTurn?: () => void;
  onContinuePartial?: () => void;
  onSwitchModel?: () => void;
  onOpenProviders?: () => void;
  onDismiss?: () => void;
  testID?: string;
}

export function StreamRecoveryBanner(props: StreamRecoveryBannerProps): JSX.Element {
  const detailsOpen = signal(false);
  const countdown = signal<number>(0);

  let timer: ReturnType<typeof setInterval> | null = null;
  const stopTimer = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  effect(() => {
    const err = props.error;
    const secs = err?.kind === "rate_limited" ? (err.retryAfterSecs ?? 0) : 0;
    countdown.set(secs);
    stopTimer();
    if (secs > 0 && windowActive()) {
      timer = setInterval(() => {
        const cur = countdown();
        if (cur <= 1) {
          countdown.set(0);
          stopTimer();
        } else {
          countdown.set(cur - 1);
        }
      }, 1000);
    }
  });

  cleanup(() => {
    stopTimer();
  });

  const showReconnectBar = () =>
    props.connectionState === "reconnecting" || props.connectionState === "offline";

  const errorHeadline = () => {
    const err = props.error;
    if (!err) return "";
    if (err.kind === "rate_limited") {
      if (countdown() > 0) {
        return t("agent.recovery.rateLimitedCountdown", { secs: countdown() });
      }
      return t("agent.recovery.rateLimited");
    }
    if (err.kind === "auth_failed") return t("agent.recovery.authError");
    if (err.kind === "quota_exhausted") return t("agent.recovery.quotaExceeded");
    if (err.kind === "network") return t("agent.stream.disconnected");
    return err.message;
  };

  const diagnosticText = () => {
    const err = props.error;
    if (!err) return "";
    return JSON.stringify(
      {
        kind: err.kind,
        code: err.code ?? null,
        httpStatus: err.httpStatus ?? null,
        providerId: err.providerId ?? null,
        traceId: err.traceId ?? null,
        message: err.message,
        detail: err.rawDetail ?? null,
      },
      null,
      2,
    );
  };

  return (
    <View testID={props.testID ?? "agent-stream-recovery"} class="w-full gap-2">
      {/* SSE Disconnect / Reconnecting micro-banner */}
      <If when={showReconnectBar()}>
        <View
          testID="stream-reconnect-banner"
          style={G2}
          class="w-full rounded-md bg-panel border border-outline px-3 py-2 flex-row items-center justify-between gap-2 flex-wrap"
        >
          <View class="flex-row items-center gap-2 flex-1 min-w-0">
            <ToneIcon name="alert-circle" size={14} class="tint-warning shrink-0" />
            <Text class="text-base font-medium text-foreground truncate">
              {props.connectionState === "reconnecting"
                ? t("agent.stream.reconnecting", { attempt: Math.max(1, props.reconnectAttempt ?? 1) })
                : t("agent.stream.disconnected")}
            </Text>
          </View>
          <If when={Boolean(props.onRetryNow)}>
            <ToneButton
              variant="secondary"
              size="sm"
              label={t("agent.stream.retryNow")}
              testID="stream-reconnect-now-btn"
              onPress={() => props.onRetryNow?.()}
            />
          </If>
        </View>
      </If>

      {/* Actionable 429 / Auth / Quota / Interrupted Partial Recovery Banner */}
      <If when={Boolean(props.error)}>
        <View
          testID="stream-error-recovery-banner"
          style={G2}
          class="w-full rounded-md bg-destructive/8 border border-destructive/25 px-3 py-2.5 gap-2"
        >
          <View class="flex-row items-center justify-between gap-2 flex-wrap">
            <View class="flex-row items-center gap-2 flex-1 min-w-0">
              <ToneIcon name="alert-circle" size={14} class="tint-destructive shrink-0" />
              <Text class="text-base font-medium text-foreground tabular-nums">
                {errorHeadline()}
              </Text>
              <If when={Boolean(props.error?.partialPreserved)}>
                <Text class="text-sm text-ink-secondary">
                  {t("agent.stream.partialPreserved")}
                </Text>
              </If>
            </View>

            <View class="flex-row items-center gap-1.5 flex-wrap">
              <If when={Boolean(props.error?.partialPreserved && props.onContinuePartial)}>
                <ToneButton
                  variant="secondary"
                  size="sm"
                  label={t("agent.recovery.retryAction")}
                  testID="stream-recovery-continue-btn"
                  onPress={() => props.onContinuePartial?.()}
                />
              </If>

              <If when={Boolean(props.onRetryTurn && !props.error?.partialPreserved)}>
                <ToneButton
                  variant="secondary"
                  size="sm"
                  label={t("agent.recovery.retryAction")}
                  disabled={countdown() > 0}
                  testID="stream-recovery-retry-btn"
                  onPress={() => props.onRetryTurn?.()}
                />
              </If>

              <If
                when={
                  Boolean(props.onSwitchModel) &&
                  (props.error?.kind === "rate_limited" ||
                    props.error?.kind === "quota_exhausted" ||
                    props.error?.kind === "model_not_found")
                }
              >
                <ToneButton
                  variant="secondary"
                  size="sm"
                  label={t("agent.recovery.switchModelAction")}
                  testID="stream-recovery-switch-model-btn"
                  onPress={() => props.onSwitchModel?.()}
                />
              </If>

              <If
                when={
                  Boolean(props.onOpenProviders) &&
                  (props.error?.kind === "auth_failed" ||
                    props.error?.kind === "quota_exhausted" ||
                    props.error?.kind === "model_not_found")
                }
              >
                <ToneButton
                  variant="primary"
                  size="sm"
                  label={t("agent.recovery.openProvidersAction")}
                  testID="stream-recovery-open-providers-btn"
                  onPress={() => props.onOpenProviders?.()}
                />
              </If>

              <If when={Boolean(props.error?.rawDetail)}>
                <ToneButton
                  variant="ghost"
                  size="sm"
                  label={t("settings.diag.viewSnapshot")}
                  testID="stream-recovery-details-btn"
                  onPress={() => detailsOpen.set(true)}
                />
              </If>

              <If when={Boolean(props.onDismiss)}>
                <ToneButton
                  variant="ghost"
                  size="sm"
                  label={t("common.close")}
                  testID="stream-recovery-dismiss-btn"
                  onPress={() => props.onDismiss?.()}
                />
              </If>
            </View>
          </View>
        </View>
      </If>

      <ToneDialog
        open={detailsOpen()}
        title={t("settings.diag.snapshot")}
        onClose={() => detailsOpen.set(false)}
        footer={
          <>
            <ToneCopyButton
              text={diagnosticText}
              label={t("settings.providers.copyDiagnostics")}
              copiedLabel={t("settings.diag.copied")}
              testID="stream-recovery-copy-diag"
            />
            <ToneButton
              variant="primary"
              label={t("common.close")}
              onPress={() => detailsOpen.set(false)}
            />
          </>
        }
      >
        <View style={G2} class="rounded-md bg-code-bg p-3">
          <Text class="text-xs font-mono text-foreground">{diagnosticText()}</Text>
        </View>
      </ToneDialog>
    </View>
  );
}

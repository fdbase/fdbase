/**
 * BotsRecoveryBanner — ZC-29 SSE reconnect strip, interrupted partial continuation strip,
 * and 429 / Auth / Quota inline actionable recovery banner for `BotsStreamPane`.
 * Adheres strictly to Tone UI: solid paper surface, zero `transition-all`, zero `text-[11px]`,
 * `tabular-nums` countdown, and long raw diagnostics inside `ToneDialog` with `ToneCopyButton`.
 */
import { cleanup, effect, type JSX, signal, Text, View } from "nsh";
import { t } from "../../lib/i18n";
import {
  ToneButton,
  ToneCopyButton,
  ToneDialog,
  ToneIcon,
} from "../../ui";
import type { BotsStreamErrorState } from "./botsHelpers";

export interface SseReconnectBannerProps {
  status: "connected" | "reconnecting" | "offline";
  attempt: number;
  hasPartialContent: boolean;
  onReconnectNow: () => void;
}

export function BotsSseReconnectBanner(props: SseReconnectBannerProps): JSX.Element {
  return (
    <If when={props.status !== "connected"}>
      <View
        testID="bots-sse-reconnect-banner"
        class="w-full max-w-[780px] self-center px-5 pt-2"
      >
        <View class="rounded-lg bg-surface border border-outline px-3 py-2 flex-row flex-wrap items-center justify-between gap-2">
          <View class="flex-row items-center gap-2 min-w-0 flex-1">
            <View class="w-2 h-2 rounded-full bg-warning shrink-0" />
            <Text class="text-xs font-medium text-foreground">
              {props.status === "reconnecting"
                ? t("agent.stream.reconnecting", { attempt: String(Math.max(1, props.attempt)) })
                : t("agent.stream.disconnected")}
            </Text>
            <If when={props.hasPartialContent}>
              <Text class="text-xs text-ink-secondary">
                {t("agent.stream.partialPreserved")}
              </Text>
            </If>
          </View>
          <ToneButton
            size="sm"
            variant="secondary"
            label={t("agent.stream.retryNow")}
            testID="bots-sse-retry-btn"
            onPress={props.onReconnectNow}
          />
        </View>
      </View>
    </If>
  );
}

export interface BotsPartialInterruptedBannerProps {
  visible: boolean;
  onContinue: () => void;
  onRegenerate: () => void;
  onDismiss: () => void;
}

export function BotsPartialInterruptedBanner(
  props: BotsPartialInterruptedBannerProps,
): JSX.Element {
  return (
    <If when={props.visible}>
      <View
        testID="bots-partial-interrupted-banner"
        class="w-full max-w-[780px] self-center px-5 pb-2"
      >
        <View class="rounded-lg bg-surface border border-border px-3 py-2 flex-row flex-wrap items-center justify-between gap-2">
          <View class="flex-row items-center gap-2 min-w-0 flex-1">
            <ToneIcon name="info" size={14} class="tint-ink-secondary shrink-0" />
            <Text class="text-xs text-ink-secondary">
              {t("agent.stream.partialPreserved")}
            </Text>
          </View>
          <View class="flex-row items-center gap-1.5 shrink-0">
            <ToneButton
              size="sm"
              variant="secondary"
              label="继续生成"
              testID="bots-partial-continue-btn"
              onPress={props.onContinue}
            />
            <ToneButton
              size="sm"
              variant="ghost"
              label={t("agent.msg.regenerate")}
              testID="bots-partial-regenerate-btn"
              onPress={props.onRegenerate}
            />
            <ToneButton
              size="sm"
              variant="ghost"
              label="关闭"
              testID="bots-partial-dismiss-btn"
              onPress={props.onDismiss}
            />
          </View>
        </View>
      </View>
    </If>
  );
}

export interface BotsInlineRecoveryBannerProps {
  error: BotsStreamErrorState | null;
  onRetry?: () => void;
  onSwitchModel?: () => void;
  onOpenProviders?: () => void;
  onDismiss: () => void;
}

export function BotsInlineRecoveryBanner(props: BotsInlineRecoveryBannerProps): JSX.Element {
  const remainingSec = signal(0);
  const diagOpen = signal(false);
  let timer: ReturnType<typeof setInterval> | null = null;

  const stopTimer = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  effect(() => {
    const err = props.error;
    stopTimer();
    if (err && err.kind === "rate_limited" && err.retryAfterSec && err.retryAfterSec > 0) {
      const initialSec = err.retryAfterSec;
      queueMicrotask(() => {
        remainingSec.set(initialSec);
      });
      timer = setInterval(() => {
        remainingSec.update((sec) => {
          if (sec <= 1) {
            stopTimer();
            return 0;
          }
          return sec - 1;
        });
      }, 1000);
    } else {
      queueMicrotask(() => {
        if (remainingSec() !== 0) remainingSec.set(0);
      });
    }
  });

  cleanup(() => {
    stopTimer();
  });

  const headline = () => {
    const err = props.error;
    if (!err) return "";
    if (err.kind === "rate_limited" && remainingSec() > 0) {
      return t("agent.recovery.rateLimitedCountdown", { secs: String(remainingSec()) });
    }
    return err.title;
  };

  const diagnosticText = () => {
    const err = props.error;
    if (!err) return "";
    return [
      `kind: ${err.kind}`,
      err.httpStatus ? `http_status: ${err.httpStatus}` : null,
      err.errorCode ? `error_code: ${err.errorCode}` : null,
      err.providerId ? `provider_id: ${err.providerId}` : null,
      `detail: ${err.rawDetail || err.detail}`,
    ]
      .filter(Boolean)
      .join("\n");
  };

  return (
    <If when={Boolean(props.error)}>
      <View
        testID="bots-inline-recovery-banner"
        class="w-full max-w-[780px] self-center px-5 pb-2"
      >
        <View class="rounded-lg bg-panel border border-destructive/40 px-3 py-2.5 gap-2">
          <View class="flex-row flex-wrap items-center justify-between gap-2">
            <View class="flex-row items-center gap-2 min-w-0 flex-1">
              <View class="w-2 h-2 rounded-full bg-destructive shrink-0" />
              <Text class="text-xs font-medium text-foreground tabular-nums">
                {headline()}
              </Text>
            </View>

            <View class="flex-row flex-wrap items-center justify-end gap-1.5 shrink-0">
              <If when={Boolean(props.error?.canSwitchModel && props.onSwitchModel)}>
                <ToneButton
                  size="sm"
                  variant="secondary"
                  label={t("agent.recovery.switchModelAction")}
                  testID="bots-recovery-switch-model-btn"
                  onPress={() => props.onSwitchModel?.()}
                />
              </If>
              <If when={Boolean(props.error?.canOpenProviders && props.onOpenProviders)}>
                <ToneButton
                  size="sm"
                  variant="secondary"
                  label={t("agent.recovery.openProvidersAction")}
                  testID="bots-recovery-open-providers-btn"
                  onPress={() => props.onOpenProviders?.()}
                />
              </If>
              <If when={Boolean(props.error?.canRetry && props.onRetry)}>
                <ToneButton
                  size="sm"
                  variant="primary"
                  label={t("agent.recovery.retryAction")}
                  testID="bots-recovery-retry-btn"
                  onPress={() => props.onRetry?.()}
                />
              </If>
              <If when={Boolean(props.error?.rawDetail)}>
                <ToneButton
                  size="sm"
                  variant="ghost"
                  label="详情"
                  testID="bots-recovery-detail-btn"
                  onPress={() => diagOpen.set(true)}
                />
              </If>
              <ToneButton
                size="sm"
                variant="ghost"
                label="关闭"
                testID="bots-recovery-dismiss-btn"
                onPress={props.onDismiss}
              />
            </View>
          </View>

          <If when={Boolean(props.error?.detail)}>
            <Text class="text-xs text-ink-secondary leading-relaxed">
              {props.error?.detail ?? ""}
            </Text>
          </If>
        </View>

        <If when={diagOpen()}>
          <ToneDialog
            open={true}
            title="请求诊断详情"
            description="可用于排查上游模型或供应商接口报错（已省略密钥）。"
            testID="bots-recovery-diag-dialog"
            widthClass="w-[520px]"
            onClose={() => diagOpen.set(false)}
            footer={
              <>
                <ToneCopyButton
                  text={diagnosticText}
                  label={t("agent.code.copy")}
                  copiedLabel={t("agent.code.copied")}
                  testID="bots-recovery-diag-copy"
                />
                <ToneButton
                  variant="primary"
                  size="sm"
                  label="关闭"
                  onPress={() => diagOpen.set(false)}
                />
              </>
            }
          >
            <View class="rounded-md bg-code-bg border border-border p-3">
              <Text class="text-xs font-mono text-foreground leading-relaxed">
                {diagnosticText()}
              </Text>
            </View>
          </ToneDialog>
        </If>
      </View>
    </If>
  );
}

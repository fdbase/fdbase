/**
 * StreamRecoveryBanner — Structured inline recovery banner (`ZC-29`).
 *
 * - Keeps stream/gateway errors strictly out-of-band (NEVER pollutes `message.content`).
 * - Handles `rate_limited` (live `tabular-nums` `Retry-After` countdown, paused on `!windowActive()`),
 *   `auth_failed`, `quota_exhausted`, `model_not_found`, `network_error`, and `interrupted_partial`.
 * - Long diagnostics (`rawDetail` / `traceId` / `httpStatus`) ALWAYS open in a `<ToneDialog>`
 *   with one-click `<ToneCopyButton />` (never bloats the timeline inline).
 * - Narrow-screen safe `flex-wrap` action row, zero `bg-tint-field border`, zero `text-[11px]`,
 *   zero emoji, fully bilingual zh/en.
 */
import { cleanup, effect, type JSX, signal, Text, View } from "nsh";
import { resolvedLocale } from "../../lib/i18n";
import { windowActive } from "../../lib/store";
import { ToneBadge, ToneButton, ToneCopyButton, ToneDialog, ToneIcon } from "../../ui";
import { G2 } from "./motionPresets";

export type StreamErrorCode =
  | "rate_limited"
  | "auth_failed"
  | "quota_exhausted"
  | "model_not_found"
  | "network_error"
  | "interrupted_partial"
  | "unknown";

export interface StreamErrorInfo {
  code: StreamErrorCode;
  message?: string | null;
  httpStatus?: number | null;
  retryAfterSec?: number | null;
  providerId?: string | null;
  providerName?: string | null;
  modelId?: string | null;
  traceId?: string | null;
  rawDetail?: string | null;
  hasPartialContent?: boolean;
}

export function classifyStreamError(input: {
  errorCode?: string | null;
  httpStatus?: number | null;
  message?: string | null;
  retryAfterSec?: number | null;
  providerId?: string | null;
  providerName?: string | null;
  modelId?: string | null;
  traceId?: string | null;
  rawDetail?: string | null;
  hasPartialContent?: boolean;
}): StreamErrorInfo {
  const rawCode = (input.errorCode ?? "").trim().toLowerCase();
  const msg = (input.message ?? "").trim();
  const msgLower = msg.toLowerCase();
  const status = typeof input.httpStatus === "number" ? input.httpStatus : null;

  let code: StreamErrorCode = "unknown";
  if (
    rawCode === "quota_exhausted" ||
    rawCode === "insufficient_quota" ||
    /insufficient_quota|quota\s*exhausted|billing|credit/i.test(msgLower)
  ) {
    code = "quota_exhausted";
  } else if (
    rawCode === "rate_limited" ||
    rawCode === "too_many_requests" ||
    status === 429 ||
    /rate\s*limit|too\s*many\s*requests/i.test(msgLower)
  ) {
    code = "rate_limited";
  } else if (
    rawCode === "auth_failed" ||
    rawCode === "unauthorized" ||
    rawCode === "invalid_api_key" ||
    status === 401 ||
    status === 403 ||
    /invalid.*api.*key|unauthorized|authentication\s*failed/i.test(msgLower)
  ) {
    code = "auth_failed";
  } else if (
    rawCode === "model_not_found" ||
    (status === 404 && /model/i.test(msgLower)) ||
    /model[_\s-]*not[_\s-]*found|does not exist/i.test(msgLower)
  ) {
    code = "model_not_found";
  } else if (rawCode === "interrupted_partial") {
    code = "interrupted_partial";
  } else if (
    rawCode === "network_error" ||
    rawCode === "stream_disconnected" ||
    /network|econnreset|etimedout|fetch failed|disconnected/i.test(msgLower)
  ) {
    code = input.hasPartialContent ? "interrupted_partial" : "network_error";
  } else if (input.hasPartialContent) {
    code = "interrupted_partial";
  }

  return {
    code,
    message: msg || null,
    httpStatus: status,
    retryAfterSec:
      typeof input.retryAfterSec === "number" && Number.isFinite(input.retryAfterSec)
        ? Math.max(0, Math.ceil(input.retryAfterSec))
        : null,
    providerId: input.providerId ?? null,
    providerName: input.providerName ?? null,
    modelId: input.modelId ?? null,
    traceId: input.traceId ?? null,
    rawDetail: input.rawDetail ?? null,
    hasPartialContent: Boolean(input.hasPartialContent),
  };
}

/** Builds a clean diagnostic dump (redacting any accidental Bearer/API keys) for clipboard copy. */
export function buildStreamErrorDiagnosticsText(error: StreamErrorInfo): string {
  const redact = (raw: string) =>
    raw
      .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]")
      .replace(/\b(sk-[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{16,})\b/g, "[REDACTED]");

  const lines = [
    `error_code: ${error.code}`,
    error.httpStatus != null ? `http_status: ${error.httpStatus}` : null,
    error.retryAfterSec != null ? `retry_after_sec: ${error.retryAfterSec}` : null,
    error.providerName || error.providerId
      ? `provider: ${error.providerName ?? error.providerId}`
      : null,
    error.modelId ? `model: ${error.modelId}` : null,
    error.traceId ? `trace_id: ${error.traceId}` : null,
    error.message ? `message: ${redact(error.message)}` : null,
    error.rawDetail ? `detail:\n${redact(error.rawDetail)}` : null,
  ].filter((l): l is string => Boolean(l));

  return lines.join("\n");
}

export interface StreamRecoveryBannerProps {
  error: StreamErrorInfo;
  fallbackModelLabel?: string | null;
  onRetry?: () => void;
  onContinuePartial?: () => void;
  onSwitchFallbackModel?: () => void;
  onOpenProviderSettings?: (providerId?: string | null) => void;
  onDismiss?: () => void;
  testIDPrefix?: string;
}

export function StreamRecoveryBanner(props: StreamRecoveryBannerProps): JSX.Element {
  const remainingSec = signal<number>(
    props.error.code === "rate_limited" ? Math.max(0, props.error.retryAfterSec ?? 0) : 0,
  );
  const detailsOpen = signal(false);
  let timer: ReturnType<typeof setInterval> | null = null;

  const stopTimer = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };

  effect(() => {
    const isRateLimited = props.error.code === "rate_limited";
    const initial = isRateLimited ? Math.max(0, props.error.retryAfterSec ?? 0) : 0;
    if (!isRateLimited || initial <= 0) {
      remainingSec.set(0);
      stopTimer();
      return;
    }
    remainingSec.set(initial);
  });

  effect(() => {
    const sec = remainingSec();
    const active = windowActive();
    if (props.error.code === "rate_limited" && sec > 0 && active) {
      if (timer === null) {
        timer = setInterval(() => {
          remainingSec.update((v) => {
            if (v <= 1) {
              stopTimer();
              return 0;
            }
            return v - 1;
          });
        }, 1000);
      }
    } else {
      stopTimer();
    }
  });

  cleanup(() => {
    stopTimer();
  });

  const isEn = () => resolvedLocale() === "en";
  const prefix = () => props.testIDPrefix ?? "stream-recovery-banner";

  const copy = (): { title: string; subtitle: string; tone: "warning" | "danger" } => {
    const en = isEn();
    const err = props.error;
    const provider = err.providerName || err.providerId || (en ? "provider" : "供应商");

    switch (err.code) {
      case "rate_limited": {
        const sec = remainingSec();
        return {
          title: en ? "Rate limit reached" : "请求触发限流 (429)",
          subtitle:
            sec > 0
              ? en
                ? `${provider} asked to wait ${sec}s before retrying.`
                : `${provider} 建议等待 ${sec}s 后重试，也可切换备用模型。`
              : en
                ? `${provider} rate limit lifted. You can retry now.`
                : `${provider} 限流冷却已结束，可立即重试。`,
          tone: "warning",
        };
      }
      case "auth_failed":
        return {
          title: en ? "Authentication failed" : "供应商鉴权失败",
          subtitle: en
            ? `Check the API key or credentials for ${provider}.`
            : `请检查「${provider}」的 API Key 或访问凭据是否有效。`,
          tone: "danger",
        };
      case "quota_exhausted":
        return {
          title: en ? "Quota exhausted" : "模型额度已耗尽",
          subtitle: en
            ? `${provider} reported insufficient balance or quota.`
            : `「${provider}」余额或调用额度不足，建议切换备用模型或充值。`,
          tone: "danger",
        };
      case "model_not_found":
        return {
          title: en ? "Model unavailable" : "模型不可用或不存在",
          subtitle: en
            ? `Model "${err.modelId ?? "selected"}" was rejected by ${provider}.`
            : `供应商「${provider}」未找到模型「${err.modelId ?? "当前模型"}」，请切换模型。`,
          tone: "warning",
        };
      case "interrupted_partial":
        return {
          title: en ? "Stream interrupted (partial reply preserved)" : "连接中断（已保留已生成正文）",
          subtitle: en
            ? "Your partial response is safe above. Continue from where it stopped or regenerate."
            : "上方已生成的半截内容已完整保留，可继续生成或重新生成。",
          tone: "warning",
        };
      case "network_error":
        return {
          title: en ? "Network interruption" : "网络连接中断",
          subtitle: err.message || (en ? "Unable to reach the model gateway." : "无法连接模型网关，请检查网络后重试。"),
          tone: "warning",
        };
      default:
        return {
          title: en ? "Generation failed" : "生成遇到异常",
          subtitle: err.message || (en ? "An unexpected error occurred during streaming." : "流式输出过程中出现未预期错误。"),
          tone: "danger",
        };
    }
  };

  const hasDetails = () =>
    Boolean(props.error.rawDetail || props.error.traceId || props.error.httpStatus);

  const diagnosticsText = () => buildStreamErrorDiagnosticsText(props.error);

  const showProviderSettingsBtn = () =>
    Boolean(props.onOpenProviderSettings) &&
    (props.error.code === "auth_failed" ||
      props.error.code === "quota_exhausted" ||
      props.error.code === "model_not_found");

  const showFallbackBtn = () =>
    Boolean(props.onSwitchFallbackModel) &&
    (props.error.code === "rate_limited" ||
      props.error.code === "quota_exhausted" ||
      props.error.code === "model_not_found");

  return (
    <View
      testID={prefix()}
      style={G2}
      class={`w-full rounded-xl border px-3.5 py-2.5 gap-2 ${
        copy().tone === "danger"
          ? "bg-destructive/8 border-destructive/30"
          : "bg-warning/10 border-warning/30"
      }`}
    >
      <View class="flex-row items-start justify-between gap-2 flex-wrap">
        <View class="flex-row items-start gap-2 flex-1 min-w-[200px]">
          <ToneIcon
            name="alert-circle"
            size={15}
            class={`${copy().tone === "danger" ? "tint-destructive" : "tint-attention"} shrink-0 mt-0.5`}
          />
          <View class="flex-1 min-w-0 gap-0.5">
            <View class="flex-row items-center gap-2 flex-wrap">
              <Text testID={`${prefix()}-title`} class="text-xs font-semibold text-foreground">
                {copy().title}
              </Text>
              <If when={props.error.code === "rate_limited" && remainingSec() > 0}>
                <ToneBadge label={`${remainingSec()}s`} tone="warning" />
              </If>
              <If when={props.error.httpStatus != null}>
                <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
                  HTTP {props.error.httpStatus}
                </Text>
              </If>
            </View>
            <Text class="text-xs text-ink-secondary tabular-nums leading-relaxed">
              {copy().subtitle}
            </Text>
          </View>
        </View>

        <View class="flex-row items-center justify-end gap-1.5 flex-wrap shrink-0">
          <If when={hasDetails()}>
            <ToneButton
              variant="ghost"
              size="sm"
              label={isEn() ? "Details" : "查看详情"}
              testID={`${prefix()}-details-btn`}
              onPress={() => detailsOpen.set(true)}
            />
          </If>

          <If when={showProviderSettingsBtn()}>
            <ToneButton
              variant="secondary"
              size="sm"
              label={isEn() ? "Provider settings" : "配置供应商"}
              testID={`${prefix()}-provider-settings-btn`}
              onPress={() => props.onOpenProviderSettings?.(props.error.providerId)}
            />
          </If>

          <If when={showFallbackBtn()}>
            <ToneButton
              variant="secondary"
              size="sm"
              label={
                props.fallbackModelLabel
                  ? isEn()
                    ? `Switch to ${props.fallbackModelLabel}`
                    : `切至 ${props.fallbackModelLabel}`
                  : isEn()
                    ? "Switch model"
                    : "切换备用模型"
              }
              testID={`${prefix()}-switch-model-btn`}
              onPress={() => props.onSwitchFallbackModel?.()}
            />
          </If>

          <If
            when={
              Boolean(props.onContinuePartial) &&
              (props.error.code === "interrupted_partial" || Boolean(props.error.hasPartialContent))
            }
          >
            <ToneButton
              variant="primary"
              size="sm"
              label={isEn() ? "Continue" : "继续生成"}
              testID={`${prefix()}-continue-btn`}
              onPress={() => props.onContinuePartial?.()}
            />
          </If>

          <If when={Boolean(props.onRetry)}>
            <ToneButton
              variant={
                props.error.code === "interrupted_partial" && Boolean(props.onContinuePartial)
                  ? "secondary"
                  : "primary"
              }
              size="sm"
              label={
                props.error.code === "interrupted_partial"
                  ? isEn()
                    ? "Regenerate"
                    : "重新生成"
                  : props.error.code === "rate_limited" && remainingSec() > 0
                    ? isEn()
                      ? `Retry (${remainingSec()}s)`
                      : `立即重试 (${remainingSec()}s)`
                    : isEn()
                      ? "Retry now"
                      : "立即重试"
              }
              testID={`${prefix()}-retry-btn`}
              onPress={() => props.onRetry?.()}
            />
          </If>

          <If when={Boolean(props.onDismiss)}>
            <ToneButton
              variant="ghost"
              size="icon"
              accessibilityLabel={isEn() ? "Dismiss" : "关闭提示"}
              testID={`${prefix()}-dismiss-btn`}
              onPress={() => props.onDismiss?.()}
            >
              <ToneIcon name="x" size={13} class="tint-ink-tertiary" />
            </ToneButton>
          </If>
        </View>
      </View>

      <ToneDialog
        open={detailsOpen()}
        title={isEn() ? "Stream error diagnostics" : "流式错误诊断详情"}
        description={
          isEn()
            ? "Credentials and API keys are automatically redacted before copying."
            : "复制诊断信息时会自动脱敏密钥与凭据。"
        }
        testID={`${prefix()}-details-dialog`}
        onClose={() => detailsOpen.set(false)}
        footer={
          <View class="flex-row items-center gap-2">
            <ToneCopyButton
              text={() => diagnosticsText()}
              variant="secondary"
              size="sm"
              label={isEn() ? "Copy diagnostics" : "复制完整诊断"}
              copiedLabel={isEn() ? "Copied" : "已复制"}
              minWidthClass="min-w-[120px]"
              testID={`${prefix()}-copy-diagnostics`}
            />
            <ToneButton
              variant="primary"
              size="sm"
              label={isEn() ? "Close" : "关闭"}
              onPress={() => detailsOpen.set(false)}
            />
          </View>
        }
      >
        <View style={G2} class="rounded-lg bg-code-bg p-3 max-h-[260px]">
          <Text class="text-xs font-mono text-foreground leading-relaxed">
            {diagnosticsText()}
          </Text>
        </View>
      </ToneDialog>
    </View>
  );
}

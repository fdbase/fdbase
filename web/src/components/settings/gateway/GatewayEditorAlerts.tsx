import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { useOpsT } from "@/lib/api-ops";
import type { ProviderTestResult } from "@/lib/api-settings-ops";
import { useI18n } from "@/lib/i18n";
import type { ModelProvider } from "@/types";

export interface GatewayEditorAlertsProps {
  activeProvider: ModelProvider | null;
  providerTestResult: ProviderTestResult | null;
  saveError: string | null;
  conflictDetected: boolean;
  lastFailedAction: "save" | "discover" | null;
  onDismissSaveError: () => void;
  onReloadProviders: () => void;
  onRetryFailedAction: () => void;
}

export function GatewayEditorAlerts({
  activeProvider,
  providerTestResult,
  saveError,
  conflictDetected,
  lastFailedAction,
  onDismissSaveError,
  onReloadProviders,
  onRetryFailedAction,
}: GatewayEditorAlertsProps) {
  const { locale, toneLocale, t } = useI18n();
  const tOps = useOpsT();

  return (
    <>
      {providerTestResult && (
        <ToneCallout
          tone={providerTestResult.ok ? "success" : "warning"}
          title={null}
          locale={toneLocale}
        >
          {providerTestResult.ok
            ? locale === "zh-CN"
              ? `连通正常 · 响应 ${providerTestResult.latency_ms}ms · HTTP ${providerTestResult.status_code}${providerTestResult.models_sample.length > 0 ? ` · 发现 ${providerTestResult.models_sample.length} 个示例模型` : ""}`
              : `Reachable · ${providerTestResult.latency_ms}ms · HTTP ${providerTestResult.status_code}${providerTestResult.models_sample.length > 0 ? ` · ${providerTestResult.models_sample.length} sample models` : ""}`
            : providerTestResult.message ||
              (locale === "zh-CN" ? "连通测试失败" : "Connectivity test failed")}
        </ToneCallout>
      )}

      {activeProvider?.health_status === "unhealthy" && activeProvider.last_probe_error && (
        <ToneAlert
          tone="warning"
          title={
            activeProvider.last_probe_error === "credential_decrypt_failed"
              ? locale === "zh-CN"
                ? "API 密钥需要重新保存"
                : "API key needs to be re-entered"
              : locale === "zh-CN"
                ? "上次连通探测异常"
                : "Last connectivity probe failed"
          }
          locale={toneLocale}
        >
          {activeProvider.last_probe_error === "credential_decrypt_failed"
            ? locale === "zh-CN"
              ? "实例主密钥已更换，旧密文无法解密。请在下方重新填写 API Key 并保存，或移除该供应商。"
              : "The instance master key changed and the stored key can no longer be decrypted. Enter a new API key below and save, or remove this provider."
            : tOps("ops.settings.providers.lastProbeError", {
                error: activeProvider.last_probe_error,
              })}
        </ToneAlert>
      )}

      {saveError && (
        <ToneAlert
          tone="destructive"
          title={locale === "zh-CN" ? "操作未能完成" : "Action failed"}
          dismissible
          locale={toneLocale}
          onDismiss={onDismissSaveError}
          action={
            conflictDetected ? (
              <ToneButton variant="secondary" size="xs" onClick={onReloadProviders}>
                {t("fabric.gw.conflictReload")}
              </ToneButton>
            ) : lastFailedAction ? (
              <ToneButton variant="secondary" size="xs" onClick={onRetryFailedAction}>
                {toneLocale === "zh" ? "重试" : "Retry"}
              </ToneButton>
            ) : undefined
          }
        >
          {saveError}
        </ToneAlert>
      )}
    </>
  );
}

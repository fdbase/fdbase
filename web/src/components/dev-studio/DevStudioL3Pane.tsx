import { Activity, Radio, RefreshCw, Rocket, ShieldCheck, Terminal } from "lucide-react";
import type { KeyboardEvent, RefObject } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneScrollArea } from "@/components/ui/scroll-area";
import { ToneSeparator } from "@/components/ui/separator";
import type { ProbeL3HealthResult } from "@/lib/api-workflows-studio";
import { useI18n } from "@/lib/i18n";
import type { DeployLogEntry, L3DeployResult } from "@/types";

import { logLevelTone } from "./devstudio-l2l3-helpers";

export interface DevStudioL3PaneProps {
  l3Version: string;
  onL3VersionChange: (val: string) => void;
  l3Image: string;
  onL3ImageChange: (val: string) => void;
  l3HealthPath: string;
  onL3HealthPathChange: (val: string) => void;
  deployingL3: boolean;
  l3Error: string | null;
  onClearL3Error: () => void;
  l3Result: L3DeployResult | null;
  probingL3: boolean;
  l3ProbeResult: ProbeL3HealthResult | null;
  onDeployL3: () => void;
  onProbeL3: () => void;
  onInputKeyDown: (e: KeyboardEvent<HTMLInputElement>) => void;
  logs: ReadonlyArray<DeployLogEntry>;
  loadingLogs: boolean;
  logError: string | null;
  onClearLogError: () => void;
  effectiveStreamConnected: boolean;
  streamDisconnected: boolean;
  shouldStream: boolean;
  onToggleStream: () => void;
  onReconnectStream: () => void;
  onRefreshLogs: () => void;
  logEndRef: RefObject<HTMLDivElement | null>;
}

export function DevStudioL3Pane({
  l3Version,
  onL3VersionChange,
  l3Image,
  onL3ImageChange,
  l3HealthPath,
  onL3HealthPathChange,
  deployingL3,
  l3Error,
  onClearL3Error,
  l3Result,
  probingL3,
  l3ProbeResult,
  onDeployL3,
  onProbeL3,
  onInputKeyDown,
  logs,
  loadingLogs,
  logError,
  onClearLogError,
  effectiveStreamConnected,
  streamDisconnected,
  shouldStream,
  onToggleStream,
  onReconnectStream,
  onRefreshLogs,
  logEndRef,
}: DevStudioL3PaneProps) {
  const { toneLocale, t } = useI18n();

  return (
    <div className="space-y-4">
      {l3Error && (
        <ToneAlert
          tone="destructive"
          title={toneLocale === "zh" ? "L3 部署或探活失败" : "L3 Deploy or Probe Failed"}
          dismissible
          onDismiss={onClearL3Error}
          action={
            <ToneButton variant="secondary" size="xs" onClick={onDeployL3}>
              {t("common.retry")}
            </ToneButton>
          }
        >
          {l3Error}
        </ToneAlert>
      )}

      <div className="grid gap-3 sm:grid-cols-3">
        <ToneField controlId="l3-version" label={t("devStudio.l3.version")} required>
          <ToneInput
            id="l3-version"
            size="sm"
            value={l3Version}
            onChange={(e) => onL3VersionChange(e.target.value)}
            onKeyDown={onInputKeyDown}
            placeholder="v1.1.0"
            className="font-mono"
          />
        </ToneField>
        <ToneField controlId="l3-image" label={t("devStudio.l3.image")}>
          <ToneInput
            id="l3-image"
            size="sm"
            value={l3Image}
            onChange={(e) => onL3ImageChange(e.target.value)}
            onKeyDown={onInputKeyDown}
            placeholder={t("devStudio.l3.imagePlaceholder")}
            className="font-mono"
          />
        </ToneField>
        <ToneField controlId="l3-health" label={t("devStudio.l3.healthPath")}>
          <ToneInput
            id="l3-health"
            size="sm"
            value={l3HealthPath}
            onChange={(e) => onL3HealthPathChange(e.target.value)}
            onKeyDown={onInputKeyDown}
            placeholder="/healthz"
            className="font-mono"
          />
        </ToneField>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <ToneButton
            variant="primary"
            size="sm"
            loading={deployingL3}
            disabled={!l3Version.trim()}
            onClick={onDeployL3}
          >
            <Rocket className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {deployingL3 ? t("devStudio.l3.deploying") : t("devStudio.l3.deployBtn")}
          </ToneButton>
          <ToneButton variant="secondary" size="sm" loading={probingL3} onClick={onProbeL3}>
            <Activity className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {toneLocale === "zh" ? "无损探活 (Probe)" : "Probe Health"}
          </ToneButton>
        </div>

        {l3ProbeResult && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <ToneBadge
              tone={l3ProbeResult.healthy ? "success" : "destructive"}
              className="tone-tabular"
            >
              {l3ProbeResult.healthy
                ? `HTTP ${l3ProbeResult.status_code} · ${l3ProbeResult.latency_ms}ms`
                : l3ProbeResult.error || `HTTP ${l3ProbeResult.status_code}`}
            </ToneBadge>
          </div>
        )}

        {l3Result && (
          <div className="flex flex-wrap items-center gap-2">
            <ToneBadge
              tone={l3Result.slot === "green" ? "success" : "info"}
              className="tone-tabular font-mono"
            >
              {l3Result.slot === "green" ? t("devStudio.l3.slotGreen") : t("devStudio.l3.slotBlue")}{" "}
              · {l3Result.active_version || l3Result.version}
            </ToneBadge>
            <ToneBadge
              tone={
                l3Result.healthy === false || l3Result.status === "failed"
                  ? "destructive"
                  : "success"
              }
            >
              <ShieldCheck
                className="mr-1 inline h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {l3Result.healthy === false || l3Result.status === "failed"
                ? t("devStudio.l3.healthFail")
                : t("devStudio.l3.healthPass")}
            </ToneBadge>
            <span className="inline-flex items-center gap-1 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              <Activity
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {l3Result.health_status || l3Result.status}
            </span>
          </div>
        )}
      </div>

      <ToneSeparator />

      {/* Live Rolling Log Terminal */}
      <div className="min-w-0 space-y-2.5">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2 text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
            <Terminal
              className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            <span>{t("devStudio.l3.logsTitle")}</span>
            <ToneBadge tone={effectiveStreamConnected ? "success" : "neutral"}>
              <Radio
                className="mr-1 inline h-3 w-3"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {effectiveStreamConnected
                ? t("devStudio.l3.streamLive")
                : t("devStudio.l3.streamSnapshot")}
            </ToneBadge>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <ToneButton
              variant="ghost"
              size="xs"
              className="tone-touch-target"
              onClick={onToggleStream}
            >
              {t("devStudio.l3.toggleStream")}
            </ToneButton>
            <ToneButton
              variant="secondary"
              size="xs"
              className="tone-touch-target"
              loading={loadingLogs}
              onClick={onRefreshLogs}
            >
              <RefreshCw
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {t("devStudio.l3.refreshLogs")}
            </ToneButton>
          </div>
        </div>

        {streamDisconnected && shouldStream && (
          <ToneAlert
            tone="warning"
            title={toneLocale === "zh" ? "实时日志流已断开" : "Log Stream Disconnected"}
            action={
              <ToneButton variant="secondary" size="xs" onClick={onReconnectStream}>
                {t("devStudio.l3.reconnectStream")}
              </ToneButton>
            }
          >
            {t("devStudio.l3.streamDisconnected")}
          </ToneAlert>
        )}

        {logError && (
          <ToneAlert
            tone="destructive"
            title={toneLocale === "zh" ? "加载部署日志失败" : "Failed to Load Deploy Logs"}
            dismissible
            onDismiss={onClearLogError}
            action={
              <ToneButton variant="secondary" size="xs" onClick={onRefreshLogs}>
                {t("common.retry")}
              </ToneButton>
            }
          >
            {logError}
          </ToneAlert>
        )}

        <ToneScrollArea
          maxHeight={320}
          className="min-h-[180px] min-w-0 max-w-full rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]"
          viewportClassName="p-3 font-mono text-[length:var(--tone-text-xs)]"
        >
          {logs.length === 0 ? (
            <div className="py-8 text-center text-[var(--tone-ink-muted)]">
              {t("devStudio.l3.logsEmpty")}
            </div>
          ) : (
            <div className="min-w-0 space-y-1.5">
              {logs.map((entry, idx) => (
                <div
                  key={`${entry.seq}-${idx}`}
                  className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5 leading-relaxed sm:flex-nowrap sm:items-start"
                >
                  <span className="shrink-0 text-[var(--tone-ink-muted)] tone-tabular">
                    {entry.timestamp ? entry.timestamp.slice(11, 19) : `#${entry.seq}`}
                  </span>
                  <ToneBadge tone={logLevelTone(entry.level)} className="shrink-0 font-mono">
                    {entry.level}
                  </ToneBadge>
                  {entry.stage && (
                    <span className="shrink-0 text-[var(--tone-ink-secondary)]">
                      [{entry.stage}]
                    </span>
                  )}
                  <span className="min-w-0 flex-1 break-all text-[var(--tone-ink)] sm:break-words">
                    {entry.message}
                  </span>
                </div>
              ))}
              <div ref={logEndRef} />
            </div>
          )}
        </ToneScrollArea>
      </div>
    </div>
  );
}

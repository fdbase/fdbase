import { Activity, Pencil, Plug, Plus, Trash2 } from "lucide-react";

import { ChannelLogo } from "@/components/ProviderLogo";
import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneSwitch } from "@/components/ui/switch";
import { ChannelsBridgeIllustration } from "@/components/visuals/WorkspaceIllustrations";
import { useOpsT } from "@/lib/api-ops";
import type { ChannelDiagnosticSnapshot } from "@/lib/api-settings-ops";
import { useI18n } from "@/lib/i18n";
import type { ChannelItem, ChannelTestResult } from "@/types";

import {
  buildChannelCopyTarget,
  buildChannelMetaParts,
  getPluginUrls,
  resolveChannelLogoKey,
} from "./channels-utils";

export interface ChannelListCardProps {
  channels: ChannelItem[];
  loading: boolean;
  testingId: string | null;
  togglingId: string | null;
  testResults: Record<string, ChannelTestResult & Partial<ChannelDiagnosticSnapshot>>;
  onOpenCatalog: () => void;
  onOpenPluginDialog: () => void;
  onTestChannel: (ch: ChannelItem) => void;
  onToggleChannel: (ch: ChannelItem) => void;
  onEditChannel: (ch: ChannelItem) => void;
  onRequestDeleteChannel: (ch: ChannelItem) => void;
}

export function ChannelListCard({
  channels,
  loading,
  testingId,
  togglingId,
  testResults,
  onOpenCatalog,
  onOpenPluginDialog,
  onTestChannel,
  onToggleChannel,
  onEditChannel,
  onRequestDeleteChannel,
}: ChannelListCardProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";
  const tOps = useOpsT();

  return (
    <ToneSettingsSection
      title={t("settings.channels.listTitle")}
      status={
        <span className="tone-tabular text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
          {channels.length}
        </span>
      }
      contentClassName="p-0"
      footer={
        <div className="flex w-full flex-wrap items-center justify-end gap-2">
          <ToneButton variant="secondary" size="sm" onClick={onOpenCatalog}>
            <Plug className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {isZh ? "从通道目录添加" : "Browse Channel Directory"}
          </ToneButton>
          <ToneButton
            variant={channels.length === 0 ? "secondary" : "primary"}
            size="sm"
            onClick={onOpenPluginDialog}
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("settings.channels.addPlugin")}
          </ToneButton>
        </div>
      }
    >
      {loading && channels.length === 0 ? (
        <div className="space-y-2.5 p-5">
          <ToneSkeleton variant="text" className="h-10 w-full" />
          <ToneSkeleton variant="text" className="h-10 w-full" />
        </div>
      ) : channels.length === 0 ? (
        <div className="p-5">
          <ToneEmptyState
            compact
            illustration={<ChannelsBridgeIllustration size="md" animated />}
            title={t("settings.channels.empty")}
            description={
              isZh
                ? "支持 3 个内置企业通道（飞书 / 企业微信 / 邮箱）与 7 个官方独立通道插件，点击下方按钮即可快速接入。"
                : "Supports 3 official built-in channels and 7 standalone channel plugins. Add one from the directory below."
            }
            action={
              <ToneButton variant="primary" size="sm" onClick={onOpenCatalog}>
                <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {isZh ? "选择并接入通道" : "Add Channel"}
              </ToneButton>
            }
          />
        </div>
      ) : (
        <ToneAnimatedList
          animateOnMount
          disableLayout
          className="divide-y divide-[var(--tone-border-subtle)]"
        >
          {channels.map((ch, idx) => {
            const urls = getPluginUrls(ch.slug);
            const persistedCheck = (ch as ChannelItem & { last_check?: ChannelDiagnosticSnapshot })
              .last_check;
            const testRes = testResults[ch.id] ?? persistedCheck;
            const copyTarget = buildChannelCopyTarget(ch.transport, urls);
            const copyLabel =
              copyTarget?.kind === "ws"
                ? tOps("ops.settings.channels.copyWsUrl")
                : tOps("ops.settings.channels.copyWebhookUrl");
            const metaParts = buildChannelMetaParts(ch, {
              credMasked: (mask) => tOps("ops.settings.channels.credMasked", { mask }),
              secretMasked: (mask) => tOps("ops.settings.channels.secretMasked", { mask }),
            });
            return (
              <ToneAnimatedItem
                key={ch.id}
                staggerIndex={idx}
                className="space-y-2.5 px-4 py-3.5 sm:px-5"
              >
                <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <ChannelLogo
                        channel={resolveChannelLogoKey(ch)}
                        name={ch.name || ch.slug}
                        size={20}
                        variant="duotone"
                      />
                      <span className="break-words text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                        {ch.name || ch.slug}
                      </span>
                      <ToneBadge tone={ch.enabled ? "success" : "neutral"}>
                        {ch.enabled ? t("common.enabled") : t("common.disabled")}
                      </ToneBadge>
                      {ch.transport === "reverse_ws" && ch.enabled && (
                        <ToneBadge tone={ch.connected ? "success" : "neutral"}>
                          {ch.connected
                            ? tOps("ops.settings.channels.connectedBadge")
                            : tOps("ops.settings.channels.waitingBadge")}
                        </ToneBadge>
                      )}
                      {ch.risk_level === "unofficial_bridge" && (
                        <ToneBadge tone="warning">
                          {t("settings.channels.risk.unofficial_bridge")}
                        </ToneBadge>
                      )}
                    </div>
                    <div className="break-all font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] sm:break-words">
                      {metaParts.join(" · ")}
                    </div>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                    <ToneButton
                      variant="secondary"
                      size="xs"
                      loading={testingId === ch.id}
                      onClick={() => onTestChannel(ch)}
                    >
                      <Activity
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {testingId === ch.id
                        ? tOps("ops.settings.channels.testing")
                        : tOps("ops.settings.channels.testBtn")}
                    </ToneButton>
                    <ToneSwitch
                      tone="primary"
                      checked={ch.enabled}
                      disabled={togglingId === ch.id}
                      aria-label={
                        ch.enabled
                          ? tOps("ops.settings.ops.disableBtn")
                          : tOps("ops.settings.ops.enableBtn")
                      }
                      onCheckedChange={() => onToggleChannel(ch)}
                      locale={toneLocale}
                    />
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`${tOps("ops.settings.channels.editBtn")} ${ch.name || ch.slug}`}
                      className="tone-touch-target text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                      onClick={() => onEditChannel(ch)}
                    >
                      <Pencil
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`${t("common.delete")} ${ch.name || ch.slug}`}
                      className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]"
                      onClick={() => onRequestDeleteChannel(ch)}
                    >
                      <Trash2
                        className="h-4 w-4"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  </div>
                </div>

                {copyTarget && (
                  <div className="flex min-w-0 items-center justify-between gap-2 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-3 py-1.5">
                    <code className="min-w-0 flex-1 truncate font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                      {copyTarget.url}
                    </code>
                    <div className="shrink-0">
                      <ToneCopyButton
                        value={copyTarget.url}
                        label={copyLabel}
                        copiedLabel={t("settings.ops.copied")}
                        size="sm"
                        locale={toneLocale}
                      />
                    </div>
                  </div>
                )}

                {testRes && (
                  <ToneCallout
                    tone={testRes.ok ? "success" : "warning"}
                    title={null}
                    locale={toneLocale}
                  >
                    <div className="space-y-1.5">
                      <div>
                        {testRes.ok
                          ? tOps("ops.settings.channels.testOk", {
                              detail: testRes.detail || testRes.status,
                            })
                          : tOps("ops.settings.channels.testFail", {
                              detail: testRes.detail || testRes.status,
                            })}
                        {typeof testRes.latency_ms === "number" && (
                          <span className="tone-tabular ml-2 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                            {testRes.latency_ms}ms
                          </span>
                        )}
                      </div>
                      {Array.isArray(testRes.checks) && testRes.checks.length > 0 && (
                        <div className="flex flex-wrap gap-1.5">
                          {testRes.checks.map((ck) => (
                            <ToneBadge
                              key={ck.key}
                              tone={ck.ok ? "success" : "warning"}
                              className="font-mono"
                            >
                              {ck.key}:{" "}
                              {ck.ok ? (isZh ? "正常" : "Pass") : isZh ? "异常" : "Failed"}
                            </ToneBadge>
                          ))}
                        </div>
                      )}
                    </div>
                  </ToneCallout>
                )}
              </ToneAnimatedItem>
            );
          })}
        </ToneAnimatedList>
      )}
    </ToneSettingsSection>
  );
}

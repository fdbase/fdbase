import {
  ArrowLeft,
  FolderPlus,
  KeyRound,
  Laptop,
  Play,
  Radio,
  RefreshCw,
  Search,
  Server,
} from "lucide-react";
import type { ClipboardEvent, KeyboardEvent, RefObject } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE, ToneStatusIcon } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneRadioGroup, type ToneRadioOption } from "@/components/ui/radio-group";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect } from "@/components/ui/select";
import { ToneStatefulButton, type ToneStatefulButtonStatus } from "@/components/ui/stateful-button";
import { ToneToggleGroup } from "@/components/ui/toggle-group";
import { type DesktopDiscoveredCliAgent, formatDesktopPathTail } from "@/lib/desktop-bridge";
import type { CatalogGroupBucket, EndpointPreviewResult } from "@/lib/gateway-presets";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/tone-runtime";
import type {
  CatalogEntry,
  GatewayProtocol,
  LocalModelServer,
  PasteParseResult,
  RuntimeInfo,
} from "@/types";

import { PROTOCOL_OPTIONS, type SetupProbeState, roundCatalogDisplayCount } from "./setup-utils";

function isImeEnter(e: KeyboardEvent): boolean {
  return e.key === "Enter" && !isImeComposing(e);
}

export interface SetupStepModelBodyProps {
  inDesktop: boolean;
  desktopReadyHarnesses: ReadonlyArray<DesktopDiscoveredCliAgent>;
  desktopSelectedFolder: string;
  onlineLocalServer: LocalModelServer | null;
  readyCliRuntime: RuntimeInfo | null;
  providerGroup: CatalogGroupBucket;
  providerGroupOptions: ReadonlyArray<ToneSegmentedOption<CatalogGroupBucket>>;
  catalogTotal: number;
  customMode: boolean;
  selectedEntry: CatalogEntry;
  featuredProviderOptions: ReadonlyArray<ToneRadioOption>;
  providerIsLocal: boolean;
  activeProviderDisplayName: string;
  providerApiKey: string;
  providerModel: string;
  providerProtocol: GatewayProtocol;
  providerBaseUrl: string;
  endpointPreview: EndpointPreviewResult;
  modelChoices: ReadonlyArray<string>;
  showAdvancedProvider: boolean;
  advancedOverrideCount: number;
  pasteMeta: PasteParseResult | null;
  detectedProviderName: string | null;
  discoveringModels: boolean;
  probing: boolean;
  probeState: SetupProbeState;
  submitting: boolean;
  finishStatus: ToneStatefulButtonStatus;
  error: string | null;
  apiKeyInputRef: RefObject<HTMLInputElement | null>;
  onPickDesktopFolder: () => void;
  onUseLocalHarnessFinish: () => void;
  onUseLocalServer: (server: LocalModelServer) => void;
  onProviderGroupChange: (group: CatalogGroupBucket) => void;
  onOpenCatalogDialog: () => void;
  onSelectFeaturedSlug: (slug: string) => void;
  onApiKeyChange: (val: string) => void;
  onApiKeyPaste: (e: ClipboardEvent<HTMLInputElement>) => void;
  onModelChange: (val: string) => void;
  onDiscoverModels: () => void;
  onShowAdvancedChange: (open: boolean) => void;
  onProtocolChange: (protocol: GatewayProtocol) => void;
  onBaseUrlChange: (url: string) => void;
  onDismissProbeError: () => void;
  onProbeDraft: () => void;
  onBack: () => void;
  onSkipWithDemo: () => void;
  onFinish: () => void;
}

export function SetupStepModelBody({
  inDesktop,
  desktopReadyHarnesses,
  desktopSelectedFolder,
  onlineLocalServer,
  readyCliRuntime,
  providerGroup,
  providerGroupOptions,
  catalogTotal,
  customMode,
  selectedEntry,
  featuredProviderOptions,
  providerIsLocal,
  activeProviderDisplayName,
  providerApiKey,
  providerModel,
  providerProtocol,
  providerBaseUrl,
  endpointPreview,
  modelChoices,
  showAdvancedProvider,
  advancedOverrideCount,
  pasteMeta,
  detectedProviderName,
  discoveringModels,
  probing,
  probeState,
  submitting,
  finishStatus,
  error,
  apiKeyInputRef,
  onPickDesktopFolder,
  onUseLocalHarnessFinish,
  onUseLocalServer,
  onProviderGroupChange,
  onOpenCatalogDialog,
  onSelectFeaturedSlug,
  onApiKeyChange,
  onApiKeyPaste,
  onModelChange,
  onDiscoverModels,
  onShowAdvancedChange,
  onProtocolChange,
  onBaseUrlChange,
  onDismissProbeError,
  onProbeDraft,
  onBack,
  onSkipWithDemo,
  onFinish,
}: SetupStepModelBodyProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";

  return (
    <>
      {inDesktop && desktopReadyHarnesses.length > 0 && (
        <ToneCallout
          tone="success"
          title={t("setup.localHarnessTitle")}
          icon={<Laptop className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />}
          action={
            <div className="flex flex-wrap items-center gap-1.5">
              <ToneButton
                variant="secondary"
                size="xs"
                disabled={submitting}
                onClick={onPickDesktopFolder}
              >
                <FolderPlus
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {desktopSelectedFolder
                  ? formatDesktopPathTail(desktopSelectedFolder)
                  : t("setup.pickWorkDir")}
              </ToneButton>
              <ToneButton
                variant="primary"
                size="xs"
                loading={submitting}
                onClick={onUseLocalHarnessFinish}
              >
                {t("setup.localHarnessBtn")}
              </ToneButton>
            </div>
          }
          locale={toneLocale}
        >
          <span className="font-mono text-[length:var(--tone-text-xs)]">
            {t("setup.localHarnessDetected", {
              engines: desktopReadyHarnesses.map((h) => h.display_name || h.id).join(" / "),
            })}
          </span>
        </ToneCallout>
      )}

      {(onlineLocalServer || readyCliRuntime) && (
        <ToneCallout
          tone="success"
          title={null}
          icon={<ToneStatusIcon tone="success" size={14} block />}
          action={
            onlineLocalServer ? (
              <ToneButton
                variant="secondary"
                size="xs"
                onClick={() => onUseLocalServer(onlineLocalServer)}
              >
                {t("fabric.setup.useNow")}
              </ToneButton>
            ) : undefined
          }
        >
          <span className="font-medium text-[var(--tone-ink)]">
            {onlineLocalServer
              ? t("fabric.setup.localModelDetected", {
                  engine: onlineLocalServer.engine,
                  count: onlineLocalServer.models.length,
                })
              : t("fabric.setup.localCliDetected", {
                  name: readyCliRuntime?.display_name ?? readyCliRuntime?.engine ?? "",
                })}
          </span>
        </ToneCallout>
      )}

      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <ToneSegmentedControl
            aria-label={t("setup.step.model")}
            size="sm"
            options={providerGroupOptions}
            value={providerGroup}
            onChange={onProviderGroupChange}
            className="max-w-full"
          />
          <ToneButton
            variant="ghost"
            size="xs"
            className="tone-tabular"
            onClick={onOpenCatalogDialog}
          >
            <Search className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("fabric.setup.allCatalogBtn", {
              count: roundCatalogDisplayCount(catalogTotal),
            })}
          </ToneButton>
        </div>

        <ToneRadioGroup
          variant="cards"
          orientation="horizontal"
          ariaLabel={t("setup.step.model")}
          locale={toneLocale}
          value={customMode ? "" : selectedEntry.slug}
          onValueChange={onSelectFeaturedSlug}
          options={featuredProviderOptions}
          className="[&_[role=radiogroup]]:sm:grid-cols-2"
        />
      </div>

      <div className="space-y-4">
        {providerIsLocal ? (
          <ToneCallout
            tone="neutral"
            title={null}
            icon={<Server className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />}
          >
            {t("setup.provider.localReady")}
          </ToneCallout>
        ) : (
          <ToneField
            htmlFor="setup-provider-key"
            label={`${activeProviderDisplayName} · ${t("setup.provider.apiKey")}`}
            required
            invalid={error === t("setup.error.providerKeyRequired")}
            hint={
              pasteMeta || detectedProviderName ? (
                <ToneBadge tone="success">
                  {pasteMeta && pasteMeta.key_count > 0
                    ? t("fabric.setup.pasteDetected", {
                        name:
                          detectedProviderName ||
                          pasteMeta.provider_name ||
                          activeProviderDisplayName,
                        count: pasteMeta.key_count,
                      })
                    : t("fabric.setup.pasteDetectedNoKey", {
                        name:
                          detectedProviderName ||
                          pasteMeta?.provider_name ||
                          activeProviderDisplayName,
                      })}
                </ToneBadge>
              ) : undefined
            }
          >
            <ToneInput
              ref={apiKeyInputRef}
              id="setup-provider-key"
              name="fdbase-provider-api-key"
              type="password"
              autoComplete="off"
              data-1p-ignore="true"
              data-lpignore="true"
              data-bwignore="true"
              data-form-type="other"
              togglePassword
              leadingIcon={
                <KeyRound className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              }
              value={providerApiKey}
              onChange={(e) => onApiKeyChange(e.target.value)}
              onPaste={onApiKeyPaste}
              onKeyDown={(e) => {
                if (isImeEnter(e) && !submitting) {
                  e.preventDefault();
                  onFinish();
                }
              }}
              placeholder={t("fabric.setup.pastePlaceholder")}
              className="font-mono"
            />
          </ToneField>
        )}

        {/* Model Input + Tone Interactive Chip Picker */}
        <div className="space-y-1.5">
          <ToneField htmlFor="setup-provider-model" label={t("setup.provider.model")}>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <div className="min-w-0 flex-1">
                <ToneInput
                  id="setup-provider-model"
                  size="sm"
                  value={providerModel}
                  onChange={(e) => onModelChange(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeEnter(e) && !e.defaultPrevented && !submitting) {
                      e.preventDefault();
                      onFinish();
                    }
                  }}
                  placeholder={selectedEntry.sample_models?.[0] || "gpt-5.4"}
                  className="font-mono"
                />
              </div>
              <ToneButton
                variant="secondary"
                size="sm"
                className="shrink-0"
                loading={discoveringModels}
                onClick={onDiscoverModels}
              >
                <RefreshCw
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("fabric.setup.fetchModels")}
              </ToneButton>
            </div>
          </ToneField>
          {modelChoices.length > 0 && (
            <ToneToggleGroup
              multiple={false}
              size="sm"
              ariaLabel={t("setup.provider.model")}
              locale={toneLocale}
              value={modelChoices.includes(providerModel) ? [providerModel] : []}
              onValueChange={(next) => {
                const chosen = next[0];
                if (!chosen) return;
                onModelChange(chosen);
              }}
              items={modelChoices.slice(0, 6).map((id) => ({
                value: id,
                label: <span className="font-mono">{id}</span>,
              }))}
              className="flex-wrap pt-1"
            />
          )}
        </div>

        <ToneCollapsible
          open={showAdvancedProvider}
          onOpenChange={onShowAdvancedChange}
          trigger={
            <span className="text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-secondary)]">
              {advancedOverrideCount > 0
                ? t("fabric.setup.advancedCount", { count: advancedOverrideCount })
                : t("setup.provider.advanced")}
            </span>
          }
        >
          <div className="space-y-3 pt-2">
            <div className="grid gap-3 sm:grid-cols-2">
              <ToneField htmlFor="setup-provider-protocol" label={t("settings.providers.protocol")}>
                <ToneSelect
                  id="setup-provider-protocol"
                  size="sm"
                  value={providerProtocol}
                  onValueChange={(val) => onProtocolChange(val as GatewayProtocol)}
                  options={PROTOCOL_OPTIONS}
                  aria-label={t("settings.providers.protocol")}
                />
              </ToneField>
              <ToneField htmlFor="setup-provider-url" label={t("setup.provider.baseUrl")}>
                <ToneInput
                  id="setup-provider-url"
                  size="sm"
                  value={providerBaseUrl}
                  onChange={(e) => onBaseUrlChange(e.target.value)}
                  className="font-mono"
                />
              </ToneField>
            </div>
            {endpointPreview.url && (
              <div className="space-y-1 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                <div className="truncate">
                  {t("fabric.setup.endpointPreview", {
                    method: endpointPreview.method,
                    url: endpointPreview.url,
                  })}
                </div>
                {endpointPreview.anthropicTrailingV1Warning && (
                  <div className="font-sans text-[var(--tone-warning)]">
                    {t("fabric.setup.anthropicV1Hint")}
                  </div>
                )}
              </div>
            )}
          </div>
        </ToneCollapsible>

        {probeState.status === "ok" && (
          <ToneCallout
            tone="success"
            title={null}
            icon={<ToneStatusIcon tone="success" size={14} block />}
            locale={toneLocale}
          >
            <span className="tone-tabular font-medium text-[var(--tone-ink)]">
              {t("fabric.setup.probeOk", { ms: probeState.latencyMs })}
            </span>
          </ToneCallout>
        )}
        {probeState.status === "error" && (
          <ToneAlert
            tone="destructive"
            title={isZh ? "连接探测失败" : "Connection test failed"}
            locale={toneLocale}
            dismissible
            onDismiss={onDismissProbeError}
            action={
              <ToneButton variant="secondary" size="xs" loading={probing} onClick={onProbeDraft}>
                {t("fabric.setup.testConnection")}
              </ToneButton>
            }
          >
            {probeState.message}
          </ToneAlert>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
        <ToneButton variant="secondary" size="md" disabled={submitting} onClick={onBack}>
          <ArrowLeft className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          {t("common.back")}
        </ToneButton>

        <div className="flex flex-wrap items-center gap-2">
          <ToneButton variant="ghost" size="md" disabled={submitting} onClick={onSkipWithDemo}>
            <Play className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("setup.skipWithDemo")}
          </ToneButton>
          <ToneButton
            variant="secondary"
            size="md"
            loading={probing}
            disabled={submitting}
            onClick={onProbeDraft}
          >
            <Radio className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("fabric.setup.testConnection")}
          </ToneButton>
          <ToneStatefulButton
            variant="primary"
            size="md"
            status={finishStatus}
            locale={toneLocale}
            idleLabel={t("setup.finishAndStart")}
            loadingLabel={isZh ? "正在初始化…" : "Setting up…"}
            successLabel={isZh ? "初始化完成" : "Workspace ready"}
            errorLabel={isZh ? "重试完成" : "Retry setup"}
            onClick={onFinish}
          />
        </div>
      </div>
    </>
  );
}

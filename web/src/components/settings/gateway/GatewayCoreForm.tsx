import { KeyRound } from "lucide-react";
import type { ClipboardEvent, KeyboardEvent } from "react";

import { ToneButton } from "@/components/ui/button";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneSelect } from "@/components/ui/select";
import { ToneSwitch } from "@/components/ui/switch";
import {
  type EndpointPreviewResult,
  extractLocalApiKeyFromPaste,
  shouldCallParsePaste,
} from "@/lib/gateway-presets";
import { useI18n } from "@/lib/i18n";
import type { GatewayAuthMode, GatewayProtocol, ModelProvider } from "@/types";

import { CURRENCY_OPTIONS, PROTOCOL_OPTIONS, isStructuredPastePayload } from "./gateway-utils";

export interface GatewayCoreFormProps {
  activeProvider: ModelProvider | null;
  draftName: string;
  draftProtocol: GatewayProtocol;
  draftCurrency: string;
  draftBaseUrl: string;
  draftAuthMode: GatewayAuthMode;
  draftApiKey: string;
  clearApiKey: boolean;
  draftEnabled: boolean;
  draftIsLocal: boolean;
  endpointPreview: EndpointPreviewResult;
  onNameChange: (val: string) => void;
  onProtocolChange: (val: GatewayProtocol) => void;
  onCurrencyChange: (val: string) => void;
  onBaseUrlChange: (val: string) => void;
  onApiKeyChange: (val: string) => void;
  onClearApiKey: () => void;
  onSmartPaste: (raw: string) => void;
  onEnabledChange: (checked: boolean) => void;
  onIsLocalChange: (checked: boolean) => void;
  onCoreInputKeyDown: (e: KeyboardEvent<HTMLInputElement>) => void;
}

export function GatewayCoreForm({
  activeProvider,
  draftName,
  draftProtocol,
  draftCurrency,
  draftBaseUrl,
  draftAuthMode,
  draftApiKey,
  clearApiKey,
  draftEnabled,
  draftIsLocal,
  endpointPreview,
  onNameChange,
  onProtocolChange,
  onCurrencyChange,
  onBaseUrlChange,
  onApiKeyChange,
  onClearApiKey,
  onSmartPaste,
  onEnabledChange,
  onIsLocalChange,
  onCoreInputKeyDown,
}: GatewayCoreFormProps) {
  const { toneLocale, t } = useI18n();

  function handlePaste(e: ClipboardEvent<HTMLInputElement>) {
    const raw = e.clipboardData?.getData("text") ?? "";
    const trimmed = raw.trim();
    if (isStructuredPastePayload(raw) && shouldCallParsePaste(raw)) {
      e.preventDefault();
      const extracted = extractLocalApiKeyFromPaste(raw);
      onApiKeyChange(extracted ?? trimmed);
      onSmartPaste(raw);
    }
  }

  return (
    <>
      <div className="grid gap-3.5 sm:grid-cols-12">
        <ToneField
          controlId="gw-name"
          label={t("settings.providers.name")}
          required
          className="sm:col-span-5"
        >
          <ToneInput
            id="gw-name"
            size="sm"
            value={draftName}
            onChange={(e) => onNameChange(e.target.value)}
            onKeyDown={onCoreInputKeyDown}
            placeholder="OpenAI / DeepSeek"
          />
        </ToneField>

        <ToneField
          controlId="gw-protocol"
          label={t("settings.providers.protocol")}
          className="sm:col-span-4"
        >
          <ToneSelect
            id="gw-protocol"
            size="sm"
            value={draftProtocol}
            onValueChange={(val) => onProtocolChange(val as GatewayProtocol)}
            options={PROTOCOL_OPTIONS}
            aria-label={t("settings.providers.protocol")}
          />
        </ToneField>

        <ToneField
          controlId="gw-currency"
          label={t("settings.providers.currency")}
          className="sm:col-span-3"
        >
          <ToneSelect
            id="gw-currency"
            size="sm"
            value={draftCurrency}
            onValueChange={onCurrencyChange}
            options={CURRENCY_OPTIONS}
            aria-label={t("settings.providers.currency")}
          />
        </ToneField>
      </div>

      {/* Base URL + live computed endpoint preview & conditional Anthropic /v1 guard */}
      <ToneField
        controlId="gw-base-url"
        label={t("settings.providers.baseUrl")}
        required
        description={
          endpointPreview.url || endpointPreview.anthropicTrailingV1Warning ? (
            <span className="flex min-w-0 flex-col gap-0.5">
              {endpointPreview.url && (
                <span className="break-all font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] sm:truncate">
                  {t("fabric.setup.endpointPreview", {
                    method: endpointPreview.method,
                    url: endpointPreview.url,
                  })}
                </span>
              )}
              {endpointPreview.anthropicTrailingV1Warning && (
                <span className="text-[var(--tone-warning-ink)]">
                  {t("fabric.setup.anthropicV1Hint")}
                </span>
              )}
            </span>
          ) : undefined
        }
      >
        <ToneInput
          id="gw-base-url"
          size="sm"
          value={draftBaseUrl}
          onChange={(e) => onBaseUrlChange(e.target.value)}
          onKeyDown={onCoreInputKeyDown}
          className="font-mono"
        />
      </ToneField>

      {/* API Key (masked display + replace/clear + multi-key pool) */}
      {draftAuthMode !== "none" && (
        <ToneField
          controlId="gw-api-key"
          label={t("settings.providers.apiKey")}
          hint={
            (activeProvider?.api_key_masked && !clearApiKey) ||
            (activeProvider?.has_api_key && !clearApiKey) ? (
              <span className="inline-flex items-center gap-2">
                {activeProvider?.api_key_masked && !clearApiKey && (
                  <span className="tone-tabular inline-flex items-center gap-1 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                    <KeyRound
                      className="h-3 w-3"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {activeProvider.api_key_masked}
                    {activeProvider.key_count && activeProvider.key_count > 1
                      ? ` · ${t("fabric.gw.keyPoolCount", { count: activeProvider.key_count })}`
                      : ""}
                  </span>
                )}
                {activeProvider?.has_api_key && !clearApiKey && (
                  <ToneButton variant="ghost" size="xs" onClick={onClearApiKey}>
                    {t("fabric.gw.clearKey")}
                  </ToneButton>
                )}
              </span>
            ) : undefined
          }
        >
          <ToneInput
            id="gw-api-key"
            size="sm"
            type="password"
            togglePassword
            autoComplete="off"
            data-1p-ignore="true"
            data-lpignore="true"
            value={draftApiKey}
            onChange={(e) => onApiKeyChange(e.target.value)}
            onKeyDown={onCoreInputKeyDown}
            onPaste={handlePaste}
            placeholder={
              activeProvider
                ? t("fabric.gw.keyPoolPlaceholder")
                : t("fabric.gw.keyPoolNewPlaceholder")
            }
            className="font-mono"
          />
        </ToneField>
      )}

      {/* Local & Enabled Toggles */}
      <div className="flex flex-wrap items-center gap-6">
        <ToneSwitch
          tone="primary"
          checked={draftEnabled}
          onCheckedChange={onEnabledChange}
          label={t("common.enabled")}
          locale={toneLocale}
        />
        <ToneSwitch
          tone="primary"
          checked={draftIsLocal}
          onCheckedChange={onIsLocalChange}
          label={t("settings.providers.isLocal")}
          locale={toneLocale}
        />
      </div>
    </>
  );
}

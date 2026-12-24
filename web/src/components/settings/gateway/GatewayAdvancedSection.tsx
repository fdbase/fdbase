import { Plus, X } from "lucide-react";

import { ToneButton } from "@/components/ui/button";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneNumberField } from "@/components/ui/number-field";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSlider } from "@/components/ui/slider";
import { ToneSwitch } from "@/components/ui/switch";
import { useOpsT } from "@/lib/api-ops";
import type { CompatFlagSpec } from "@/lib/gateway-presets";
import { useI18n } from "@/lib/i18n";
import type { GatewayAuthMode, GatewayProtocol } from "@/types";

import { type HeaderDraftRow, clampSliderNumber } from "./gateway-utils";

export interface GatewayAdvancedSectionProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  advancedCount: number;
  draftProtocol: GatewayProtocol;
  draftAuthMode: GatewayAuthMode;
  authModeOptions: ReadonlyArray<ToneSelectOption>;
  initialHeaderKeys: ReadonlyArray<string>;
  draftHeaders: ReadonlyArray<HeaderDraftRow>;
  draftTimeoutMs: string;
  draftMaxRetries: string;
  protocolCompatSpecs: ReadonlyArray<CompatFlagSpec>;
  draftCompatFlags: Record<string, unknown>;
  onAuthModeChange: (mode: GatewayAuthMode) => void;
  onAddHeader: () => void;
  onUpdateHeader: (id: string, field: "key" | "value", value: string) => void;
  onRemoveHeader: (row: HeaderDraftRow) => void;
  onTimeoutMsChange: (value: string) => void;
  onMaxRetriesChange: (value: string) => void;
  onUpdateCompatFlag: (key: string, value: string | boolean | undefined) => void;
}

export function GatewayAdvancedSection({
  open,
  onOpenChange,
  advancedCount,
  draftProtocol,
  draftAuthMode,
  authModeOptions,
  initialHeaderKeys,
  draftHeaders,
  draftTimeoutMs,
  draftMaxRetries,
  protocolCompatSpecs,
  draftCompatFlags,
  onAuthModeChange,
  onAddHeader,
  onUpdateHeader,
  onRemoveHeader,
  onTimeoutMsChange,
  onMaxRetriesChange,
  onUpdateCompatFlag,
}: GatewayAdvancedSectionProps) {
  const { locale, toneLocale, t } = useI18n();
  const tOps = useOpsT();

  return (
    <ToneCollapsible
      open={open}
      onOpenChange={onOpenChange}
      trigger={
        advancedCount > 0
          ? t("fabric.gw.advancedCount", { count: advancedCount })
          : t("fabric.gw.advancedTitle")
      }
    >
      <div className="space-y-5 pt-2">
        {/* Auth Mode */}
        <ToneField controlId="gw-auth" label={t("fabric.gw.authMode")} className="max-w-xs">
          <ToneSelect
            id="gw-auth"
            size="sm"
            value={draftAuthMode}
            onValueChange={(val) => onAuthModeChange(val as GatewayAuthMode)}
            options={authModeOptions}
            aria-label={t("fabric.gw.authMode")}
          />
        </ToneField>

        {/* Custom HTTP Headers */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
              {t("fabric.gw.headersTitle")}
            </span>
            <ToneButton variant="ghost" size="xs" onClick={onAddHeader}>
              <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("fabric.gw.addHeader")}
            </ToneButton>
          </div>

          {initialHeaderKeys.length > 0 && (
            <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {tOps("ops.settings.providers.maskedHeaderHint")}
            </p>
          )}

          {draftHeaders.map((row) => (
            <div
              key={row.id}
              className="flex flex-col gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-2.5 sm:grid sm:grid-cols-12 sm:items-center sm:bg-transparent sm:p-0"
            >
              <div className="sm:col-span-5">
                <ToneInput
                  size="sm"
                  value={row.key}
                  onChange={(e) => onUpdateHeader(row.id, "key", e.target.value)}
                  placeholder={t("fabric.gw.headerKeyPlaceholder")}
                  className="font-mono"
                />
              </div>
              <div className="sm:col-span-6">
                <ToneInput
                  size="sm"
                  value={row.value}
                  onChange={(e) => onUpdateHeader(row.id, "value", e.target.value)}
                  placeholder={t("fabric.gw.headerValPlaceholder")}
                  className="font-mono"
                />
              </div>
              <div className="flex justify-end sm:col-span-1">
                <ToneButton
                  variant="ghost"
                  size="icon-sm"
                  className="tone-touch-target"
                  aria-label={`${toneLocale === "zh" ? "移出请求头" : "Remove header"} ${row.key || ""}`.trim()}
                  onClick={() => onRemoveHeader(row)}
                >
                  <X className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                </ToneButton>
              </div>
            </div>
          ))}
        </div>

        {/* Request Options: Timeout & Retries */}
        <div className="space-y-2">
          <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
            {t("fabric.gw.requestOptionsTitle")}
          </span>
          <div className="grid gap-4 sm:grid-cols-2">
            <ToneField controlId="gw-timeout-ms" label={t("fabric.gw.timeoutMs")}>
              <div className="space-y-2">
                <ToneNumberField
                  id="gw-timeout-ms"
                  size="sm"
                  layout="stacked"
                  min={1000}
                  max={300000}
                  step={1000}
                  value={draftTimeoutMs.trim() ? Number(draftTimeoutMs) : null}
                  onValueChange={(val) => onTimeoutMsChange(val === null ? "" : String(val))}
                  placeholder="60000"
                  suffix="ms"
                  locale={toneLocale}
                />
                <ToneSlider
                  id="gw-timeout-ms-slider"
                  min={1000}
                  max={300000}
                  step={1000}
                  value={clampSliderNumber(draftTimeoutMs, 1000, 300000, 60000)}
                  onValueChange={(val) => onTimeoutMsChange(String(val))}
                  formatValue={(v) => `${Math.round(v / 1000)}s`}
                  showValue={false}
                  aria-label={t("fabric.gw.timeoutMs")}
                  locale={toneLocale}
                />
              </div>
            </ToneField>
            <ToneField controlId="gw-max-retries" label={t("fabric.gw.maxRetries")}>
              <div className="space-y-2">
                <ToneNumberField
                  id="gw-max-retries"
                  size="sm"
                  layout="stacked"
                  min={0}
                  max={5}
                  step={1}
                  value={draftMaxRetries.trim() ? Number(draftMaxRetries) : null}
                  onValueChange={(val) => onMaxRetriesChange(val === null ? "" : String(val))}
                  placeholder="2"
                  locale={toneLocale}
                />
                <ToneSlider
                  id="gw-max-retries-slider"
                  min={0}
                  max={5}
                  step={1}
                  marks={[0, 1, 2, 3, 4, 5]}
                  value={clampSliderNumber(draftMaxRetries, 0, 5, 2)}
                  onValueChange={(val) => onMaxRetriesChange(String(val))}
                  showValue={false}
                  aria-label={t("fabric.gw.maxRetries")}
                  locale={toneLocale}
                />
              </div>
            </ToneField>
          </div>
        </div>

        {/* Protocol-Filtered Compat Flags */}
        {protocolCompatSpecs.length > 0 && (
          <div className="space-y-2">
            <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
              {t("fabric.gw.compatTitle", { protocol: draftProtocol })}
            </span>
            <div className="grid gap-2.5 sm:grid-cols-2">
              {protocolCompatSpecs.map((spec) => {
                const label = locale === "zh-CN" ? spec.labelZh : spec.labelEn;
                if (spec.type === "select" && spec.options) {
                  const cur =
                    typeof draftCompatFlags[spec.key] === "string"
                      ? (draftCompatFlags[spec.key] as string)
                      : "";
                  return (
                    <ToneField key={spec.key} controlId={`compat-${spec.key}`} label={label}>
                      <ToneSelect
                        id={`compat-${spec.key}`}
                        size="sm"
                        value={cur}
                        onValueChange={(val) => onUpdateCompatFlag(spec.key, val || undefined)}
                        options={[
                          { value: "", label: toneLocale === "zh" ? "默认" : "Default" },
                          ...spec.options.map((o) => ({ value: o, label: o })),
                        ]}
                        aria-label={label}
                      />
                    </ToneField>
                  );
                }
                const checked = Boolean(draftCompatFlags[spec.key]);
                return (
                  <ToneSwitch
                    key={spec.key}
                    tone="primary"
                    checked={checked}
                    onCheckedChange={(val) => onUpdateCompatFlag(spec.key, val ? true : undefined)}
                    label={label}
                    locale={toneLocale}
                  />
                );
              })}
            </div>
          </div>
        )}
      </div>
    </ToneCollapsible>
  );
}

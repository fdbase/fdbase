import { ArrowRight, Building2, Globe2, User } from "lucide-react";
import { useMemo, useState } from "react";

import type { ExtensionPreset } from "@/api/extensions-control";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneCollapse } from "@/components/ui/presence";
import { ToneRadioGroup, type ToneRadioOption } from "@/components/ui/radio-group";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import type { ToneLocale } from "@/lib/tone-format";
import { isImeComposing } from "@/lib/tone-runtime";
import type { OrgMode } from "@/types";

import { SetupStepPreset } from "./SetupStepPreset";

const CURRENCY_OPTIONS: ReadonlyArray<ToneSelectOption> = [
  { value: "CNY", label: "CNY (¥)" },
  { value: "USD", label: "USD ($)" },
  { value: "EUR", label: "EUR (€)" },
  { value: "HKD", label: "HKD (HK$)" },
  { value: "JPY", label: "JPY (¥)" },
];

export function SetupStepWorkspace({
  mode,
  onModeChange,
  presets,
  selectedPresetId,
  onSelectPreset,
  orgName,
  onOrgNameChange,
  baseCurrency,
  onBaseCurrencyChange,
  timezone,
  onTimezoneChange,
  error,
  orgRequiredMsg,
  orgNameInputRef,
  toneLocale,
  isZh,
  labels,
  onNext,
}: {
  mode: OrgMode;
  onModeChange: (next: OrgMode) => void;
  presets?: ReadonlyArray<ExtensionPreset>;
  selectedPresetId?: string;
  onSelectPreset?: (presetId: string) => void;
  orgName: string;
  onOrgNameChange: (val: string) => void;
  baseCurrency: string;
  onBaseCurrencyChange: (val: string) => void;
  timezone: string;
  onTimezoneChange: (val: string) => void;
  error: string | null;
  orgRequiredMsg: string;
  orgNameInputRef: React.RefObject<HTMLInputElement | null>;
  toneLocale: ToneLocale;
  isZh: boolean;
  labels: {
    step1Title: string;
    opcTitle: string;
    enterpriseTitle: string;
    orgName: string;
    orgNamePlaceholder: string;
    next: string;
  };
  onNext: () => void;
}) {
  const [regionOpen, setRegionOpen] = useState(false);

  const modeOptions = useMemo<ReadonlyArray<ToneRadioOption<OrgMode>>>(
    () => [
      {
        value: "opc",
        label: labels.opcTitle,
        icon: <User className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
      },
      {
        value: "enterprise",
        label: labels.enterpriseTitle,
        icon: <Building2 className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
      },
    ],
    [labels.enterpriseTitle, labels.opcTitle],
  );

  return (
    <div className="space-y-5">
      <ToneRadioGroup
        variant="cards"
        orientation="horizontal"
        ariaLabel={labels.step1Title}
        locale={toneLocale}
        value={mode}
        onValueChange={onModeChange}
        options={modeOptions}
        className="[&_[role=radiogroup]]:sm:grid-cols-2"
      />

      <ToneCollapse open={mode === "enterprise"}>
        <ToneField
          htmlFor="setup-org-name"
          label={labels.orgName}
          required
          invalid={error === orgRequiredMsg}
        >
          <ToneInput
            ref={orgNameInputRef}
            id="setup-org-name"
            value={orgName}
            onChange={(e) => onOrgNameChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !isImeComposing(e)) {
                e.preventDefault();
                onNext();
              }
            }}
            placeholder={labels.orgNamePlaceholder}
          />
        </ToneField>
      </ToneCollapse>

      {presets && selectedPresetId !== undefined && onSelectPreset && (
        <SetupStepPreset
          mode={mode}
          presets={presets}
          selectedPresetId={selectedPresetId}
          onSelectPreset={onSelectPreset}
        />
      )}

      {/* Collapsible Currency & Timezone Confirmation */}
      <ToneCard variant="subtle" radius="md" className="px-3 py-2">
        <ToneCollapsible
          open={regionOpen}
          onOpenChange={setRegionOpen}
          trigger={
            <span className="inline-flex min-w-0 items-center gap-1.5 text-left text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
              <Globe2
                className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span className="min-w-0 break-words">
                {isZh
                  ? `结算币种与时区（${baseCurrency} · ${timezone}）`
                  : `Currency & Timezone (${baseCurrency} · ${timezone})`}
              </span>
            </span>
          }
        >
          <div className="grid gap-3 pt-2.5 sm:grid-cols-2">
            <ToneField htmlFor="setup-currency" label={isZh ? "结算本位币" : "Base Currency"}>
              <ToneSelect
                id="setup-currency"
                size="sm"
                value={baseCurrency}
                onValueChange={onBaseCurrencyChange}
                options={CURRENCY_OPTIONS}
                aria-label={isZh ? "结算本位币" : "Base Currency"}
              />
            </ToneField>
            <ToneField htmlFor="setup-timezone" label={isZh ? "默认时区" : "Timezone"}>
              <ToneInput
                id="setup-timezone"
                size="sm"
                value={timezone}
                onChange={(e) => onTimezoneChange(e.target.value)}
                className="font-mono"
              />
            </ToneField>
          </div>
        </ToneCollapsible>
      </ToneCard>

      <div className="flex items-center justify-end pt-1">
        <ToneButton variant="primary" size="md" className="tone-pressable" onClick={onNext}>
          {labels.next}
          <ArrowRight className="h-4 w-4" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        </ToneButton>
      </div>
    </div>
  );
}

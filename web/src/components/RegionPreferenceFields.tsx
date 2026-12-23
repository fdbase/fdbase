import { type ReactNode, useMemo } from "react";

import { ToneField } from "@/components/ui/field";
import { ToneSelect } from "@/components/ui/select";
import type { AppLocale } from "@/lib/brand";
import { buildCurrencyOptions, buildTimezoneOptions } from "@/lib/locale-defaults";
import { toneCn } from "@/lib/tone-cn";

export interface RegionPreferenceFieldsProps {
  currency: string;
  timezone: string;
  onCurrencyChange: (value: string) => void;
  onTimezoneChange: (value: string) => void;
  idPrefix: string;
  currencyLabel: string;
  timezoneLabel: string;
  locale: AppLocale;
  layout?: "grid" | "row";
  action?: ReactNode;
  className?: string;
}

/**
 * Shared Currency + Timezone selector pair reused across SetupView and SettingsView.
 */
export function RegionPreferenceFields({
  currency,
  timezone,
  onCurrencyChange,
  onTimezoneChange,
  idPrefix,
  currencyLabel,
  timezoneLabel,
  locale,
  layout = "grid",
  action,
  className,
}: RegionPreferenceFieldsProps) {
  const currencyOptions = useMemo(() => buildCurrencyOptions(currency, locale), [currency, locale]);
  const timezoneOptions = useMemo(() => buildTimezoneOptions(timezone, locale), [timezone, locale]);

  const currencyId = `${idPrefix}-currency`;
  const timezoneId = `${idPrefix}-timezone`;
  const isRow = layout === "row";

  return (
    <div
      className={toneCn(
        isRow ? "flex flex-col gap-3 sm:flex-row sm:items-end" : "grid gap-3 sm:grid-cols-2",
        className,
      )}
    >
      <ToneField htmlFor={currencyId} label={currencyLabel} className={toneCn(isRow && "flex-1")}>
        <ToneSelect
          id={currencyId}
          value={currency}
          onValueChange={onCurrencyChange}
          options={currencyOptions}
          aria-label={currencyLabel}
        />
      </ToneField>

      <ToneField htmlFor={timezoneId} label={timezoneLabel} className={toneCn(isRow && "flex-1")}>
        <ToneSelect
          id={timezoneId}
          value={timezone}
          onValueChange={onTimezoneChange}
          options={timezoneOptions}
          aria-label={timezoneLabel}
        />
      </ToneField>

      {action}
    </div>
  );
}

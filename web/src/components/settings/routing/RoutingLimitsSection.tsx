import { ToneField } from "@/components/ui/field";
import { ToneMeter } from "@/components/ui/meter";
import { ToneNumberField } from "@/components/ui/number-field";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import type { AliasTodayUsage } from "@/lib/api-settings-ops";
import { useI18n } from "@/lib/i18n";

import { type AliasSlotDraft, formatBudgetMeterValue } from "./routing-utils";

export interface RoutingLimitsSectionProps {
  aliasKey: string;
  draft: AliasSlotDraft;
  currencyOptions: ReadonlyArray<ToneSelectOption>;
  todayUsage?: AliasTodayUsage | null;
  onUpdateDraft: (updater: (prev: AliasSlotDraft) => AliasSlotDraft) => void;
}

export function RoutingLimitsSection({
  aliasKey,
  draft,
  currencyOptions,
  todayUsage,
  onUpdateDraft,
}: RoutingLimitsSectionProps) {
  const { locale, toneLocale, t } = useI18n();
  const isZh = locale === "zh-CN";

  return (
    <>
      <div className="grid grid-cols-2 gap-3 pt-2 sm:grid-cols-4">
        <ToneField controlId={`rpm-${aliasKey}`} label={t("fabric.routing.rateLimitRpm")}>
          <ToneNumberField
            id={`rpm-${aliasKey}`}
            size="sm"
            layout="stacked"
            min={1}
            step={10}
            value={draft.rate_limit_rpm.trim() ? Number(draft.rate_limit_rpm) : null}
            onValueChange={(val) =>
              onUpdateDraft((prev) => ({
                ...prev,
                rate_limit_rpm: val === null ? "" : String(val),
              }))
            }
            placeholder="60"
            locale={toneLocale}
          />
        </ToneField>
        <ToneField controlId={`tpm-${aliasKey}`} label={t("fabric.routing.rateLimitTpm")}>
          <ToneNumberField
            id={`tpm-${aliasKey}`}
            size="sm"
            layout="stacked"
            min={1000}
            step={10000}
            value={draft.rate_limit_tpm.trim() ? Number(draft.rate_limit_tpm) : null}
            onValueChange={(val) =>
              onUpdateDraft((prev) => ({
                ...prev,
                rate_limit_tpm: val === null ? "" : String(val),
              }))
            }
            placeholder="100000"
            locale={toneLocale}
          />
        </ToneField>
        <ToneField controlId={`budget-${aliasKey}`} label={t("fabric.routing.dailyBudget")}>
          <ToneNumberField
            id={`budget-${aliasKey}`}
            size="sm"
            layout="stacked"
            min={0}
            step={0.5}
            value={draft.daily_budget_units.trim() ? Number(draft.daily_budget_units) : null}
            onValueChange={(val) =>
              onUpdateDraft((prev) => ({
                ...prev,
                daily_budget_units: val === null ? "" : String(val),
              }))
            }
            placeholder="20"
            locale={toneLocale}
          />
        </ToneField>
        <ToneField controlId={`curr-${aliasKey}`} label={t("fabric.routing.currency")}>
          <ToneSelect
            id={`curr-${aliasKey}`}
            size="sm"
            value={draft.pricing_currency}
            onValueChange={(val) => onUpdateDraft((prev) => ({ ...prev, pricing_currency: val }))}
            options={currencyOptions}
            aria-label={t("fabric.routing.currency")}
          />
        </ToneField>
      </div>
      {todayUsage && (todayUsage.daily_budget_micros ?? 0) > 0 && (
        <div className="mt-3 border-t border-[var(--tone-border-subtle)] pt-3">
          <ToneMeter
            value={todayUsage.cost_micros}
            min={0}
            max={todayUsage.daily_budget_micros ?? 1}
            tone="usage"
            size="sm"
            label={isZh ? "今日预算已消耗" : "Today's Budget Used"}
            formatValue={() => formatBudgetMeterValue(todayUsage, draft.pricing_currency)}
            locale={toneLocale}
          />
        </div>
      )}
    </>
  );
}

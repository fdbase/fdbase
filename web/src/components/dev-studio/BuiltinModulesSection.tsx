import { Lock } from "lucide-react";

import type { BuiltinModuleItem } from "@/api/extensions-control";
import { ToneBadge } from "@/components/ui/badge";
import { ToneCard, ToneCardContent } from "@/components/ui/card";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSwitch } from "@/components/ui/switch";
import { useI18n } from "@/lib/i18n";

import { resolveBuiltinModuleDesc, resolveBuiltinModuleLabel } from "./extension-module-labels";

export interface BuiltinModulesSectionProps {
  modules: ReadonlyArray<BuiltinModuleItem>;
  canManage: boolean;
  togglingSlug: string | null;
  onToggle: (mod: BuiltinModuleItem, nextEnabled: boolean) => void;
}

export function BuiltinModulesSection({
  modules,
  canManage,
  togglingSlug,
  onToggle,
}: BuiltinModulesSectionProps) {
  const { locale, toneLocale, t } = useI18n();

  if (modules.length === 0) return null;

  return (
    <section aria-label={t("ext.center.builtinSectionTitle")} className="space-y-3">
      <div className="space-y-0.5">
        <h2 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
          {t("ext.center.builtinSectionTitle")}
        </h2>
        <p className="tn-prose-cjk text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
          {t("ext.center.builtinSectionDesc")}
        </p>
      </div>

      <div className="grid min-w-0 gap-2.5 md:grid-cols-2">
        {modules.map((mod) => {
          const title = resolveBuiltinModuleLabel(mod.slug, locale, t, mod);
          const desc = resolveBuiltinModuleDesc(mod.slug, locale, t, mod);
          const busy = togglingSlug === mod.slug;

          return (
            <ToneCard key={mod.slug} className="min-w-0">
              <ToneCardContent className="flex min-w-0 items-center justify-between gap-3 p-3.5">
                <div className="min-w-0 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="truncate text-[length:var(--tone-text-caption)] font-semibold text-[var(--tone-ink)]">
                      {title}
                    </span>
                    {mod.core_locked && (
                      <ToneBadge
                        tone="neutral"
                        icon={<Lock strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />}
                      >
                        {t("ext.center.builtinCoreLocked")}
                      </ToneBadge>
                    )}
                  </div>
                  {desc && (
                    <p className="tn-prose-cjk line-clamp-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      {desc}
                    </p>
                  )}
                </div>

                <div className="shrink-0">
                  <ToneSwitch
                    size="sm"
                    locale={toneLocale}
                    checked={mod.enabled}
                    disabled={mod.core_locked || !canManage || busy}
                    aria-label={t("ext.center.builtinToggleAria", { name: title })}
                    onCheckedChange={(checked) => onToggle(mod, checked)}
                  />
                </div>
              </ToneCardContent>
            </ToneCard>
          );
        })}
      </div>
    </section>
  );
}

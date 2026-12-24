import { Server } from "lucide-react";

import { FdbaseMark } from "@/components/FdbaseMark";
import { ToneButton } from "@/components/ui/button";
import { ToneScrollHeader } from "@/components/ui/glass";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneLocaleSwitcher } from "@/components/ui/locale-switcher";
import { ToneProgress } from "@/components/ui/progress";
import type { ToneStatefulButtonStatus } from "@/components/ui/stateful-button";
import { ToneStepper, type ToneStepperStep } from "@/components/ui/stepper";
import { SetupHeroIllustration } from "@/components/visuals/WorkspaceIllustrations";
import type { AppLocale } from "@/lib/brand";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";

import { LOCALE_OPTIONS, type SetupStep } from "./setup-utils";

export interface SetupBrandSidebarProps {
  brandName: string;
  step: SetupStep;
  stepperSteps: ReadonlyArray<ToneStepperStep>;
  submitting: boolean;
  finishStatus: ToneStatefulButtonStatus;
  macDesktop: boolean;
  onStepClick: (index: number) => void;
}

export function SetupBrandSidebar({
  brandName,
  step,
  stepperSteps,
  submitting,
  finishStatus,
  macDesktop,
  onStepClick,
}: SetupBrandSidebarProps) {
  const { t } = useI18n();

  return (
    <aside className="relative hidden overflow-hidden border-r border-[var(--tone-border)] bg-[var(--tone-bg-surface)] lg:col-span-5 lg:flex lg:h-full lg:flex-col lg:justify-between">
      <img
        src="/brand-hero-light.jpg"
        alt=""
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 h-full w-full object-cover object-center opacity-55 select-none dark:hidden"
      />
      <img
        src="/brand-hero-dark.jpg"
        alt=""
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 hidden h-full w-full object-cover object-center opacity-65 select-none dark:block"
      />
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-gradient-to-b from-[var(--tone-bg-surface)]/80 via-[var(--tone-bg-surface)]/35 to-[var(--tone-bg-surface)]/95"
      />

      <div
        className={toneCn(
          "relative z-10 flex items-center gap-2.5 px-7",
          macDesktop ? "desktop-drag-region pt-10" : "pt-6",
        )}
      >
        <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] shadow-[var(--tone-shadow-xs)]">
          <FdbaseMark
            size={20}
            animated
            state={submitting ? "thinking" : finishStatus === "success" ? "success" : "idle"}
          />
        </div>
        <div className="truncate text-[length:var(--tone-text-base)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
          {brandName}
        </div>
      </div>

      <div className="relative z-10 flex flex-1 items-center justify-center px-7 py-4">
        <SetupHeroIllustration
          size="lg"
          animated
          className="tone-view-enter max-w-[260px] opacity-95"
        />
      </div>

      <nav aria-label={t("setup.stepIndicator", { step })} className="relative z-10 px-7 pb-7">
        <ToneStepper
          orientation="vertical"
          steps={stepperSteps}
          currentIndex={step - 1}
          onStepClick={onStepClick}
        />
      </nav>
    </aside>
  );
}

export interface SetupTopChromeProps {
  brandName: string;
  step: SetupStep;
  submitting: boolean;
  finishStatus: ToneStatefulButtonStatus;
  inDesktop: boolean;
  macDesktop: boolean;
  hasTopChrome: boolean;
  desktopServerLabel: string;
  localeReady: boolean;
  onSwitchServer: () => void;
  onLocaleChange: (next: AppLocale) => void;
}

export function SetupTopChrome({
  brandName,
  step,
  submitting,
  finishStatus,
  inDesktop,
  macDesktop,
  hasTopChrome,
  desktopServerLabel,
  localeReady,
  onSwitchServer,
  onLocaleChange,
}: SetupTopChromeProps) {
  const { locale, toneLocale, t } = useI18n();

  return (
    <>
      <ToneScrollHeader
        sticky
        blur
        threshold={8}
        className={toneCn(
          "flex-col items-stretch px-4 pt-[max(0.75rem,var(--tone-safe-top))] pb-3 lg:hidden",
          inDesktop && "desktop-drag-region",
          macDesktop && "pl-[84px]",
        )}
      >
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <FdbaseMark
              size={22}
              tone="ink"
              animated
              state={submitting ? "thinking" : finishStatus === "success" ? "success" : "idle"}
            />
            <div className="truncate text-[length:var(--tone-text-caption)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
              {brandName}
            </div>
          </div>
          <div className="desktop-no-drag flex items-center gap-1.5">
            {inDesktop && !hasTopChrome && (
              <ToneButton variant="ghost" size="xs" onClick={onSwitchServer}>
                <Server
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("desktop.switchServer")}
              </ToneButton>
            )}
            <ToneLocaleSwitcher
              key={`setup-locale-m-${localeReady ? "ready" : "boot"}`}
              variant="segmented"
              size="sm"
              ariaLabel={t("common.language")}
              locale={toneLocale}
              locales={LOCALE_OPTIONS}
              value={locale}
              onValueChange={(next) => onLocaleChange(next as AppLocale)}
            />
          </div>
        </div>
        <ToneProgress
          value={step}
          max={3}
          size="sm"
          ariaLabel={t("setup.stepIndicator", { step })}
          locale={toneLocale}
          className="mt-2.5"
        />
      </ToneScrollHeader>

      <div
        className={toneCn(
          "hidden items-center justify-end gap-2 px-8 lg:flex xl:px-12",
          inDesktop && "desktop-drag-region",
          macDesktop ? "pt-8" : "pt-6",
        )}
      >
        <div className="desktop-no-drag flex items-center gap-2">
          {inDesktop && !hasTopChrome && (
            <ToneButton
              variant="ghost"
              size="sm"
              onClick={onSwitchServer}
              className="max-w-[220px] gap-1.5 font-normal text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
            >
              <Server
                className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span className="truncate">
                {desktopServerLabel
                  ? `${desktopServerLabel} · ${t("desktop.switchServer")}`
                  : t("desktop.switchServer")}
              </span>
            </ToneButton>
          )}
          <ToneLocaleSwitcher
            key={`setup-locale-d-${localeReady ? "ready" : "boot"}`}
            variant="segmented"
            size="sm"
            ariaLabel={t("common.language")}
            locale={toneLocale}
            locales={LOCALE_OPTIONS}
            value={locale}
            onValueChange={(next) => onLocaleChange(next as AppLocale)}
          />
        </div>
      </div>
    </>
  );
}

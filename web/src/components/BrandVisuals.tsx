import { toneCn } from "@/lib/tone-cn";

import { FdbaseMark } from "./FdbaseMark";
import { SetupHeroIllustration } from "./visuals/WorkspaceIllustrations";

export interface LoginBrandPanelProps {
  brandName: string;
  locale?: "zh-CN" | "en";
  macDesktop?: boolean;
  /** "editorial" pairs the Light Sand / Dark Obsidian hardware artwork; "vector" renders the pure architectural SVG stage. */
  variant?: "editorial" | "vector";
  className?: string;
}

/**
 * Commercial editorial brand panel for LoginView (Tone UI v1.3).
 * Pairs bespoke Light Sand & Dark Obsidian 3D architectural hardware monolith artwork
 * (or pure architectural vector stage) with the FDBase Triple-Concentric Dual-Arc lockup.
 */
export function LoginBrandPanel({
  brandName,
  macDesktop = false,
  variant = "editorial",
  className,
}: LoginBrandPanelProps) {
  return (
    <div
      data-brand-panel={variant}
      className={toneCn(
        "relative hidden overflow-hidden rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] lg:flex lg:min-h-[468px] lg:flex-col lg:justify-between",
        className,
      )}
    >
      {variant === "editorial" ? (
        <>
          <img
            src="/brand-hero-light.jpg"
            alt=""
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 h-full w-full object-cover object-center select-none dark:hidden"
          />
          <img
            src="/brand-hero-dark.jpg"
            alt=""
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 hidden h-full w-full object-cover object-center select-none dark:block"
          />

          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 bg-gradient-to-b from-[var(--tone-bg-surface)]/55 via-transparent to-[var(--tone-bg-surface)]/75"
          />
        </>
      ) : (
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[var(--tone-bg-subtle)]"
        >
          <SetupHeroIllustration size="lg" animated className="h-auto w-[82%] max-w-[300px]" />
        </div>
      )}

      <div
        className={toneCn(
          "relative z-10 flex items-center px-6 pb-6",
          macDesktop ? "desktop-drag-region pt-10" : "pt-6",
        )}
      >
        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] shadow-[var(--tone-shadow-xs)]">
            <FdbaseMark size={20} animated state="idle" />
          </div>
          <span className="text-[length:var(--tone-text-base)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
            {brandName}
          </span>
        </div>
      </div>
    </div>
  );
}

export interface BrandLaunchHeroProps {
  size?: "sm" | "md" | "lg";
  animated?: boolean;
  className?: string;
}

/**
 * Minimal architectural FDBase OS launch hero visual for Setup / Onboarding / Empty launch stages.
 */
export function BrandLaunchHero({ size = "lg", animated = true, className }: BrandLaunchHeroProps) {
  return (
    <div
      data-brand-launch-hero="true"
      className={toneCn("inline-flex items-center justify-center", className)}
    >
      <SetupHeroIllustration size={size} animated={animated} />
    </div>
  );
}

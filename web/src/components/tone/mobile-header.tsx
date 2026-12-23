"use client";

/* @tone-ui-primitive */

import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { toneCn } from "@/lib/tone-cn";
import type { ToneLocale } from "@/lib/tone-format";
import { ToneGlassSurfaceProvider, useToneGlassContext, useToneLocale } from "@/lib/tone-runtime";
import { ChevronLeft } from "lucide-react";
import * as React from "react";

function ToneEdgeBlurLayer({ edge }: { edge: "top" | "bottom" }) {
  return (
    <div
      aria-hidden="true"
      className={edge === "top" ? "tone-edge-blur-top" : "tone-edge-blur-bottom"}
    >
      <span className="tone-edge-blur-slice" />
      <span className="tone-edge-blur-slice" />
      <span className="tone-edge-blur-slice" />
      <span className="tone-edge-blur-slice" />
    </div>
  );
}

export interface ToneMobileHeaderProps {
  title: React.ReactNode;
  subtitle?: React.ReactNode;
  left?: React.ReactNode;
  right?: React.ReactNode;
  /** Renders a touch-friendly back button when `left` is omitted */
  onBack?: () => void;
  /** Makes the header title interactive (e.g. room/workspace switcher) */
  onTitleClick?: () => void;
  backLabel?: string;
  align?: "center" | "left";
  sticky?: boolean;
  bordered?: boolean;
  safeTop?: boolean;
  /** Anchor this header during View Transitions via `.tone-vt-persist-header` */
  persistViewTransition?: boolean;
  locale?: ToneLocale;
  className?: string;
}

export function ToneMobileHeader({
  title,
  subtitle,
  left,
  right,
  onBack,
  onTitleClick,
  backLabel,
  align,
  sticky = true,
  bordered = true,
  safeTop = false,
  persistViewTransition = false,
  locale,
  className = "",
}: ToneMobileHeaderProps) {
  const contextLocale = useToneLocale();
  const activeLocale = locale ?? contextLocale;
  const isZh = activeLocale === "zh" || activeLocale === "zh-tw";
  const resolvedBackLabel = backLabel ?? (isZh ? "返回" : "Back");
  const { insideGlass } = useToneGlassContext();
  const vtHeaderClass = persistViewTransition ? "tone-vt-persist-header" : "";

  const leftNode =
    left ??
    (onBack ? (
      <button
        type="button"
        onClick={onBack}
        aria-label={resolvedBackLabel}
        className="tone-focus tone-tap-highlight-none tone-pressable inline-flex h-11 min-w-[44px] cursor-pointer items-center justify-start gap-0.5 rounded-[var(--tone-radius-md)] px-1 text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)]"
      >
        <ChevronLeft
          size={18}
          strokeWidth={TONE_ICON_STROKE}
          absoluteStrokeWidth
          className="tone-rtl-flip"
        />
      </button>
    ) : null);

  const effectiveAlign = align ?? (leftNode ? "center" : "left");

  const renderTitleBlock = (centered: boolean) => {
    const body = (
      <>
        <div
          style={{ fontSize: "var(--tone-text-base)" }}
          className="truncate font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]"
        >
          {title}
        </div>
        {subtitle && (
          <div
            style={{ fontSize: "var(--tone-text-xs)" }}
            className="truncate leading-tight text-[var(--tone-ink-muted)]"
          >
            {subtitle}
          </div>
        )}
      </>
    );

    if (onTitleClick) {
      return (
        <button
          type="button"
          onClick={onTitleClick}
          className={[
            "tone-focus tone-tap-highlight-none tone-pressable inline-flex min-h-[44px] max-w-full cursor-pointer flex-col justify-center rounded-[var(--tone-radius-md)] px-1.5 py-0.5 hover:bg-[var(--tone-bg-hover)]",
            centered ? "mx-auto items-center text-center" : "items-start text-start",
          ].join(" ")}
        >
          {body}
        </button>
      );
    }

    return body;
  };

  const headerContent =
    effectiveAlign === "center" ? (
      <>
        <div className="flex min-w-[44px] shrink-0 items-center justify-start">{leftNode}</div>
        <div className="min-w-0 flex-1 text-center">{renderTitleBlock(true)}</div>
        <div className="flex min-w-[44px] shrink-0 items-center justify-end gap-1">{right}</div>
      </>
    ) : (
      <>
        {leftNode && <div className="flex shrink-0 items-center">{leftNode}</div>}
        <div className="min-w-0 flex-1">{renderTitleBlock(false)}</div>
        {right && <div className="flex shrink-0 items-center justify-end gap-1">{right}</div>}
      </>
    );

  return (
    <header
      data-slot="tone-mobile-header"
      data-tone-surface={insideGlass ? "solid" : undefined}
      data-tone-glass-surface={!insideGlass ? "true" : undefined}
      data-tone-glass-edge="bar"
      style={{
        minHeight: safeTop
          ? "calc(var(--tone-mobile-header-h) + var(--tone-safe-top))"
          : "var(--tone-mobile-header-h)",
        color: "var(--tone-ink)",
      }}
      className={toneCn(
        "isolate z-[var(--tone-z-header)] flex w-full items-center gap-2 py-1 pl-[max(12px,var(--tone-safe-left))] pr-[max(12px,var(--tone-safe-right))]",
        insideGlass ? "bg-[var(--tone-bg-surface)]" : "tone-glass-bar",
        sticky ? "sticky top-0" : "relative",
        bordered && "border-b border-[var(--tone-rail)]",
        safeTop && "pt-[max(4px,var(--tone-safe-top))]",
        vtHeaderClass,
        className,
      )}
    >
      {!insideGlass && <ToneEdgeBlurLayer edge="top" />}
      <ToneGlassSurfaceProvider tier="bar">{headerContent}</ToneGlassSurfaceProvider>
    </header>
  );
}

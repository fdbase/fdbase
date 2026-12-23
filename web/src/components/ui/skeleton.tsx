"use client";
/* @tone-ui-primitive */

import * as React from "react";
import { toneCn } from "@/lib/tone-cn";

export interface ToneSkeletonProps extends React.HTMLAttributes<HTMLDivElement> {
  rounded?: "sm" | "md" | "lg" | "full";
  variant?: "default" | "text" | "circle" | "pill";
  lines?: number;
}

export const ToneSkeleton = React.forwardRef<HTMLDivElement, ToneSkeletonProps>(
  function ToneSkeleton(
    { className = "", rounded = "md", variant = "default", lines = 3, ...rest },
    ref,
  ) {
    const rClass = {
      sm: "rounded-[var(--tone-radius-sm)]",
      md: "rounded-[var(--tone-radius-md)]",
      lg: "rounded-[var(--tone-radius-lg)]",
      full: "rounded-[var(--tone-radius-pill)]",
    }[rounded];

    if (variant === "text") {
      const safeLines = Number.isFinite(lines) ? lines : 3;
      const count = Math.max(1, Math.min(8, Math.round(safeLines)));
      return (
        <div
          ref={ref}
          aria-hidden="true"
          data-slot="skeleton"
          data-variant="text"
          className={toneCn("w-full space-y-2", className)}
          {...rest}
        >
          {Array.from({ length: count }, (_, idx) => (
            <div
              key={idx}
              data-variant={rounded === "full" ? "pill" : undefined}
              style={{
                // Coordinate multi-line shimmer wave smoothly from top to bottom
                ["--tone-skel-delay" as string]: `${Math.min(idx, 5) * 90}ms`,
              }}
              className={toneCn(
                "tone-skeleton h-3.5 after:opacity-80",
                rClass,
                idx === count - 1 && count > 1 ? "w-3/4" : "w-full",
              )}
            />
          ))}
        </div>
      );
    }

    if (variant === "circle") {
      return (
        <div
          ref={ref}
          aria-hidden="true"
          data-slot="skeleton"
          data-variant="circle"
          className={toneCn("tone-skeleton h-10 w-10 shrink-0 rounded-full", className)}
          {...rest}
        />
      );
    }

    const isPill = variant === "pill" || rounded === "full";

    return (
      <div
        ref={ref}
        aria-hidden="true"
        data-slot="skeleton"
        data-variant={isPill ? "pill" : "default"}
        className={toneCn(
          "tone-skeleton h-4 w-full after:opacity-80",
          isPill ? "rounded-[var(--tone-radius-pill)]" : rClass,
          className,
        )}
        {...rest}
      />
    );
  },
);

ToneSkeleton.displayName = "ToneSkeleton";

export const Skeleton = ToneSkeleton;
export type SkeletonProps = ToneSkeletonProps;

export interface ToneDelayedLoadingOptions {
  /** Delay before showing the skeleton placeholder so fast loads never flash. Defaults to 200ms. */
  delayMs?: number;
  /** Minimum time the skeleton stays visible once shown to avoid flicker. Defaults to 300ms. */
  minDurationMs?: number;
}

/**
 * SSR-safe anti-flicker loading state hook.
 * Fast requests (< `delayMs`) never expose the skeleton; once revealed,
 * it stays visible for at least `minDurationMs` before revealing content.
 */
export function useToneDelayedLoading(
  loading: boolean,
  options: ToneDelayedLoadingOptions = {},
): boolean {
  const { delayMs = 200, minDurationMs = 300 } = options;
  const safeDelay = Number.isFinite(delayMs) ? Math.max(0, delayMs) : 200;
  const safeMinDuration = Number.isFinite(minDurationMs) ? Math.max(0, minDurationMs) : 300;

  const [visible, setVisible] = React.useState<boolean>(() => loading && safeDelay <= 0);
  const shownAtRef = React.useRef<number | null>(null);

  React.useEffect(() => {
    if (loading) {
      if (visible) {
        if (shownAtRef.current === null) {
          shownAtRef.current = Date.now();
        }
        return;
      }
      if (safeDelay <= 0) {
        shownAtRef.current = Date.now();
        setVisible(true);
        return;
      }
      const delayTimer = setTimeout(() => {
        shownAtRef.current = Date.now();
        setVisible(true);
      }, safeDelay);
      return () => {
        clearTimeout(delayTimer);
      };
    }

    if (!visible) {
      shownAtRef.current = null;
      return;
    }

    const elapsed =
      shownAtRef.current === null ? safeMinDuration : Math.max(0, Date.now() - shownAtRef.current);
    const remaining = safeMinDuration - elapsed;

    if (remaining <= 0) {
      shownAtRef.current = null;
      setVisible(false);
      return;
    }

    const holdTimer = setTimeout(() => {
      shownAtRef.current = null;
      setVisible(false);
    }, remaining);
    return () => {
      clearTimeout(holdTimer);
    };
  }, [loading, visible, safeDelay, safeMinDuration]);

  return visible;
}

export interface ToneSkeletonRegionProps extends React.HTMLAttributes<HTMLDivElement> {
  loading: boolean;
  fallback: React.ReactNode;
  children: React.ReactNode;
  delayMs?: number;
  minDurationMs?: number;
  /** Accessible status text announced when skeleton is visible. Pass `""` to omit. */
  label?: string;
}

export const ToneSkeletonRegion = React.forwardRef<HTMLDivElement, ToneSkeletonRegionProps>(
  function ToneSkeletonRegion(
    {
      loading,
      fallback,
      children,
      delayMs,
      minDurationMs,
      label = "Loading…",
      className,
      role,
      "aria-live": ariaLive,
      "aria-busy": _ignoredAriaBusy,
      ...rest
    },
    ref,
  ) {
    const showSkeleton = useToneDelayedLoading(loading, { delayMs, minDurationMs });
    const [prevShowSkeleton, setPrevShowSkeleton] = React.useState(showSkeleton);
    const [shouldFadeIn, setShouldFadeIn] = React.useState(false);

    if (showSkeleton !== prevShowSkeleton) {
      setPrevShowSkeleton(showSkeleton);
      setShouldFadeIn(!showSkeleton);
    }

    return (
      <div
        ref={ref}
        {...rest}
        data-slot="skeleton-region"
        data-state={showSkeleton ? "loading" : loading ? "pending" : "ready"}
        aria-busy={loading || undefined}
        role={showSkeleton ? "status" : role}
        aria-live={showSkeleton ? "polite" : ariaLive}
        className={className || undefined}
      >
        {showSkeleton ? (
          <React.Fragment key="skeleton">
            {fallback}
            {label !== "" ? <span className="sr-only">{label}</span> : null}
          </React.Fragment>
        ) : (
          <div key="content" className={shouldFadeIn ? "tone-skeleton-fade-in" : undefined}>
            {children}
          </div>
        )}
      </div>
    );
  },
);

ToneSkeletonRegion.displayName = "ToneSkeletonRegion";

export const SkeletonRegion = ToneSkeletonRegion;
export type SkeletonRegionProps = ToneSkeletonRegionProps;

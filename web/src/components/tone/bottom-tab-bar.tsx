"use client";

/* @tone-ui-primitive */

import { toneCn } from "@/lib/tone-cn";
import { resolveToneLocaleDirection, type ToneLocale } from "@/lib/tone-format";
import { resolveToneTransition, TONE_SPRING_SNAPPY } from "@/lib/tone-motion";
import {
  ToneGlassSurfaceProvider,
  triggerToneHaptic,
  useToneGlassContext,
  useToneLocale,
  useToneMotionMode,
} from "@/lib/tone-runtime";
import { LayoutGroup, motion } from "motion/react";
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

export interface ToneBottomTabItem {
  id: string;
  label: string;
  icon: React.ReactNode;
  badge?: number | boolean;
  disabled?: boolean;
}

export interface ToneBottomTabBarProps {
  items: ReadonlyArray<ToneBottomTabItem>;
  activeId: string;
  onChange: (id: string) => void;
  position?: "fixed" | "sticky" | "static";
  /** Anchor bottom navigation bar during View Transitions */
  persistViewTransition?: boolean;
  ariaLabel?: string;
  locale?: ToneLocale;
  className?: string;
}

export function ToneBottomTabBar({
  items,
  activeId,
  onChange,
  position = "sticky",
  persistViewTransition = false,
  ariaLabel,
  locale,
  className = "",
}: ToneBottomTabBarProps) {
  const barId = React.useId();
  const contextLocale = useToneLocale();
  const activeLocale = locale ?? contextLocale;
  const isZh = activeLocale === "zh" || activeLocale === "zh-tw";
  const isRtl = resolveToneLocaleDirection(activeLocale) === "rtl";
  const resolvedAriaLabel = ariaLabel ?? (isZh ? "主导航" : "Main navigation");
  const motionMode = useToneMotionMode();
  const pillSpringTx = resolveToneTransition(TONE_SPRING_SNAPPY, motionMode);
  const { insideGlass } = useToneGlassContext();
  const vtTabBarClass = persistViewTransition ? "tone-vt-persist-sidebar" : "";
  const tabRefs = React.useRef<Array<HTMLButtonElement | null>>([]);

  const selectTab = React.useCallback(
    (id: string) => {
      if (id !== activeId) triggerToneHaptic("selection");
      onChange(id);
    },
    [activeId, onChange],
  );

  const handleTabListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const enabledIndices = items
      .map((item, idx) => (item.disabled ? -1 : idx))
      .filter((idx) => idx >= 0);
    if (enabledIndices.length === 0) return;

    const currentIdx = items.findIndex((item) => item.id === activeId);
    const currentPos = Math.max(0, enabledIndices.indexOf(currentIdx));
    let targetIdx: number | null = null;
    const forwardKey = isRtl ? "ArrowLeft" : "ArrowRight";
    const backwardKey = isRtl ? "ArrowRight" : "ArrowLeft";

    if (e.key === forwardKey) {
      targetIdx = enabledIndices[(currentPos + 1) % enabledIndices.length];
    } else if (e.key === backwardKey) {
      targetIdx = enabledIndices[(currentPos - 1 + enabledIndices.length) % enabledIndices.length];
    } else if (e.key === "Home") {
      targetIdx = enabledIndices[0];
    } else if (e.key === "End") {
      targetIdx = enabledIndices[enabledIndices.length - 1];
    }

    if (targetIdx !== null) {
      e.preventDefault();
      selectTab(items[targetIdx].id);
      tabRefs.current[targetIdx]?.focus();
    }
  };

  const firstEnabledIdx = items.findIndex((item) => !item.disabled);
  const hasActiveTab = items.some((item) => item.id === activeId && !item.disabled);

  const positionClass =
    position === "fixed"
      ? "fixed inset-x-0 bottom-0 z-[var(--tone-z-dock)]"
      : position === "sticky"
        ? "sticky bottom-0 z-[var(--tone-z-dock)]"
        : "relative";

  return (
    <LayoutGroup id={barId}>
      <div
        data-slot="tone-bottom-tab-bar"
        className={toneCn(
          positionClass,
          vtTabBarClass,
          "pointer-events-none isolate flex w-full justify-center pt-1.5 pl-[max(12px,var(--tone-safe-left))] pr-[max(12px,var(--tone-safe-right))] pb-[max(10px,calc(var(--tone-safe-bottom)+6px))]",
          className,
        )}
      >
        {position !== "static" && !insideGlass && <ToneEdgeBlurLayer edge="bottom" />}
        <nav
          data-tone-glass-host=""
          data-tone-glass-surface="true"
          aria-label={resolvedAriaLabel}
          style={{
            minHeight: "var(--tone-mobile-tabbar-h)",
            color: "var(--tone-ink)",
          }}
          className="tone-glass-floating pointer-events-auto relative w-full max-w-[380px] overflow-visible rounded-[var(--tone-radius-pill)] border p-1.5"
        >
          <ToneGlassSurfaceProvider tier="floating">
            <div
              role="tablist"
              onKeyDown={handleTabListKeyDown}
              style={{
                gridTemplateColumns: `repeat(${Math.max(1, items.length)}, minmax(0, 1fr))`,
              }}
              className="relative z-10 grid items-stretch gap-1"
            >
              {items.map((item, idx) => {
                const active = item.id === activeId;
                const isFocusable = active || (!hasActiveTab && idx === firstEnabledIdx);
                return (
                  <button
                    key={item.id}
                    ref={(el) => {
                      tabRefs.current[idx] = el;
                    }}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    tabIndex={item.disabled ? -1 : isFocusable ? 0 : -1}
                    disabled={item.disabled}
                    onClick={() => selectTab(item.id)}
                    className="tone-focus tone-tap-highlight-none relative flex min-h-[44px] cursor-pointer flex-col items-center justify-center gap-0.5 rounded-[var(--tone-radius-pill)] px-1 py-1 transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] disabled:cursor-not-allowed disabled:opacity-40"
                    style={{
                      color: active ? "var(--tone-ink)" : "var(--tone-ink-secondary)",
                    }}
                  >
                    {active && (
                      <motion.span
                        layoutId={`${barId}-pill`}
                        transition={pillSpringTx}
                        className="tone-glass-pill-active pointer-events-none absolute inset-0 rounded-[var(--tone-radius-pill)]"
                      />
                    )}
                    <span className="relative z-10 flex h-5 w-5 items-center justify-center">
                      {item.icon}
                      {item.badge === true && (
                        <span
                          className="absolute -end-1 -top-0.5 h-1.5 w-1.5 rounded-full"
                          style={{ backgroundColor: "var(--tone-accent)" }}
                          aria-hidden="true"
                        />
                      )}
                      {typeof item.badge === "number" && item.badge > 0 && (
                        <span
                          style={{
                            backgroundColor: "var(--tone-accent-solid)",
                            color: "var(--tone-ink-on-accent)",
                            fontSize: "var(--tone-text-xs)",
                          }}
                          className="tone-tabular absolute -end-2.5 -top-1.5 flex h-[18px] min-w-[18px] items-center justify-center rounded-[var(--tone-radius-pill)] px-1 leading-none font-semibold"
                        >
                          {item.badge > 99 ? "99+" : item.badge}
                        </span>
                      )}
                    </span>
                    <span
                      style={{ fontSize: "var(--tone-text-xs)" }}
                      className={`relative z-10 max-w-full truncate leading-tight ${
                        active ? "font-semibold" : "font-medium"
                      }`}
                    >
                      {item.label}
                    </span>
                  </button>
                );
              })}
            </div>
          </ToneGlassSurfaceProvider>
        </nav>
      </div>
    </LayoutGroup>
  );
}

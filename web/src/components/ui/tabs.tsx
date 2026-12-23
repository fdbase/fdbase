"use client";
/* @tone-ui-primitive */

import { Tabs as BaseTabs } from "@base-ui/react/tabs";
import { LayoutGroup, m as motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { type ToneLocale, triggerToneSound } from "@/lib/tone-format";
import { TONE_SPRING_SNAPPY } from "@/lib/tone-motion";
import {
  mergeRefs,
  triggerToneHaptic,
  useToneLiquidPill,
  useToneLocale,
  useToneMotionMode,
  useToneMotionTransition,
} from "@/lib/tone-runtime";

export interface ToneTabItem<T extends string> {
  value: T;
  label: string;
  icon?: React.ReactNode;
  badge?: string | number;
  disabled?: boolean;
}

export interface ToneTabPanelProps {
  value: string;
  keepMounted?: boolean;
  className?: string;
  children?: React.ReactNode;
}

/**
 * Accessible tab panel wired to `@base-ui/react/tabs` (`role="tabpanel"`, `aria-labelledby`).
 * Place inside `<ToneTabs>` as children for full tab-to-panel ARIA linkage.
 */
export function ToneTabPanel({
  value,
  keepMounted = false,
  className = "",
  children,
}: ToneTabPanelProps) {
  return (
    <BaseTabs.Panel
      value={value}
      keepMounted={keepMounted}
      className={toneCn("tone-focus tone-tab-panel-motion min-w-0 flex-1 outline-none", className)}
    >
      {children}
    </BaseTabs.Panel>
  );
}

/**
 * Unified Tone UI tab switcher built on `@base-ui/react/tabs`.
 * Uses a single solid paper active capsule with drag-to-scrub physics (zero blur/glare),
 * `sm | md | lg` sizes, and `fullWidth` distribution with horizontal overflow edge-fade cue.
 */
export function ToneTabs<T extends string>({
  ref,
  items,
  value: controlledValue,
  defaultValue,
  onChange,
  orientation = "horizontal",
  size = "sm",
  fullWidth = false,
  sound = true,
  ariaLabel,
  "aria-label": ariaLabelAttr,
  locale: localeProp,
  className = "",
  rootClassName = "",
  children,
}: {
  ref?: React.Ref<HTMLDivElement>;
  items: ReadonlyArray<ToneTabItem<T>>;
  value?: T;
  defaultValue?: T;
  onChange?: (val: T) => void;
  orientation?: "horizontal" | "vertical";
  size?: "sm" | "md" | "lg";
  fullWidth?: boolean;
  sound?: boolean;
  ariaLabel?: string;
  "aria-label"?: string;
  locale?: ToneLocale;
  className?: string;
  rootClassName?: string;
  children?: React.ReactNode;
}) {
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh" || locale === "zh-tw";
  const resolvedAriaLabel = ariaLabelAttr ?? ariaLabel ?? (isZh ? "标签页" : "Tabs");
  const tabId = React.useId();
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const springTx = useToneMotionTransition(TONE_SPRING_SNAPPY);
  const isVertical = orientation === "vertical";

  const [uncontrolledValue, setUncontrolledValue] = React.useState<T | undefined>(
    () => defaultValue ?? items[0]?.value,
  );
  const isControlled = controlledValue !== undefined;
  const value = isControlled ? controlledValue : (uncontrolledValue ?? items[0]?.value);

  const listRef = React.useRef<HTMLDivElement | null>(null);
  const tabRefs = React.useRef<Array<HTMLElement | null>>([]);
  const [hasEndOverflow, setHasEndOverflow] = React.useState(false);

  const handleSelect = React.useCallback(
    (next: T) => {
      if (next === value) return;
      triggerToneHaptic("selection");
      if (sound) triggerToneSound("tick");
      if (!isControlled) setUncontrolledValue(next);
      onChange?.(next);
    },
    [isControlled, onChange, sound, value],
  );

  const liquidPill = useToneLiquidPill<T>({
    items,
    activeValue: value,
    enabled: !isVertical && !reduced,
    hostRef: listRef,
    itemRefs: tabRefs,
    onSelect: handleSelect,
    thresholdPx: 6,
  });

  React.useEffect(() => {
    if (isVertical || typeof window === "undefined") {
      setHasEndOverflow(false);
      return;
    }
    const el = listRef.current;
    if (!el) return;
    const check = () => {
      const remaining = el.scrollWidth - el.clientWidth - Math.abs(el.scrollLeft);
      setHasEndOverflow(remaining > 4);
    };
    check();
    el.addEventListener("scroll", check, { passive: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(check) : null;
    ro?.observe(el);
    return () => {
      el.removeEventListener("scroll", check);
      ro?.disconnect();
    };
  }, [isVertical, items.length]);

  const hasChildren = React.Children.count(children) > 0;
  const rootLayoutClass = toneCn(
    hasChildren &&
      (isVertical ? "flex flex-col gap-4 sm:flex-row sm:items-start" : "flex flex-col gap-3"),
    rootClassName,
  );

  const capsuleRadiusClass = "rounded-[var(--tone-radius-pill)]";
  const padClass =
    size === "lg"
      ? "h-[var(--tone-control-h-lg)] px-4 sm:px-5 text-[length:var(--tone-text-base)]"
      : size === "md"
        ? "h-[var(--tone-control-h-md)] px-3 sm:px-4 text-[length:var(--tone-text-caption)]"
        : "h-[var(--tone-control-h-sm)] px-2.5 sm:px-3.5 text-[length:var(--tone-text-sm)]";

  return (
    <LayoutGroup id={tabId}>
      <BaseTabs.Root
        ref={ref}
        value={value}
        orientation={orientation}
        onValueChange={(next) => {
          if (liquidPill.shouldSuppressClick()) return;
          if (typeof next === "string") {
            handleSelect(next as T);
          }
        }}
        className={toneCn("max-w-full min-w-0", rootLayoutClass)}
      >
        <BaseTabs.List
          ref={mergeRefs(listRef)}
          aria-label={resolvedAriaLabel}
          data-glass-host=""
          data-tone-glass-host=""
          style={{ fontFamily: "var(--tone-font-sans)" }}
          className={toneCn(
            "relative isolate max-w-full bg-transparent select-none",
            fullWidth && !isVertical ? "flex w-full" : "inline-flex",
            isVertical
              ? "shrink-0 flex-col items-stretch gap-1 overflow-visible py-0.5"
              : "tone-no-scrollbar items-center gap-1 overflow-x-auto px-0.5 py-1.5",
            !isVertical && hasEndOverflow && "tone-scroll-fade-r",
            className,
          )}
        >
          {!isVertical && (
            <span
              ref={liquidPill.pillRef}
              data-glass-highlight=""
              data-tone-glass-highlight=""
              aria-hidden="true"
              style={{ opacity: 0 }}
              className={toneCn(
                "tone-glass-pill-active pointer-events-none absolute top-0 left-0",
                capsuleRadiusClass,
              )}
            />
          )}
          {items.map((item, idx) => {
            const active = item.value === value;
            return (
              <BaseTabs.Tab
                key={item.value}
                ref={(el) => {
                  tabRefs.current[idx] = el;
                }}
                value={item.value}
                disabled={item.disabled}
                onPointerDown={(e) => {
                  if (item.disabled || isVertical || reduced) return;
                  liquidPill.onPointerDownItem(e, item.value);
                }}
                className={toneCn(
                  "tone-focus tone-touch-target relative inline-flex items-center gap-1.5 whitespace-nowrap transition-colors duration-[var(--tone-dur-micro)]",
                  capsuleRadiusClass,
                  isVertical
                    ? "justify-between text-start"
                    : fullWidth
                      ? "flex-1 justify-center"
                      : "shrink-0 justify-center",
                  active
                    ? "text-[var(--tone-ink)]"
                    : item.disabled
                      ? "text-[var(--tone-ink-disabled)]"
                      : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]",
                  item.disabled ? "cursor-not-allowed" : "cursor-pointer",
                  padClass,
                )}
              >
                {active && (isVertical || !liquidPill.ready) && (
                  <motion.span
                    layoutId={isVertical && !reduced ? `${tabId}-active` : undefined}
                    layoutDependency={isVertical ? value : undefined}
                    transition={isVertical && !reduced ? springTx : undefined}
                    data-glass-highlight=""
                    data-tone-glass-highlight=""
                    aria-hidden="true"
                    className={toneCn(
                      "tone-glass-pill-active pointer-events-none absolute inset-0",
                      capsuleRadiusClass,
                    )}
                  />
                )}
                <span
                  data-tone-pill-label=""
                  className="relative z-10 inline-flex items-center gap-1.5"
                >
                  {item.icon && <span className="inline-flex shrink-0">{item.icon}</span>}
                  <span className="inline-grid">
                    <span
                      aria-hidden="true"
                      className="invisible col-start-1 row-start-1 font-semibold select-none"
                    >
                      {item.label}
                    </span>
                    <span
                      className={toneCn(
                        "col-start-1 row-start-1",
                        active ? "font-semibold" : "font-medium",
                      )}
                    >
                      {item.label}
                    </span>
                  </span>
                  {item.badge !== undefined && (
                    <span className="tone-tabular shrink-0 rounded-[var(--tone-radius-pill)] bg-[var(--tone-bg-muted)] px-1.5 py-0.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                      {item.badge}
                    </span>
                  )}
                </span>
              </BaseTabs.Tab>
            );
          })}
        </BaseTabs.List>
        {children}
      </BaseTabs.Root>
    </LayoutGroup>
  );
}

export const Tabs = ToneTabs;
export const TabPanel = ToneTabPanel;
export type TabItem<T extends string> = ToneTabItem<T>;
export type TabPanelProps = ToneTabPanelProps;

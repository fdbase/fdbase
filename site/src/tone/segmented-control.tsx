/* @tone-ui-primitive */
import * as React from "react";
import { toneCn } from "./cn";
import {
  isToneZhLocale,
  mergeRefs,
  type ToneLocale,
  triggerToneHaptic,
  useToneLiquidPill,
  useToneLocale,
  useToneMotionMode,
} from "./runtime";

export interface ToneSegmentedOption<T extends string> {
  value: T;
  label: React.ReactNode;
  icon?: React.ReactNode;
  disabled?: boolean;
}

export interface ToneSegmentedControlProps<T extends string>
  extends Omit<
    React.HTMLAttributes<HTMLDivElement>,
    "defaultValue" | "onChange" | "children" | "className"
  > {
  ref?: React.Ref<HTMLDivElement>;
  options: ReadonlyArray<ToneSegmentedOption<T>>;
  value?: T;
  defaultValue?: T;
  onChange?: (value: T) => void;
  size?: "sm" | "md" | "lg";
  variant?: "floating" | "track";
  fullWidth?: boolean;
  disabled?: boolean;
  haptic?: boolean;
  /** Optional ARIA tablist wiring (e.g., when paired with a `role="tabpanel"`). */
  asTabs?: {
    idPrefix: string;
    panelId?: string;
  };
  ariaLabel?: string;
  "aria-label"?: string;
  locale?: ToneLocale;
  className?: string;
}

export function ToneSegmentedControl<T extends string>({
  ref,
  options,
  value: controlledValue,
  defaultValue,
  onChange,
  size = "sm",
  variant = "track",
  fullWidth = false,
  disabled = false,
  haptic = true,
  asTabs,
  ariaLabel,
  "aria-label": ariaLabelAttr,
  locale: localeProp,
  className = "",
  style,
  ...rest
}: ToneSegmentedControlProps<T>) {
  const locale = useToneLocale(localeProp);
  const isZh = isToneZhLocale(locale);
  const resolvedAriaLabel = ariaLabelAttr ?? ariaLabel ?? (isZh ? "分段控制" : "Segmented control");
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const pillRadiusClass = "rounded-[var(--tone-radius-pill)]";

  const isControlled = controlledValue !== undefined;
  const [uncontrolledValue, setUncontrolledValue] = React.useState<T | undefined>(
    () => defaultValue ?? options[0]?.value,
  );
  const value = isControlled ? controlledValue : (uncontrolledValue ?? options[0]?.value);

  const hostRef = React.useRef<HTMLDivElement | null>(null);
  const tabRefs = React.useRef<Array<HTMLButtonElement | null>>([]);
  const [scrollState, setScrollState] = React.useState({
    overflowing: false,
    canScrollStart: false,
    canScrollEnd: false,
  });

  const syncScrollState = React.useCallback(() => {
    const el = hostRef.current;
    if (!el) return;
    const overflowing = el.scrollWidth > el.clientWidth + 1;
    const canScrollStart = overflowing && el.scrollLeft > 1;
    const canScrollEnd = overflowing && el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setScrollState((prev) =>
      prev.overflowing === overflowing &&
      prev.canScrollStart === canScrollStart &&
      prev.canScrollEnd === canScrollEnd
        ? prev
        : { overflowing, canScrollStart, canScrollEnd },
    );
  }, []);

  React.useEffect(() => {
    syncScrollState();
    const el = hostRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(syncScrollState);
    ro.observe(el);
    return () => ro.disconnect();
  }, [options.length, syncScrollState]);

  const selectValue = React.useCallback(
    (nextVal: T) => {
      if (disabled || nextVal === value) return;
      if (haptic) triggerToneHaptic("selection");
      if (!isControlled) setUncontrolledValue(nextVal);
      onChange?.(nextVal);
    },
    [disabled, haptic, isControlled, onChange, value],
  );

  const liquidPill = useToneLiquidPill<T>({
    items: options,
    activeValue: value,
    enabled: !reduced && !disabled,
    hostRef,
    itemRefs: tabRefs,
    onSelect: selectValue,
    thresholdPx: 6,
  });

  const padClass =
    size === "sm"
      ? "h-[var(--tone-control-h-sm)] px-2.5 sm:px-3 text-[length:var(--tone-text-sm)]"
      : size === "lg"
        ? "h-[var(--tone-control-h-lg)] px-4 sm:px-5 text-[length:var(--tone-text-base)]"
        : "h-[var(--tone-control-h-md)] px-3 sm:px-4 text-[length:var(--tone-text-caption)]";

  const enabledIndices = disabled
    ? []
    : options.map((o, i) => (o.disabled ? -1 : i)).filter((i) => i >= 0);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (disabled || enabledIndices.length === 0) return;
    const isRtl =
      typeof window !== "undefined" &&
      hostRef.current !== null &&
      window.getComputedStyle(hostRef.current).direction === "rtl";
    const forwardKey = isRtl ? "ArrowLeft" : "ArrowRight";
    const backwardKey = isRtl ? "ArrowRight" : "ArrowLeft";
    let nextIdx: number | null = null;
    if (e.key === forwardKey || e.key === "ArrowDown") {
      const pos = enabledIndices.indexOf(idx);
      nextIdx = enabledIndices[(pos + 1) % enabledIndices.length] ?? null;
    } else if (e.key === backwardKey || e.key === "ArrowUp") {
      const pos = enabledIndices.indexOf(idx);
      nextIdx = enabledIndices[(pos - 1 + enabledIndices.length) % enabledIndices.length] ?? null;
    } else if (e.key === "Home") {
      nextIdx = enabledIndices[0] ?? null;
    } else if (e.key === "End") {
      nextIdx = enabledIndices[enabledIndices.length - 1] ?? null;
    }
    if (nextIdx !== null) {
      e.preventDefault();
      const target = options[nextIdx];
      if (target && !target.disabled) {
        selectValue(target.value);
        const btn = tabRefs.current[nextIdx];
        btn?.focus();
        if (scrollState.overflowing) {
          btn?.scrollIntoView({ block: "nearest", inline: "nearest" });
        }
      }
    }
  };

  const hasActive = options.some((o) => o.value === value && !o.disabled && !disabled);
  const firstEnabledIdx = enabledIndices[0] ?? 0;

  const items = options.map((opt, idx) => {
    const active = opt.value === value;
    const itemDisabled = Boolean(disabled || opt.disabled);
    const isFocusable = active || (!hasActive && idx === firstEnabledIdx);
    const ariaProps = asTabs
      ? {
          id: `${asTabs.idPrefix}-${opt.value}`,
          role: "tab" as const,
          "aria-selected": active,
          "aria-controls": asTabs.panelId,
        }
      : {
          role: "radio" as const,
          "aria-checked": active,
        };

    return (
      <button
        key={opt.value}
        ref={(el) => {
          tabRefs.current[idx] = el;
        }}
        type="button"
        {...ariaProps}
        tabIndex={itemDisabled ? -1 : isFocusable ? 0 : -1}
        disabled={itemDisabled}
        onPointerDown={(e) => {
          if (itemDisabled || e.button !== 0) return;
          if (!reduced) {
            liquidPill.onPointerDownItem(e, opt.value);
          }
        }}
        onKeyDown={(e) => handleKeyDown(e, idx)}
        onClick={() => {
          if (liquidPill.shouldSuppressClick()) return;
          if (!itemDisabled) selectValue(opt.value);
        }}
        className={toneCn(
          "tone-focus tone-touch-target tone-color-transition relative inline-flex items-center justify-center gap-1.5 whitespace-nowrap",
          pillRadiusClass,
          fullWidth ? "min-w-0 flex-1" : "shrink-0",
          active
            ? "text-[var(--tone-ink)]"
            : itemDisabled
              ? "text-[var(--tone-ink-secondary)]"
              : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]",
          itemDisabled
            ? disabled
              ? "cursor-not-allowed"
              : "cursor-not-allowed opacity-[var(--tone-opacity-disabled,0.45)]"
            : "cursor-pointer",
          padClass,
        )}
      >
        {active && !liquidPill.ready && (
          <span
            aria-hidden="true"
            className={toneCn(
              "tone-glass-pill-active tone-corner-capsule pointer-events-none absolute inset-0",
              pillRadiusClass,
            )}
          />
        )}
        <span data-tone-pill-label="" className="relative z-10 inline-flex items-center gap-1.5">
          {opt.icon}
          <span className="inline-grid">
            <span
              aria-hidden="true"
              className="invisible col-start-1 row-start-1 font-semibold select-none"
            >
              {opt.label}
            </span>
            <span
              className={toneCn(
                "col-start-1 row-start-1",
                active ? "font-semibold" : "font-medium",
              )}
            >
              {opt.label}
            </span>
          </span>
        </span>
      </button>
    );
  });

  const edgeFadeMask = scrollState.overflowing
    ? scrollState.canScrollStart && scrollState.canScrollEnd
      ? "linear-gradient(to right, transparent 0, var(--tone-ink) 12px, var(--tone-ink) calc(100% - 12px), transparent 100%)"
      : scrollState.canScrollStart
        ? "linear-gradient(to right, transparent 0, var(--tone-ink) 12px, var(--tone-ink) 100%)"
        : scrollState.canScrollEnd
          ? "linear-gradient(to right, var(--tone-ink) 0, var(--tone-ink) calc(100% - 12px), transparent 100%)"
          : undefined
    : undefined;

  return (
    <div
      {...rest}
      ref={mergeRefs(hostRef, ref)}
      role={asTabs ? "tablist" : "radiogroup"}
      aria-label={resolvedAriaLabel}
      aria-disabled={disabled || undefined}
      data-disabled={disabled ? "true" : undefined}
      data-variant={variant}
      data-tone-glass-host=""
      data-overflowing={scrollState.overflowing ? "true" : undefined}
      onScroll={(e) => {
        if (scrollState.overflowing) syncScrollState();
        rest.onScroll?.(e);
      }}
      style={{
        fontFamily: "var(--tone-font-sans)",
        ...(edgeFadeMask ? { maskImage: edgeFadeMask, WebkitMaskImage: edgeFadeMask } : undefined),
        ...style,
      }}
      className={toneCn(
        "relative isolate max-w-full touch-pan-y items-center select-none",
        variant === "track"
          ? "bg-[var(--tone-control-track)] p-1 shadow-[var(--tone-input-trough)]"
          : "bg-transparent py-0.5",
        disabled && "opacity-[var(--tone-opacity-disabled,0.45)]",
        size === "sm" ? "gap-0.5" : "gap-1",
        scrollState.overflowing
          ? "tone-no-scrollbar overflow-x-auto overflow-y-hidden"
          : "overflow-visible",
        pillRadiusClass,
        fullWidth ? "flex w-full" : "inline-flex",
        className,
      )}
    >
      <span
        ref={liquidPill.pillRef}
        data-tone-glass-highlight=""
        aria-hidden="true"
        style={{ opacity: 0 }}
        className={toneCn(
          "tone-glass-pill-active tone-corner-capsule pointer-events-none absolute top-0 left-0",
          pillRadiusClass,
        )}
      />
      {items}
    </div>
  );
}

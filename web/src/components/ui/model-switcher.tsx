"use client";
/* @tone-ui-primitive */

import { Check, ChevronDown, Search } from "lucide-react";
import { AnimatePresence, m as motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import type { ToneLocale } from "@/lib/tone-format";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import {
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_OUT,
  TONE_SPRING_SNAPPY,
} from "@/lib/tone-motion";
import {
  isImeComposing,
  useToneIsMobile,
  useToneLocale,
  useToneMotionMode,
} from "@/lib/tone-runtime";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneInput } from "@/components/ui/input";
import { TonePopover } from "@/components/ui/popover";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSlider } from "@/components/ui/slider";
import { ToneSwitch } from "@/components/ui/switch";

export interface ToneModelOption {
  value: string;
  label: string;
  group?: string;
  provider?: string;
  description?: string;
  contextWindow?: string;
  badge?: string;
  disabled?: boolean;
}

export interface ToneModelParams {
  temperature?: number;
  reasoning?: boolean;
}

export interface ToneModelSwitcherProps {
  models: ReadonlyArray<ToneModelOption>;
  value: string;
  onValueChange: (value: string) => void;
  params?: ToneModelParams;
  onParamsChange?: (next: ToneModelParams) => void;
  showParams?: boolean;
  searchable?: boolean;
  open?: boolean;
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
  disabled?: boolean;
  mobileSheet?: boolean;
  placeholder?: string;
  emptyMessage?: string;
  size?: "sm" | "md";
  side?: "top" | "bottom";
  triggerVariant?: "secondary" | "ghost";
  ariaLabel?: string;
  locale?: ToneLocale;
  className?: string;
  contentClassName?: string;
}

/**
 * Searchable, grouped AI model selector with full listbox keyboard navigation,
 * optional parameter tuning (temperature & reasoning toggle), and mobile bottom sheet fallback.
 */
export function ToneModelSwitcher({
  models,
  value,
  onValueChange,
  params,
  onParamsChange,
  showParams,
  searchable,
  open: controlledOpen,
  defaultOpen = false,
  onOpenChange,
  disabled = false,
  mobileSheet = false,
  placeholder,
  emptyMessage,
  size = "md",
  side = "bottom",
  triggerVariant = "secondary",
  ariaLabel,
  locale: localeProp,
  className = "",
  contentClassName = "",
}: ToneModelSwitcherProps) {
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh" || locale === "zh-tw";
  const isMobile = useToneIsMobile();
  const useSheet = mobileSheet && isMobile;
  const motionMode = useToneMotionMode();
  const switcherId = React.useId();
  const listboxId = `${switcherId}-listbox`;
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(defaultOpen);
  const isControlled = controlledOpen !== undefined;
  const open = disabled ? false : isControlled ? controlledOpen : uncontrolledOpen;
  const [query, setQuery] = React.useState("");
  const [activeIndex, setActiveIndex] = React.useState(0);
  const optionRefs = React.useRef<Array<HTMLButtonElement | null>>([]);

  const setOpen = React.useCallback(
    (next: boolean) => {
      if (disabled && next) return;
      if (!isControlled) setUncontrolledOpen(next);
      onOpenChange?.(next);
      if (!next) setQuery("");
    },
    [disabled, isControlled, onOpenChange],
  );

  const activeModel = models.find((m) => m.value === value) ?? models[0];
  const enableSearch = searchable ?? models.length > 5;
  const enableParams = showParams ?? Boolean(onParamsChange);

  const filtered = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return models;
    return models.filter(
      (m) =>
        m.label.toLowerCase().includes(q) ||
        m.value.toLowerCase().includes(q) ||
        (m.group ?? "").toLowerCase().includes(q) ||
        (m.provider ?? "").toLowerCase().includes(q) ||
        (m.description ?? "").toLowerCase().includes(q),
    );
  }, [models, query]);

  const grouped = React.useMemo(() => {
    const map = new Map<string, ToneModelOption[]>();
    for (const item of filtered) {
      const key = item.group ?? item.provider ?? "";
      const bucket = map.get(key);
      if (bucket) bucket.push(item);
      else map.set(key, [item]);
    }
    return Array.from(map.entries());
  }, [filtered]);

  const flatOptions = React.useMemo(() => grouped.flatMap(([, items]) => items), [grouped]);
  const safeIdx =
    flatOptions[activeIndex] && !flatOptions[activeIndex]!.disabled
      ? activeIndex
      : flatOptions.findIndex((o) => !o.disabled);

  React.useEffect(() => {
    if (!open) return;
    const selectedIdx = flatOptions.findIndex((o) => o.value === value && !o.disabled);
    if (selectedIdx >= 0) {
      setActiveIndex(selectedIdx);
    } else {
      const firstEnabled = flatOptions.findIndex((o) => !o.disabled);
      setActiveIndex(firstEnabled >= 0 ? firstEnabled : 0);
    }
  }, [open, query, value, flatOptions]);

  const handleListKeyDown = (e: React.KeyboardEvent) => {
    if (isImeComposing(e) || flatOptions.length === 0) return;
    const move = (delta: 1 | -1) => {
      const len = flatOptions.length;
      let next = safeIdx < 0 ? (delta > 0 ? -1 : 0) : safeIdx;
      for (let s = 0; s < len; s += 1) {
        next = (next + delta + len) % len;
        if (!flatOptions[next]?.disabled) {
          setActiveIndex(next);
          optionRefs.current[next]?.scrollIntoView({ block: "nearest" });
          return;
        }
      }
    };
    if (e.key === "ArrowDown") {
      e.preventDefault();
      move(1);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      move(-1);
    } else if (e.key === "Home") {
      e.preventDefault();
      const first = flatOptions.findIndex((o) => !o.disabled);
      if (first >= 0) setActiveIndex(first);
    } else if (e.key === "End") {
      e.preventDefault();
      for (let i = flatOptions.length - 1; i >= 0; i -= 1) {
        if (!flatOptions[i]?.disabled) {
          setActiveIndex(i);
          break;
        }
      }
    } else if (e.key === "Enter" && safeIdx >= 0) {
      const chosen = flatOptions[safeIdx];
      if (chosen && !chosen.disabled) {
        e.preventDefault();
        onValueChange(chosen.value);
        setOpen(false);
      }
    }
  };

  const resolvedEmptyMessage =
    emptyMessage ??
    (models.length === 0
      ? isZh
        ? "暂无可用模型"
        : "No models available"
      : isZh
        ? "无匹配模型"
        : "No matching models");

  const indexMap = new Map<string, number>();
  flatOptions.forEach((item, idx) => indexMap.set(item.value, idx));

  const triggerButton = (
    <ToneButton
      data-slot="tone-model-switcher"
      variant={triggerVariant}
      size={size === "sm" ? "sm" : "md"}
      disabled={disabled}
      onClick={useSheet ? () => setOpen(true) : undefined}
      aria-haspopup="listbox"
      aria-expanded={open}
      aria-label={ariaLabel ?? (isZh ? "选择模型" : "Select model")}
      className={toneCn(
        "max-w-full justify-between gap-1.5",
        triggerVariant === "ghost" && "px-2 text-[var(--tone-ink)]",
        className,
      )}
    >
      <AnimatePresence mode="wait" initial={false}>
        <motion.span
          key={activeModel?.value ?? value}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={resolveToneTransition(
            { duration: TONE_DURATIONS.pageExit, ease: TONE_EASE_OUT },
            motionMode,
          )}
          className="inline-flex min-w-0 items-center gap-1.5"
        >
          <span className="truncate font-medium">{activeModel?.label ?? placeholder ?? value}</span>
          {activeModel?.badge && (
            <ToneBadge tone="neutral" className="shrink-0">
              {activeModel.badge}
            </ToneBadge>
          )}
        </motion.span>
      </AnimatePresence>
      <motion.span
        animate={{ rotate: open ? 180 : 0 }}
        transition={resolveToneTransition(TONE_SPRING_SNAPPY, motionMode)}
        className="inline-flex shrink-0 text-[var(--tone-ink-faint)]"
      >
        <ChevronDown size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
      </motion.span>
    </ToneButton>
  );

  const panelContent = (
    <div className="space-y-2" onKeyDown={handleListKeyDown}>
      {enableSearch && (
        <ToneInput
          size="sm"
          value={query}
          role="combobox"
          aria-expanded={open}
          aria-controls={listboxId}
          aria-activedescendant={safeIdx >= 0 ? `${switcherId}-opt-${safeIdx}` : undefined}
          onChange={(e) => setQuery(e.target.value)}
          leadingIcon={<Search size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />}
          placeholder={isZh ? "搜索模型..." : "Search models..."}
          clearable
          onClear={() => setQuery("")}
          locale={locale}
        />
      )}

      <div
        id={listboxId}
        role="listbox"
        aria-label={ariaLabel ?? (isZh ? "模型列表" : "Model list")}
        tabIndex={enableSearch ? -1 : 0}
        className="tone-focus tone-scrollbar max-h-60 space-y-2 overflow-y-auto pe-0.5 outline-none"
      >
        {grouped.length === 0 ? (
          <div className="px-2 py-4 text-center text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
            {resolvedEmptyMessage}
          </div>
        ) : (
          grouped.map(([groupName, groupItems]) => (
            <div
              key={groupName || "__default"}
              role={groupName ? "group" : undefined}
              aria-label={groupName || undefined}
              className="space-y-0.5"
            >
              {groupName && (
                <div className="px-2 pt-1 pb-0.5 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)]">
                  {groupName}
                </div>
              )}
              {groupItems.map((item) => {
                const flatIdx = indexMap.get(item.value) ?? -1;
                const selected = item.value === value;
                const highlighted = flatIdx === safeIdx;
                return (
                  <button
                    key={item.value}
                    id={flatIdx >= 0 ? `${switcherId}-opt-${flatIdx}` : undefined}
                    ref={(el) => {
                      if (flatIdx >= 0) optionRefs.current[flatIdx] = el;
                    }}
                    type="button"
                    role="option"
                    tabIndex={-1}
                    aria-selected={selected}
                    data-slot="model-option"
                    disabled={item.disabled}
                    onMouseEnter={() => {
                      if (!item.disabled && flatIdx >= 0) setActiveIndex(flatIdx);
                    }}
                    onClick={() => {
                      onValueChange(item.value);
                      setOpen(false);
                    }}
                    className={toneCn(
                      "tone-focus flex w-full cursor-pointer items-start justify-between gap-2 rounded-[var(--tone-radius-md)] px-2 py-1.5 text-start transition-colors disabled:cursor-not-allowed disabled:opacity-45 [@media(hover:none),(pointer:coarse)]:min-h-[44px] [@media(hover:none),(pointer:coarse)]:items-center",
                      selected
                        ? "tone-nav-item-active"
                        : highlighted
                          ? "bg-[var(--tone-bg-hover)] text-[var(--tone-ink)]"
                          : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]",
                    )}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                          {item.label}
                        </span>
                        {item.badge && (
                          <ToneBadge tone="neutral" className="shrink-0">
                            {item.badge}
                          </ToneBadge>
                        )}
                      </div>
                      {item.description && (
                        <div className="mt-0.5 line-clamp-1 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                          {item.description}
                        </div>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5 pt-0.5">
                      {item.contextWindow && (
                        <span
                          style={{ fontFamily: "var(--tone-font-mono)" }}
                          className="tone-tabular text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]"
                        >
                          {item.contextWindow}
                        </span>
                      )}
                      {selected && (
                        <Check
                          size={13}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                          className="text-[var(--tone-ink)]"
                        />
                      )}
                    </div>
                  </button>
                );
              })}
            </div>
          ))
        )}
      </div>

      {enableParams && onParamsChange && (
        <div className="space-y-2.5 border-t border-[var(--tone-border-subtle)] pt-2.5">
          <ToneSlider
            label={isZh ? "温度" : "Temperature"}
            min={0}
            max={2}
            step={0.1}
            value={params?.temperature ?? 0.7}
            onValueChange={(nextTemp) =>
              onParamsChange({ ...params, temperature: Number(nextTemp.toFixed(1)) })
            }
          />
          <ToneSwitch
            label={isZh ? "深度思考" : "Extended reasoning"}
            checked={Boolean(params?.reasoning)}
            onCheckedChange={(checked) => onParamsChange({ ...params, reasoning: checked })}
          />
        </div>
      )}
    </div>
  );

  if (useSheet) {
    return (
      <>
        {triggerButton}
        <ToneSheet
          side="bottom"
          open={open}
          onClose={() => setOpen(false)}
          title={ariaLabel ?? (isZh ? "选择模型" : "Select model")}
          locale={locale}
          className={contentClassName}
        >
          {panelContent}
        </ToneSheet>
      </>
    );
  }

  return (
    <TonePopover
      open={open}
      onOpenChange={setOpen}
      side={side}
      align="start"
      locale={locale}
      className={toneCn("w-72 p-2", contentClassName)}
      trigger={triggerButton}
    >
      {panelContent}
    </TonePopover>
  );
}

export const ModelSwitcher = ToneModelSwitcher;

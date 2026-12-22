"use client";
/* @tone-ui-primitive */

import { Check, ChevronDown, Search } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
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
import { isImeComposing, useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneInput } from "@/components/ui/input";
import { TonePopover } from "@/components/ui/popover";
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
  size?: "sm" | "md";
  side?: "top" | "bottom";
  ariaLabel?: string;
  locale?: ToneLocale;
  className?: string;
}

/**
 * Searchable, grouped AI model selector with optional parameter tuning (temperature & reasoning toggle).
 */
export function ToneModelSwitcher({
  models,
  value,
  onValueChange,
  params,
  onParamsChange,
  showParams,
  searchable,
  size = "md",
  side = "bottom",
  ariaLabel,
  locale: localeProp,
  className = "",
}: ToneModelSwitcherProps) {
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh";
  const motionMode = useToneMotionMode();
  const [open, setOpen] = React.useState(false);
  const [query, setQuery] = React.useState("");
  const [activeIdx, setActiveIdx] = React.useState(0);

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

  const selectableItems = React.useMemo(() => filtered.filter((m) => !m.disabled), [filtered]);

  React.useEffect(() => {
    if (!open) return;
    const currentIdx = selectableItems.findIndex((m) => m.value === value);
    setActiveIdx(currentIdx >= 0 ? currentIdx : 0);
  }, [open, query, selectableItems, value]);

  const activeValue = selectableItems[activeIdx]?.value;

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

  return (
    <TonePopover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setQuery("");
      }}
      side={side}
      align="start"
      className="w-72 p-2"
      trigger={
        <ToneButton
          variant="secondary"
          size={size === "sm" ? "sm" : "md"}
          aria-label={ariaLabel ?? (isZh ? "选择模型" : "Select model")}
          className={toneCn("max-w-full justify-between gap-1.5", className)}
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
              <span className="truncate font-medium">{activeModel?.label ?? value}</span>
              {activeModel?.badge && <ToneBadge tone="neutral">{activeModel.badge}</ToneBadge>}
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
      }
    >
      <div className="space-y-2">
        {enableSearch && (
          <ToneInput
            size="sm"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === "ArrowDown" && selectableItems.length > 0) {
                e.preventDefault();
                setActiveIdx((prev) => (prev + 1) % selectableItems.length);
              } else if (e.key === "ArrowUp" && selectableItems.length > 0) {
                e.preventDefault();
                setActiveIdx(
                  (prev) => (prev - 1 + selectableItems.length) % selectableItems.length,
                );
              } else if (e.key === "Enter" && selectableItems.length > 0) {
                e.preventDefault();
                const picked = selectableItems[activeIdx] ?? selectableItems[0];
                if (picked) {
                  onValueChange(picked.value);
                  setOpen(false);
                }
              } else if (e.key === "Escape") {
                e.preventDefault();
                if (query) setQuery("");
                else setOpen(false);
              }
            }}
            leadingIcon={<Search size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />}
            placeholder={isZh ? "搜索模型..." : "Search models..."}
            clearable
            onClear={() => setQuery("")}
            locale={locale}
          />
        )}

        <div className="tone-scrollbar max-h-60 space-y-2 overflow-y-auto pe-0.5">
          {grouped.length === 0 ? (
            <div className="px-2 py-4 text-center text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
              {isZh ? "无匹配模型" : "No matching models"}
            </div>
          ) : (
            grouped.map(([groupName, groupItems]) => (
              <div key={groupName || "__default"} className="space-y-0.5">
                {groupName && (
                  <div className="px-2 pt-1 pb-0.5 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)]">
                    {groupName}
                  </div>
                )}
                {groupItems.map((item) => {
                  const selected = item.value === value;
                  const keyboardFocused = enableSearch && activeValue === item.value;
                  return (
                    <button
                      key={item.value}
                      type="button"
                      data-slot="model-option"
                      disabled={item.disabled}
                      onMouseEnter={() => {
                        const idx = selectableItems.findIndex((m) => m.value === item.value);
                        if (idx >= 0) setActiveIdx(idx);
                      }}
                      onClick={() => {
                        onValueChange(item.value);
                        setOpen(false);
                      }}
                      className={toneCn(
                        "tone-focus flex w-full cursor-pointer items-start justify-between gap-2 rounded-[var(--tone-radius-md)] px-2 py-1.5 text-start transition-colors disabled:cursor-not-allowed disabled:opacity-45 [@media(hover:none),(pointer:coarse)]:min-h-[44px] [@media(hover:none),(pointer:coarse)]:items-center",
                        selected
                          ? "tone-nav-item-active"
                          : keyboardFocused
                            ? "bg-[var(--tone-bg-hover)] text-[var(--tone-ink)]"
                            : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]",
                      )}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
                            {item.label}
                          </span>
                          {item.badge && <ToneBadge tone="neutral">{item.badge}</ToneBadge>}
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
              label={isZh ? "温度 (Temperature)" : "Temperature"}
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
    </TonePopover>
  );
}

export const ModelSwitcher = ToneModelSwitcher;

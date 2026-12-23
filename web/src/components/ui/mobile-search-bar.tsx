"use client";
/* @tone-ui-primitive */

import { Clock, Search, Trash2, TrendingUp, X } from "lucide-react";
import { AnimatePresence, m as motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import { resolveToneLocaleDirection, type ToneLocale } from "@/lib/tone-format";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import {
  resolveToneTransition,
  TONE_ENTER_TRANSITION,
  TONE_EXIT_TRANSITION,
  TONE_SPRING_SNAPPY,
} from "@/lib/tone-motion";
import {
  isImeComposing,
  triggerToneHaptic,
  useToneLocale,
  useToneMotionMode,
} from "@/lib/tone-runtime";

export interface ToneMobileSearchBarProps {
  value?: string;
  defaultValue?: string;
  onChange?: (value: string) => void;
  onSubmit?: (value: string) => void;
  onCancel?: () => void;
  onFocusChange?: (focused: boolean) => void;
  placeholder?: string;
  cancelLabel?: string;
  /** When to reveal the trailing cancel button (default `"focus"`). */
  showCancel?: "focus" | "always" | "never";
  /** Optional recent search queries shown when focused with empty query. */
  recentSearches?: ReadonlyArray<string>;
  onClearRecent?: () => void;
  /** Optional hot/trending search pills shown when focused with empty query. */
  hotSearches?: ReadonlyArray<string>;
  /** Optional live suggestions shown while typing. */
  suggestions?: ReadonlyArray<string>;
  onSelectSuggestion?: (query: string) => void;
  disabled?: boolean;
  locale?: ToneLocale;
  className?: string;
}

/**
 * Native-grade mobile search bar (`ToneMobileSearchBar`) with spring Cancel reveal,
 * 16px iOS zoom-safe input, CJK IME composition guards, and optional recent/trending panel.
 */
export const ToneMobileSearchBar = React.forwardRef<HTMLInputElement, ToneMobileSearchBarProps>(
  function ToneMobileSearchBar(
    {
      value: controlledValue,
      defaultValue = "",
      onChange,
      onSubmit,
      onCancel,
      onFocusChange,
      placeholder,
      cancelLabel,
      showCancel = "focus",
      recentSearches,
      onClearRecent,
      hotSearches,
      suggestions,
      onSelectSuggestion,
      disabled = false,
      locale: localeProp,
      className = "",
    },
    ref,
  ) {
    const locale = useToneLocale(localeProp);
    const isZh = locale === "zh" || locale === "zh-tw";
    const isRtl = resolveToneLocaleDirection(locale) === "rtl";
    const motionMode = useToneMotionMode();
    const reduced = motionMode !== "normal";
    const springTx = resolveToneTransition(TONE_SPRING_SNAPPY, motionMode);
    const enterTx = resolveToneTransition(TONE_ENTER_TRANSITION, motionMode);
    const exitTx = resolveToneTransition(TONE_EXIT_TRANSITION, motionMode);
    const searchId = React.useId();
    const listboxId = `${searchId}-listbox`;
    const inputRef = React.useRef<HTMLInputElement | null>(null);
    const composingRef = React.useRef(false);

    const isControlled = controlledValue !== undefined;
    const [internalVal, setInternalVal] = React.useState(defaultValue);
    const [focused, setFocused] = React.useState(false);
    const [activeSugIdx, setActiveSugIdx] = React.useState(-1);

    const query = isControlled ? controlledValue : internalVal;

    React.useEffect(() => {
      setActiveSugIdx(-1);
    }, [query, suggestions]);

    const setInputRefs = React.useCallback(
      (node: HTMLInputElement | null) => {
        inputRef.current = node;
        if (typeof ref === "function") ref(node);
        else if (ref) ref.current = node;
      },
      [ref],
    );

    const updateValue = React.useCallback(
      (next: string) => {
        if (!isControlled) setInternalVal(next);
        onChange?.(next);
      },
      [isControlled, onChange],
    );

    const handleFocus = () => {
      setFocused(true);
      onFocusChange?.(true);
    };

    const handleCancel = () => {
      triggerToneHaptic("selection");
      updateValue("");
      setFocused(false);
      onFocusChange?.(false);
      inputRef.current?.blur();
      onCancel?.();
    };

    const handlePickTerm = (term: string) => {
      triggerToneHaptic("selection");
      updateValue(term);
      onSelectSuggestion?.(term);
      onSubmit?.(term);
      setFocused(false);
      onFocusChange?.(false);
      inputRef.current?.blur();
    };

    const showCancelBtn =
      showCancel === "always" || (showCancel === "focus" && (focused || query.length > 0));
    const hasEmptyPanel =
      query.trim().length === 0 &&
      Boolean(
        (recentSearches && recentSearches.length > 0) || (hotSearches && hotSearches.length > 0),
      );
    const hasSuggestionPanel =
      query.trim().length > 0 && Boolean(suggestions && suggestions.length > 0);
    const showPanel = focused && (hasEmptyPanel || hasSuggestionPanel);

    const resolvedPlaceholder = placeholder ?? (isZh ? "搜索商品、内容或服务…" : "Search…");
    const resolvedCancel = cancelLabel ?? (isZh ? "取消" : "Cancel");

    return (
      <div
        data-tone-mobile-search="true"
        role="search"
        style={{ fontFamily: "var(--tone-font-sans)" }}
        className={toneCn("relative w-full min-w-0", className)}
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (composingRef.current) return;
            onSubmit?.(query.trim());
            inputRef.current?.blur();
            setFocused(false);
            onFocusChange?.(false);
          }}
          className="flex w-full min-w-0 items-center gap-2"
        >
          <div
            className={toneCn(
              "relative flex h-10 min-w-0 flex-1 items-center rounded-[var(--tone-radius-pill)] border px-3 transition-[border-color,background-color,box-shadow] duration-[var(--tone-dur-micro)]",
              focused
                ? "border-[var(--tone-control-accent)] bg-[var(--tone-bg-surface)] shadow-[var(--tone-shadow-input-focus)]"
                : "border-transparent bg-[var(--tone-bg-subtle)]",
              disabled && "opacity-45",
            )}
          >
            <Search
              size={15}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              aria-hidden="true"
              className="me-2 shrink-0 text-[var(--tone-ink-faint)]"
            />
            <input
              ref={setInputRefs}
              type="search"
              enterKeyHint="search"
              role={hasSuggestionPanel ? "combobox" : undefined}
              aria-expanded={hasSuggestionPanel ? showPanel : undefined}
              aria-controls={hasSuggestionPanel ? listboxId : undefined}
              aria-activedescendant={
                showPanel && hasSuggestionPanel && activeSugIdx >= 0
                  ? `${searchId}-opt-${activeSugIdx}`
                  : undefined
              }
              disabled={disabled}
              value={query}
              onFocus={handleFocus}
              onBlur={() => {
                setFocused(false);
                onFocusChange?.(false);
              }}
              onCompositionStart={() => {
                composingRef.current = true;
              }}
              onCompositionEnd={() => {
                composingRef.current = false;
              }}
              onChange={(e) => updateValue(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e) || composingRef.current) {
                  if (e.key === "Enter") e.preventDefault();
                  return;
                }
                if (showPanel && hasSuggestionPanel && suggestions && suggestions.length > 0) {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setActiveSugIdx((prev) => (prev + 1) % suggestions.length);
                    return;
                  }
                  if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setActiveSugIdx((prev) => (prev <= 0 ? suggestions.length - 1 : prev - 1));
                    return;
                  }
                  if (e.key === "Enter" && activeSugIdx >= 0 && suggestions[activeSugIdx]) {
                    e.preventDefault();
                    handlePickTerm(suggestions[activeSugIdx]!);
                    return;
                  }
                }
                if (e.key === "Escape") {
                  e.preventDefault();
                  handleCancel();
                }
              }}
              placeholder={resolvedPlaceholder}
              aria-label={resolvedPlaceholder}
              className="tone-input-focus w-full min-w-0 bg-transparent text-[16px] text-[var(--tone-ink)] outline-none placeholder:text-[var(--tone-ink-faint)] sm:text-[length:var(--tone-text-caption)] [&::-webkit-search-cancel-button]:hidden [&::-webkit-search-decoration]:hidden"
            />
            <AnimatePresence initial={false}>
              {query.length > 0 && !disabled && (
                <motion.button
                  key="clear-search"
                  type="button"
                  aria-label={isZh ? "清空搜索" : "Clear search"}
                  initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.8 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={
                    reduced
                      ? { opacity: 0, transition: exitTx }
                      : { opacity: 0, scale: 0.8, transition: exitTx }
                  }
                  transition={enterTx}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    triggerToneHaptic("selection");
                    updateValue("");
                    inputRef.current?.focus();
                  }}
                  className="tone-focus tone-touch-target tone-tap-highlight-none ms-1 inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-full bg-[var(--tone-bg-active)] text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:text-[var(--tone-ink)]"
                >
                  <X size={11} strokeWidth={2} absoluteStrokeWidth />
                </motion.button>
              )}
            </AnimatePresence>
          </div>

          <AnimatePresence initial={false}>
            {showCancelBtn && (
              <motion.button
                key="cancel"
                type="button"
                initial={reduced ? { opacity: 0 } : { opacity: 0, x: isRtl ? -8 : 8 }}
                animate={{ opacity: 1, x: 0 }}
                exit={
                  reduced
                    ? { opacity: 0, transition: exitTx }
                    : { opacity: 0, x: isRtl ? -8 : 8, transition: exitTx }
                }
                transition={springTx}
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleCancel}
                className="tone-focus tone-tap-highlight-none inline-flex h-9 shrink-0 cursor-pointer items-center rounded-[var(--tone-radius-md)] px-2 text-[length:var(--tone-text-caption)] font-medium whitespace-nowrap text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)] [@media(hover:none),(pointer:coarse)]:h-11"
              >
                {resolvedCancel}
              </motion.button>
            )}
          </AnimatePresence>
        </form>

        <AnimatePresence>
          {showPanel && (
            <motion.div
              key="search-panel"
              initial={reduced ? { opacity: 0 } : { opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={
                reduced
                  ? { opacity: 0, transition: exitTx }
                  : { opacity: 0, y: -4, transition: exitTx }
              }
              transition={springTx}
              onMouseDown={(e) => e.preventDefault()}
              className="tone-scrollbar mt-2.5 max-h-60 space-y-3.5 overflow-y-auto overscroll-contain rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-3.5 shadow-[var(--tone-shadow-card)]"
            >
              {hasSuggestionPanel && suggestions ? (
                <ul
                  id={listboxId}
                  role="listbox"
                  aria-label={isZh ? "搜索建议" : "Search suggestions"}
                  className="divide-y divide-[var(--tone-border-subtle)]"
                >
                  {suggestions.map((item, idx) => {
                    const isActive = idx === activeSugIdx;
                    return (
                      <li
                        key={item}
                        id={`${searchId}-opt-${idx}`}
                        role="option"
                        aria-selected={isActive}
                      >
                        <button
                          type="button"
                          onMouseEnter={() => setActiveSugIdx(idx)}
                          onClick={() => handlePickTerm(item)}
                          className={toneCn(
                            "tone-focus tone-tap-highlight-none flex min-h-[44px] w-full cursor-pointer items-center gap-2.5 rounded-[var(--tone-radius-md)] px-1 text-start text-[length:var(--tone-text-caption)]",
                            isActive
                              ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]"
                              : "text-[var(--tone-ink)] hover:text-[var(--tone-accent-ink)]",
                          )}
                        >
                          <Search
                            size={13}
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                            className="shrink-0 text-[var(--tone-ink-faint)]"
                          />
                          <span className="truncate">{item}</span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <>
                  {recentSearches && recentSearches.length > 0 && (
                    <div className="space-y-2">
                      <div className="flex items-center justify-between gap-2">
                        <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)]">
                          <Clock size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                          <span>{isZh ? "最近搜索" : "Recent"}</span>
                        </span>
                        {onClearRecent && (
                          <button
                            type="button"
                            onClick={onClearRecent}
                            aria-label={isZh ? "清空最近搜索" : "Clear recent searches"}
                            className="tone-focus tone-touch-target inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-faint)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                          >
                            <Trash2 size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                          </button>
                        )}
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {recentSearches.map((term) => (
                          <button
                            key={term}
                            type="button"
                            onClick={() => handlePickTerm(term)}
                            className="tone-focus tone-tap-highlight-none inline-flex min-h-[32px] cursor-pointer items-center rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:border-[var(--tone-border-hover)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] [@media(hover:none),(pointer:coarse)]:min-h-[44px]"
                          >
                            {term}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  {hotSearches && hotSearches.length > 0 && (
                    <div className="space-y-2">
                      <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)]">
                        <TrendingUp size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                        <span>{isZh ? "热门搜索" : "Trending"}</span>
                      </span>
                      <div className="flex flex-wrap gap-1.5">
                        {hotSearches.map((term) => (
                          <button
                            key={term}
                            type="button"
                            onClick={() => handlePickTerm(term)}
                            className="tone-focus tone-tap-highlight-none inline-flex min-h-[32px] cursor-pointer items-center gap-1 rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-3 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:border-[var(--tone-border-hover)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] [@media(hover:none),(pointer:coarse)]:min-h-[44px]"
                          >
                            {term}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </div>
    );
  },
);

ToneMobileSearchBar.displayName = "ToneMobileSearchBar";

export const MobileSearchBar = ToneMobileSearchBar;

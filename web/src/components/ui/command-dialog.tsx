"use client";
/* @tone-ui-primitive */

import { Dialog as BaseDialog } from "@base-ui/react/dialog";
import uFuzzy from "@leeoniya/ufuzzy";
import { CornerDownLeft, X } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import type { ToneLocale } from "@/lib/tone-format";
import { TONE_ICON_STROKE, ToneIconSearch } from "@/components/ui/icons";
import {
  resolveToneTransition,
  TONE_ENTER_TRANSITION,
  TONE_EXIT_TRANSITION,
} from "@/lib/tone-motion";
import { TonePortal, useModalStack, useToneBasePortal } from "@/lib/tone-portal";
import {
  isImeComposing,
  ToneGlassSurfaceProvider,
  useIsomorphicLayoutEffect,
  useToneLocale,
  useToneMotionMode,
} from "@/lib/tone-runtime";
import { useToneVisualViewport } from "@/lib/tone-visual-viewport";
import { ToneKbd } from "@/components/ui/kbd";
import { ToneSpinner } from "@/components/ui/spinner";

export interface ToneCommandItem {
  id: string;
  group: string;
  label: string;
  icon?: React.ReactNode;
  hint?: string;
  /** Additional search-only keywords (never rendered visibly in the row). */
  keywords?: string | ReadonlyArray<string>;
  shortcut?: string;
  disabled?: boolean;
  onSelect?: () => void;
}

const commandFuzzy = new uFuzzy({
  intraMode: 1 as unknown as uFuzzy.IntraMode,
  unicode: true,
});

function renderCommandLabelMatch(label: string, query: string): React.ReactNode {
  const q = query.trim();
  if (!q) return label;
  const idx = label.toLowerCase().indexOf(q.toLowerCase());
  if (idx < 0) return label;
  return (
    <>
      {label.slice(0, idx)}
      <mark className="rounded-[var(--tone-radius-sm)] bg-[var(--tone-accent-soft)] px-0.5 text-[var(--tone-accent-ink)]">
        {label.slice(idx, idx + q.length)}
      </mark>
      {label.slice(idx + q.length)}
    </>
  );
}

export interface ToneCommandDialogProps {
  open: boolean;
  onClose?: () => void;
  onOpenChange?: (open: boolean) => void;
  items: ToneCommandItem[];
  /** Controlled search query (falls back to internal state when omitted). */
  query?: string;
  /** Fires whenever the search query changes, clears, or resets on dialog close. */
  onQueryChange?: (query: string) => void;
  /** Whether to run built-in uFuzzy filtering on `items` (set `false` for externally filtered/async results). */
  filterItems?: boolean;
  /** Displays an inline loading spinner in the search bar while async results resolve. */
  loading?: boolean;
  /** Custom empty-state content when no items are available. */
  emptyMessage?: React.ReactNode;
  /** Optional custom footer content (defaults to keyboard hint bar + item count). */
  footer?: React.ReactNode;
  /** Whether selecting an item closes the dialog automatically (default `true`). */
  closeOnSelect?: boolean;
  locale?: ToneLocale;
  triggerSource?: "keyboard" | "pointer";
  placeholder?: string;
  className?: string;
}

export function ToneCommandDialog({
  open,
  onClose,
  onOpenChange,
  items,
  query: controlledQuery,
  onQueryChange,
  filterItems = true,
  loading = false,
  emptyMessage,
  footer,
  closeOnSelect = true,
  locale: localeProp,
  triggerSource = "pointer",
  placeholder,
  className = "",
}: ToneCommandDialogProps) {
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh";
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const skipEnter = triggerSource === "keyboard" && !reduced;
  const enterTx = resolveToneTransition(TONE_ENTER_TRANSITION, motionMode);
  const exitTx = resolveToneTransition(TONE_EXIT_TRANSITION, motionMode);
  const [internalQuery, setInternalQuery] = React.useState("");
  const isQueryControlled = controlledQuery !== undefined;
  const query = isQueryControlled ? controlledQuery : internalQuery;
  const setQuery = React.useCallback(
    (next: string) => {
      if (!isQueryControlled) {
        setInternalQuery(next);
      }
      onQueryChange?.(next);
    },
    [isQueryControlled, onQueryChange],
  );
  const prevOpenRef = React.useRef(open);
  const [activeIndex, setActiveIndex] = React.useState(0);
  const panelRef = React.useRef<HTMLDivElement | null>(null);
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const prevFocusRef = React.useRef<HTMLElement | null>(null);
  const itemRefs = React.useRef<Array<HTMLButtonElement | null>>([]);
  const portal = useToneBasePortal();
  const handleClose = React.useCallback(() => {
    onClose?.();
    onOpenChange?.(false);
  }, [onClose, onOpenChange]);
  const { isTop, zIndex } = useModalStack(open, handleClose, "modal");

  const grouped = React.useMemo(() => {
    const rawQuery = query.trim();
    let matched: ToneCommandItem[];
    if (!filterItems || !rawQuery) {
      matched = items;
    } else {
      const haystacks = items.map((item) => {
        const kwText =
          typeof item.keywords === "string" ? item.keywords : (item.keywords?.join(" ") ?? "");
        return `${item.label} ${item.group} ${item.hint ?? ""} ${kwText}`;
      });
      const [idxs, info, order] = commandFuzzy.search(haystacks, rawQuery, 0, 1e3);
      if (idxs && idxs.length > 0) {
        if (info && order) {
          matched = order.map((oIdx) => items[info.idx[oIdx]!]!).filter(Boolean);
        } else {
          matched = idxs.map((idx) => items[idx]!).filter(Boolean);
        }
      } else {
        // Fallback for non-space-delimited CJK or punctuation substrings
        const q = rawQuery.toLowerCase();
        matched = items.filter((_, i) => haystacks[i]!.toLowerCase().includes(q));
      }
    }
    const map = new Map<string, ToneCommandItem[]>();
    for (const item of matched) {
      const bucket = map.get(item.group) ?? [];
      bucket.push(item);
      map.set(item.group, bucket);
    }
    const entries = Array.from(map.entries()).map(([group, groupItems]) => ({
      group,
      items: groupItems,
    }));
    const flat = entries.flatMap((entry) => entry.items);
    return { entries, flat };
  }, [filterItems, items, query]);

  const safeIndex =
    grouped.flat.length > 0 && grouped.flat[activeIndex] && !grouped.flat[activeIndex]!.disabled
      ? activeIndex
      : grouped.flat.findIndex((item) => !item.disabled);

  useIsomorphicLayoutEffect(() => {
    if (!open || typeof document === "undefined") return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && !panelRef.current?.contains(active)) {
      prevFocusRef.current = active;
    }
    const rafId = window.requestAnimationFrame(() => {
      inputRef.current?.focus({ preventScroll: true });
    });
    return () => {
      window.cancelAnimationFrame(rafId);
      const prev = prevFocusRef.current;
      prevFocusRef.current = null;
      if (prev && prev.isConnected && typeof prev.focus === "function") {
        window.requestAnimationFrame(() => {
          prev.focus({ preventScroll: true });
        });
      }
    };
  }, [open]);

  React.useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = open;
    if (!open) {
      if (wasOpen) {
        setQuery("");
      } else if (!isQueryControlled) {
        setInternalQuery("");
      }
      setActiveIndex(0);
    }
  }, [isQueryControlled, open, setQuery]);

  React.useEffect(() => {
    const firstEnabled = grouped.flat.findIndex((item) => !item.disabled);
    setActiveIndex(firstEnabled >= 0 ? firstEnabled : 0);
  }, [query, grouped.flat]);

  React.useEffect(() => {
    if (!open || safeIndex < 0) return;
    const node = itemRefs.current[safeIndex];
    if (node && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ block: "nearest" });
    }
  }, [open, safeIndex]);

  React.useEffect(() => {
    if (!open || !isTop) return;
    const moveActive = (delta: 1 | -1) => {
      const len = grouped.flat.length;
      if (len === 0) return;
      let next = safeIndex < 0 ? (delta > 0 ? -1 : 0) : safeIndex;
      for (let step = 0; step < len; step += 1) {
        next = (next + delta + len) % len;
        if (!grouped.flat[next]?.disabled) {
          setActiveIndex(next);
          return;
        }
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if (grouped.flat.length === 0) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        moveActive(1);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        moveActive(-1);
      } else if (e.key === "Home") {
        e.preventDefault();
        const first = grouped.flat.findIndex((item) => !item.disabled);
        if (first >= 0) setActiveIndex(first);
      } else if (e.key === "End") {
        e.preventDefault();
        for (let i = grouped.flat.length - 1; i >= 0; i -= 1) {
          if (!grouped.flat[i]?.disabled) {
            setActiveIndex(i);
            break;
          }
        }
      } else if (e.key === "Enter") {
        const activeEl = typeof document !== "undefined" ? document.activeElement : null;
        if (
          activeEl instanceof HTMLButtonElement &&
          panelRef.current?.contains(activeEl) &&
          !activeEl.hasAttribute("data-tone-cmd-option")
        ) {
          return;
        }
        e.preventDefault();
        const focusedOptIdx =
          activeEl instanceof HTMLElement && activeEl.hasAttribute("data-tone-cmd-option")
            ? Number(activeEl.getAttribute("data-tone-cmd-index"))
            : Number.NaN;
        const targetIdx = Number.isFinite(focusedOptIdx) ? focusedOptIdx : safeIndex;
        const chosen = grouped.flat[targetIdx];
        if (chosen && !chosen.disabled) {
          chosen.onSelect?.();
          if (closeOnSelect) handleClose();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [closeOnSelect, open, isTop, handleClose, grouped.flat, safeIndex]);

  const cmdId = React.useId();
  useToneVisualViewport({ enabled: open });
  const listboxId = `${cmdId}-listbox`;
  const activeOptionId = safeIndex >= 0 ? `${cmdId}-opt-${safeIndex}` : undefined;
  const resolvedPlaceholder = placeholder ?? (isZh ? "搜索指令..." : "Search commands...");
  const indexMap = new Map<string, number>();
  grouped.flat.forEach((item, idx) => indexMap.set(item.id, idx));

  const commandBody = (
    <div className="relative z-10 overflow-hidden rounded-[inherit]">
      <ToneGlassSurfaceProvider tier="floating">
        <div className="flex items-center gap-2.5 border-b border-[var(--tone-border-subtle)] px-4 py-3">
          <ToneIconSearch
            size={15}
            active={query.length > 0}
            className="text-[var(--tone-ink-muted)]"
          />
          <input
            ref={inputRef}
            data-slot="command-input"
            type="text"
            role="combobox"
            aria-expanded={open}
            aria-autocomplete="list"
            aria-controls={listboxId}
            aria-activedescendant={activeOptionId}
            aria-label={resolvedPlaceholder}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={resolvedPlaceholder}
            className="tone-input-focus w-full min-w-0 bg-transparent text-[16px] text-[var(--tone-ink)] outline-none placeholder:text-[var(--tone-ink-faint)] sm:text-[length:var(--tone-text-caption)]"
          />
          {loading && <ToneSpinner size="sm" locale={locale} className="shrink-0" />}
          {query.length > 0 && (
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
              aria-label={isZh ? "清除搜索" : "Clear search"}
              className="tone-focus inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-faint)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] [@media(hover:none),(pointer:coarse)]:h-8 [@media(hover:none),(pointer:coarse)]:w-8"
            >
              <X size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </button>
          )}
          <button
            type="button"
            onClick={handleClose}
            aria-label={isZh ? "关闭指令面板" : "Close command palette"}
            className="tone-focus inline-flex shrink-0 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] transition-opacity hover:opacity-80 [@media(hover:none),(pointer:coarse)]:h-8 [@media(hover:none),(pointer:coarse)]:px-1"
          >
            <ToneKbd>ESC</ToneKbd>
          </button>
        </div>

        <div
          id={listboxId}
          role="listbox"
          aria-label={isZh ? "指令列表" : "Command list"}
          className="tone-scrollbar max-h-[min(18rem,calc(100dvh-9rem-var(--tone-keyboard-inset)))] overflow-y-auto p-1.5"
        >
          {grouped.entries.length === 0 ? (
            <div className="py-10 text-center text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
              {emptyMessage ?? (isZh ? "未找到匹配的指令" : "No matching commands")}
            </div>
          ) : (
            grouped.entries.map((entry) => (
              <div
                key={entry.group}
                role="group"
                aria-label={entry.group}
                className="mb-1.5 last:mb-0"
              >
                <div className="px-2.5 py-1 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)]">
                  {entry.group}
                </div>
                {entry.items.map((item) => {
                  const flatIdx = indexMap.get(item.id) ?? -1;
                  const active = flatIdx === safeIndex;
                  return (
                    <button
                      key={item.id}
                      id={flatIdx >= 0 ? `${cmdId}-opt-${flatIdx}` : undefined}
                      ref={(el) => {
                        if (flatIdx >= 0) itemRefs.current[flatIdx] = el;
                      }}
                      type="button"
                      role="option"
                      tabIndex={-1}
                      disabled={item.disabled}
                      aria-selected={active}
                      aria-disabled={item.disabled || undefined}
                      data-slot="command-option"
                      data-tone-cmd-option=""
                      data-tone-cmd-index={flatIdx}
                      onMouseDown={(e) => e.preventDefault()}
                      onMouseEnter={() => {
                        if (!item.disabled && flatIdx >= 0) setActiveIndex(flatIdx);
                      }}
                      onClick={() => {
                        if (item.disabled) return;
                        item.onSelect?.();
                        if (closeOnSelect) handleClose();
                      }}
                      className={toneCn(
                        "tone-focus relative flex w-full items-center justify-between gap-2 rounded-[var(--tone-radius-md)] px-3 py-2 text-left text-[length:var(--tone-text-caption)]",
                        active
                          ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]"
                          : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)]",
                        item.disabled ? "cursor-not-allowed opacity-45" : "cursor-pointer",
                      )}
                    >
                      <span className="relative z-10 flex min-w-0 flex-1 items-center gap-2">
                        {item.icon && (
                          <span className="inline-flex shrink-0 text-[var(--tone-ink-muted)]">
                            {item.icon}
                          </span>
                        )}
                        <span className="truncate font-medium">
                          {renderCommandLabelMatch(item.label, query)}
                        </span>
                      </span>
                      <span className="relative z-10 flex min-w-0 shrink items-center gap-2">
                        {item.hint && (
                          <span
                            style={{ fontFamily: "var(--tone-font-mono)" }}
                            className="tone-tabular max-w-[180px] truncate text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]"
                          >
                            {item.hint}
                          </span>
                        )}
                        {item.shortcut && (
                          <span className="shrink-0">
                            <ToneKbd>{item.shortcut}</ToneKbd>
                          </span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        {footer !== undefined ? (
          footer
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] px-4 py-2.5 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
            <span className="inline-flex items-center gap-2.5">
              <span className="inline-flex items-center gap-1">
                <ToneKbd>↑↓</ToneKbd>
                <span>{isZh ? "选择" : "Move"}</span>
              </span>
              <span className="inline-flex items-center gap-1">
                <ToneKbd>
                  <CornerDownLeft size={10} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                </ToneKbd>
                <span>{isZh ? "执行" : "Run"}</span>
              </span>
            </span>
            <span className="tone-tabular text-[length:var(--tone-text-sm)]">
              {grouped.flat.length} {isZh ? "项" : "items"}
            </span>
          </div>
        )}
      </ToneGlassSurfaceProvider>
    </div>
  );

  if (portal.isInline) {
    return (
      <TonePortal>
        <AnimatePresence>
          {open && (
            <motion.div
              key="tone-command-inline-scrim"
              role="dialog"
              aria-modal="true"
              aria-label={isZh ? "指令面板" : "Command palette"}
              onClick={handleClose}
              initial={skipEnter ? false : { opacity: 0 }}
              animate={{ opacity: 1, transition: enterTx }}
              exit={{ opacity: 0, transition: exitTx }}
              style={{
                backgroundColor: "var(--tone-scrim)",
                fontFamily: "var(--tone-font-sans)",
                zIndex,
              }}
              className="tone-modal-scrim fixed inset-0 flex items-start justify-center p-4 pt-[max(1rem,var(--tone-safe-top))] pb-[max(1rem,var(--tone-keyboard-inset))] sm:pt-24"
            >
              <motion.div
                ref={panelRef}
                tabIndex={-1}
                data-tone-glass-host=""
                data-tone-glass-surface="true"
                onClick={(e) => e.stopPropagation()}
                initial={
                  skipEnter ? false : reduced ? { opacity: 0 } : { opacity: 0, y: 4, scale: 0.97 }
                }
                animate={
                  reduced
                    ? { opacity: 1, transition: enterTx }
                    : { opacity: 1, y: 0, scale: 1, transition: enterTx }
                }
                exit={
                  reduced
                    ? { opacity: 0, transition: exitTx }
                    : { opacity: 0, y: 2, scale: 0.985, transition: exitTx }
                }
                className={toneCn(
                  "tone-glass-floating relative w-full max-w-lg overflow-visible rounded-[var(--tone-radius-xl)] border text-[var(--tone-ink)] outline-none focus-visible:shadow-[var(--tone-shadow-focus)]",
                  className,
                )}
              >
                {commandBody}
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>
      </TonePortal>
    );
  }

  return (
    <>
      <span ref={portal.probeRef} style={{ display: "none" }} aria-hidden="true" />
      <BaseDialog.Root
        open={open}
        modal={isTop}
        disablePointerDismissal={!isTop}
        onOpenChange={(nextOpen, details) => {
          if (!nextOpen) {
            if (!isTop && (details.reason === "escape-key" || details.reason === "outside-press")) {
              details.cancel();
              return;
            }
            handleClose();
          }
        }}
      >
        <BaseDialog.Portal container={portal.container}>
          <div
            data-tone-portal-layer="true"
            {...portal.attrs}
            className={portal.className || undefined}
            style={{
              display: "contents",
              ...(portal.inlineVars as React.CSSProperties),
            }}
          >
            <BaseDialog.Backdrop
              style={{
                backgroundColor: "var(--tone-scrim)",
                zIndex,
              }}
              className="tone-modal-scrim tone-scrim-motion fixed inset-0"
            />
            <BaseDialog.Viewport
              style={{
                fontFamily: "var(--tone-font-sans)",
                zIndex,
              }}
              className="pointer-events-none fixed inset-0 flex items-start justify-center p-4 pt-[max(1rem,var(--tone-safe-top))] pb-[max(1rem,var(--tone-keyboard-inset))] sm:pt-24"
            >
              <BaseDialog.Popup
                ref={panelRef}
                initialFocus={inputRef}
                finalFocus={prevFocusRef}
                aria-modal="true"
                aria-label={isZh ? "指令面板" : "Command palette"}
                data-tone-glass-host=""
                data-tone-glass-surface="true"
                className={toneCn(
                  "tone-glass-floating tone-dialog-motion pointer-events-auto relative w-full max-w-lg overflow-visible rounded-[var(--tone-radius-xl)] border text-[var(--tone-ink)] outline-none focus-visible:shadow-[var(--tone-shadow-focus)]",
                  className,
                )}
              >
                <BaseDialog.Title className="sr-only">
                  {isZh ? "指令面板" : "Command palette"}
                </BaseDialog.Title>
                {commandBody}
              </BaseDialog.Popup>
            </BaseDialog.Viewport>
          </div>
        </BaseDialog.Portal>
      </BaseDialog.Root>
    </>
  );
}

export const CommandDialog = ToneCommandDialog;
export type CommandDialogProps = ToneCommandDialogProps;
export type CommandItem = ToneCommandItem;

import { ChevronLeft, ChevronRight, Moon, Sun, X } from "lucide-react";
import { useEffect, useRef } from "react";
import type { ScreenshotAsset } from "../content";

interface LightboxProps {
  open: boolean;
  items: ScreenshotAsset[];
  currentIndex: number;
  useDarkVariant: boolean;
  labels: {
    close: string;
    prev: string;
    next: string;
    lightView: string;
    darkView: string;
    keyboardHint: string;
  };
  onClose: () => void;
  onNavigate: (nextIndex: number) => void;
  onToggleVariant: (dark: boolean) => void;
}

export function Lightbox({
  open,
  items,
  currentIndex,
  useDarkVariant,
  labels,
  onClose,
  onNavigate,
  onToggleVariant,
}: LightboxProps) {
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const asset = items[currentIndex];
  const hasDark = Boolean(asset?.darkSrc);
  const imgSrc = useDarkVariant && asset?.darkSrc ? asset.darkSrc : asset?.lightSrc ?? "";
  const isMobileShot = asset?.aspect === "mobile";

  useEffect(() => {
    if (!open) return;

    previousFocusRef.current = document.activeElement as HTMLElement | null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    // Move focus to close button on open (TONE-MOT-010)
    const raf = window.requestAnimationFrame(() => {
      closeBtnRef.current?.focus();
    });

    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        onNavigate((currentIndex - 1 + items.length) % items.length);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        onNavigate((currentIndex + 1) % items.length);
      }
    }

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("keydown", onKeyDown);
      document.body.style.overflow = prevOverflow;
      previousFocusRef.current?.focus();
    };
  }, [open, currentIndex, items.length, onClose, onNavigate]);

  if (!open || !asset) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={asset.title}
      className="fixed inset-0 z-50 flex flex-col bg-[var(--tone-scrim)] p-3 sm:p-6"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      {/* Top solid bar inside dialog */}
      <div className="tone-dialog-enter mx-auto flex w-full max-w-[1360px] flex-col overflow-hidden rounded-[var(--tone-radius-xl)] border border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] shadow-[var(--tone-shadow-lg)]">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--tone-border)] px-4 py-3 sm:px-5">
          <div className="min-w-0">
            <div className="flex items-center gap-2.5">
              <span className="tone-tabular rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] px-2 py-0.5 font-mono text-[12px] text-[var(--tone-ink-muted)]">
                {currentIndex + 1} / {items.length}
              </span>
              <h3 className="truncate text-[15px] font-semibold text-[var(--tone-ink)]">
                {asset.title}
              </h3>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {hasDark && (
              <div
                role="group"
                aria-label="Screenshot appearance"
                className="inline-flex items-center rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-0.5"
              >
                <button
                  type="button"
                  onClick={() => onToggleVariant(false)}
                  aria-pressed={!useDarkVariant}
                  className={`tone-focus inline-flex h-8 items-center gap-1 rounded-[var(--tone-radius-pill)] px-2.5 text-[12px] font-medium transition-colors duration-150 ${
                    !useDarkVariant
                      ? "bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] shadow-[var(--tone-shadow-xs)]"
                      : "text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                  }`}
                >
                  <Sun className="h-3.5 w-3.5" strokeWidth={1.6} />
                  <span>{labels.lightView}</span>
                </button>
                <button
                  type="button"
                  onClick={() => onToggleVariant(true)}
                  aria-pressed={useDarkVariant}
                  className={`tone-focus inline-flex h-8 items-center gap-1 rounded-[var(--tone-radius-pill)] px-2.5 text-[12px] font-medium transition-colors duration-150 ${
                    useDarkVariant
                      ? "bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] shadow-[var(--tone-shadow-xs)]"
                      : "text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                  }`}
                >
                  <Moon className="h-3.5 w-3.5" strokeWidth={1.6} />
                  <span>{labels.darkView}</span>
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={() => onNavigate((currentIndex - 1 + items.length) % items.length)}
              aria-label={labels.prev}
              className="tone-focus tone-pressable tone-touch-target inline-flex h-9 w-9 items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
            >
              <ChevronLeft className="h-4 w-4" strokeWidth={1.75} />
            </button>

            <button
              type="button"
              onClick={() => onNavigate((currentIndex + 1) % items.length)}
              aria-label={labels.next}
              className="tone-focus tone-pressable tone-touch-target inline-flex h-9 w-9 items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
            >
              <ChevronRight className="h-4 w-4" strokeWidth={1.75} />
            </button>

            <button
              ref={closeBtnRef}
              type="button"
              onClick={onClose}
              aria-label={labels.close}
              className="tone-focus tone-pressable tone-touch-target inline-flex h-9 w-9 items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)]"
            >
              <X className="h-4 w-4" strokeWidth={1.75} />
            </button>
          </div>
        </div>

        {/* Image canvas */}
        <div className="flex max-h-[calc(100dvh-160px)] min-h-[280px] items-center justify-center overflow-auto bg-[var(--tone-bg-subtle)] p-3 sm:p-5">
          <img
            key={imgSrc}
            src={imgSrc}
            alt={asset.title}
            className={`tone-stage-enter rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] object-contain shadow-[var(--tone-shadow-sm)] ${
              isMobileShot
                ? "max-h-[calc(100dvh-210px)] w-auto max-w-[390px]"
                : "max-h-[calc(100dvh-210px)] w-full max-w-[1280px]"
            }`}
          />
        </div>

        {/* Caption footer */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tone-border)] px-4 py-3 text-[13px] text-[var(--tone-ink-secondary)] sm:px-5">
          <p className="min-w-0 flex-1">{asset.caption}</p>
          <span className="hidden shrink-0 font-mono text-[12px] text-[var(--tone-ink-muted)] sm:inline">
            {labels.keyboardHint}
          </span>
        </div>
      </div>
    </div>
  );
}

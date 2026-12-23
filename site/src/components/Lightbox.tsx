import { ChevronLeft, ChevronRight, Moon, Sun, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ScreenshotAsset } from "../content";
import { SegmentedControl } from "./SegmentedControl";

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
  const [rendered, setRendered] = useState(open);
  const [phase, setPhase] = useState<"opening" | "open" | "closing">(open ? "open" : "closing");
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const asset = items[currentIndex];
  const hasDark = Boolean(asset?.darkSrc);
  const imgSrc = useDarkVariant && asset?.darkSrc ? asset.darkSrc : asset?.lightSrc ?? "";
  const isMobileShot = asset?.aspect === "mobile";

  const appearanceOptions = useMemo(
    () => [
      {
        value: "light" as const,
        label: (
          <span className="inline-flex items-center gap-1">
            <Sun className="h-3.5 w-3.5" strokeWidth={1.6} />
            <span>{labels.lightView}</span>
          </span>
        ),
      },
      {
        value: "dark" as const,
        label: (
          <span className="inline-flex items-center gap-1">
            <Moon className="h-3.5 w-3.5" strokeWidth={1.6} />
            <span>{labels.darkView}</span>
          </span>
        ),
      },
    ],
    [labels.darkView, labels.lightView],
  );

  // Mount and transition via CSS + onTransitionEnd (TONE-MOT-004 / TONE-MOT-005 / TONE-MOT-008)
  useEffect(() => {
    if (open) {
      if (!rendered) {
        previousFocusRef.current = document.activeElement as HTMLElement | null;
      }
      setRendered(true);
      const isInstant = document.documentElement.getAttribute("data-tone-motion") === "instant";
      if (isInstant) {
        setPhase("open");
        return;
      }
      setPhase("opening");
      let raf2 = 0;
      const raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => {
          setPhase("open");
        });
      });
      return () => {
        window.cancelAnimationFrame(raf1);
        window.cancelAnimationFrame(raf2);
      };
    }

    if (!rendered) return;
    const isInstant = document.documentElement.getAttribute("data-tone-motion") === "instant";
    if (isInstant) {
      setRendered(false);
      setPhase("closing");
      previousFocusRef.current?.focus();
      previousFocusRef.current = null;
      return;
    }

    setPhase("closing");
  }, [open, rendered]);

  // Focus management: focus close button once rendered, restore on unmount (TONE-MOT-010)
  useEffect(() => {
    if (!rendered || !open) return;
    closeBtnRef.current?.focus();
  }, [rendered, open]);

  useEffect(() => {
    if (!rendered) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [rendered]);

  useEffect(() => {
    if (!open) return;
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
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, currentIndex, items.length, onClose, onNavigate]);

  if (!rendered || !asset) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={asset.title}
      data-state={phase}
      onTransitionEnd={(e) => {
        if (e.target === e.currentTarget && phase === "closing") {
          setRendered(false);
          previousFocusRef.current?.focus();
          previousFocusRef.current = null;
        }
      }}
      className="tone-dialog-backdrop fixed inset-0 z-50 flex items-center justify-center bg-[var(--tone-scrim)] p-3 sm:p-6"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        data-state={phase}
        className="tone-dialog-panel mx-auto flex w-full max-w-[1320px] flex-col overflow-hidden rounded-[var(--tone-radius-xl)] border border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] shadow-[var(--tone-shadow-lg)]"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--tone-border-subtle)] px-4 py-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="tone-tabular font-mono text-[12px] text-[var(--tone-ink-muted)]">
              {currentIndex + 1}/{items.length}
            </span>
            <h3 className="truncate text-[15px] font-semibold text-[var(--tone-ink)]">
              {asset.title}
            </h3>
          </div>

          <div className="flex items-center gap-1.5">
            {hasDark && (
              <SegmentedControl
                idPrefix="lightbox-theme"
                ariaLabel="Appearance"
                size="sm"
                options={appearanceOptions}
                value={useDarkVariant ? "dark" : "light"}
                onChange={(val) => onToggleVariant(val === "dark")}
              />
            )}

            <button
              type="button"
              onClick={() => onNavigate((currentIndex - 1 + items.length) % items.length)}
              aria-label={labels.prev}
              className="tone-btn tone-btn-ghost tone-focus tone-touch-target h-9 w-9 p-0"
            >
              <ChevronLeft className="h-4 w-4" strokeWidth={1.6} />
            </button>

            <button
              type="button"
              onClick={() => onNavigate((currentIndex + 1) % items.length)}
              aria-label={labels.next}
              className="tone-btn tone-btn-ghost tone-focus tone-touch-target h-9 w-9 p-0"
            >
              <ChevronRight className="h-4 w-4" strokeWidth={1.6} />
            </button>

            <button
              ref={closeBtnRef}
              type="button"
              onClick={onClose}
              aria-label={labels.close}
              className="tone-btn tone-btn-ghost tone-focus tone-touch-target h-9 w-9 p-0 text-[var(--tone-ink)]"
            >
              <X className="h-4 w-4" strokeWidth={1.6} />
            </button>
          </div>
        </div>

        {/* Borderless recessed canvas inside modal (P0-04 / TONE-020) */}
        <div className="flex max-h-[calc(100dvh-160px)] min-h-[260px] items-center justify-center overflow-auto bg-[var(--tone-bg-subtle)] p-3 sm:p-5">
          <img
            key={imgSrc}
            src={imgSrc}
            alt={asset.title}
            className={`tone-stage-enter rounded-[var(--tone-radius-md)] object-contain shadow-[var(--tone-shadow-card)] ${
              isMobileShot
                ? "max-h-[calc(100dvh-210px)] w-auto max-w-[390px]"
                : "max-h-[calc(100dvh-210px)] w-full max-w-[1240px]"
            }`}
          />
        </div>

        <div className="border-t border-[var(--tone-border-subtle)] px-4 py-3 text-[13px] text-[var(--tone-ink-secondary)] sm:px-5">
          {asset.caption}
        </div>
      </div>
    </div>
  );
}

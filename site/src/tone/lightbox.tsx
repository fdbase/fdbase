/* @tone-ui-primitive */
import { ChevronLeft, ChevronRight, ImageOff, X, ZoomIn, ZoomOut } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import * as React from "react";
import { toneCn } from "./cn";
import { TONE_ICON_STROKE } from "./icons";
import {
  resolveToneTransition,
  TONE_ENTER_TRANSITION,
  TONE_EXIT_TRANSITION,
  TONE_SPRING_FLUID,
} from "./motion-tokens";
import { TonePortal, useDialogA11y } from "./portal";
import { usePresence } from "./presence";
import {
  isImeComposing,
  isToneEditableTarget,
  isToneZhLocale,
  ToneGlassSurfaceProvider,
  type ToneLocale,
  triggerToneHaptic,
  useToneLocale,
  useToneMotionMode,
} from "./runtime";
import { ToneSpinner } from "./spinner";

export interface ToneLightboxItem {
  src: string;
  alt?: string;
  title?: string;
  caption?: string;
  thumbnail?: string;
  aspect?: "desktop" | "mobile";
}

export interface ToneLightboxProps {
  open: boolean;
  onClose: () => void;
  items: ReadonlyArray<ToneLightboxItem>;
  index?: number;
  defaultIndex?: number;
  onIndexChange?: (index: number) => void;
  loop?: boolean;
  showThumbnails?: boolean;
  closeOnBackdropClick?: boolean;
  headerExtra?: React.ReactNode;
  locale?: ToneLocale;
  className?: string;
}

const LIGHTBOX_MIN_ZOOM = 0.75;
const LIGHTBOX_MAX_ZOOM = 3;
const LIGHTBOX_ZOOM_STEP = 0.25;

function clampPan(x: number, y: number, zoom: number): { x: number; y: number } {
  if (zoom <= 1) return { x: 0, y: 0 };
  const vw = typeof window !== "undefined" ? window.innerWidth : 1024;
  const vh = typeof window !== "undefined" ? window.innerHeight : 768;
  const maxX = Math.max(80, (zoom - 1) * vw * 0.45);
  const maxY = Math.max(80, (zoom - 1) * vh * 0.36);
  return {
    x: Math.max(-maxX, Math.min(maxX, x)),
    y: Math.max(-maxY, Math.min(maxY, y)),
  };
}

/**
 * Official Tone UI v1.3 fullscreen portal Lightbox with `usePresence` zero-desync modal open/close,
 * `TONE_SPRING_FLUID` spring zoom/pan, directional slide crossfade, keyboard navigation,
 * floating toolbar capsule, and synchronized thumbnail strip.
 */
export function ToneLightbox({
  open,
  onClose,
  items,
  index: controlledIndex,
  defaultIndex = 0,
  onIndexChange,
  loop = true,
  showThumbnails = true,
  closeOnBackdropClick = true,
  headerExtra,
  locale: localeProp,
  className = "",
}: ToneLightboxProps) {
  const isZh = isToneZhLocale(useToneLocale(localeProp));
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const panelRef = React.useRef<HTMLDivElement | null>(null);
  const stageRef = React.useRef<HTMLDivElement | null>(null);
  const thumbRefs = React.useRef<Array<HTMLButtonElement | null>>([]);
  const lastWheelAtRef = React.useRef(0);
  const panDragRef = React.useRef<{
    active: boolean;
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  }>({ active: false, pointerId: -1, startX: 0, startY: 0, originX: 0, originY: 0 });

  const { present, state } = usePresence(open, 120, panelRef);

  const { zIndex, isTop } = useDialogA11y(open, panelRef, onClose, {
    closeOnEscape: true,
    lockScroll: true,
    restoreFocus: true,
    initialFocus: "panel",
  });

  const isControlled = controlledIndex !== undefined;
  const [uncontrolledIdx, setUncontrolledIdx] = React.useState(defaultIndex);
  const rawIdx = isControlled ? controlledIndex : uncontrolledIdx;
  const safeIdx = items.length > 0 ? Math.max(0, Math.min(items.length - 1, rawIdx)) : 0;
  const currentItem = items[safeIdx];

  const [zoom, setZoom] = React.useState(1);
  const [pan, setPan] = React.useState({ x: 0, y: 0 });
  const [panning, setPanning] = React.useState(false);
  const [slideDir, setSlideDir] = React.useState<1 | -1 | 0>(0);
  const [mediaStatus, setMediaStatus] = React.useState<"loading" | "loaded" | "error">("loaded");

  const hasMultiple = items.length > 1;
  const canPrev = hasMultiple && (loop || safeIdx > 0);
  const canNext = hasMultiple && (loop || safeIdx < items.length - 1);

  const resetTransform = React.useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setPanning(false);
  }, []);

  React.useEffect(() => {
    resetTransform();
    setMediaStatus("loaded");
  }, [safeIdx, open, currentItem?.src, resetTransform]);

  React.useEffect(() => {
    if (!open) setSlideDir(0);
  }, [open]);

  const goTo = React.useCallback(
    (next: number, explicitDir?: 1 | -1, focusThumb = false) => {
      if (items.length === 0) return;
      const target = loop
        ? ((next % items.length) + items.length) % items.length
        : Math.max(0, Math.min(items.length - 1, next));
      if (target === safeIdx) return;
      const inferredDir: 1 | -1 = explicitDir ?? (next > safeIdx ? 1 : -1);
      setSlideDir(inferredDir);
      triggerToneHaptic("selection");
      if (!isControlled) setUncontrolledIdx(target);
      onIndexChange?.(target);
      if (focusThumb && typeof window !== "undefined") {
        window.requestAnimationFrame(() => {
          const el = thumbRefs.current[target];
          el?.focus();
          el?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        });
      }
    },
    [items.length, loop, safeIdx, isControlled, onIndexChange],
  );

  React.useEffect(() => {
    if (!open || !showThumbnails || !hasMultiple) return;
    thumbRefs.current[safeIdx]?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [open, showThumbnails, hasMultiple, safeIdx]);

  const springFluidTx = resolveToneTransition(TONE_SPRING_FLUID, motionMode);
  const slideEnterTx = resolveToneTransition(TONE_ENTER_TRANSITION, motionMode);
  const slideExitTx = resolveToneTransition(TONE_EXIT_TRANSITION, motionMode);

  const stepZoom = React.useCallback((delta: number) => {
    setZoom((prev) => {
      const next =
        Math.round(Math.min(LIGHTBOX_MAX_ZOOM, Math.max(LIGHTBOX_MIN_ZOOM, prev + delta)) * 100) /
        100;
      setPan((p) => clampPan(p.x, p.y, next));
      return next;
    });
  }, []);

  React.useEffect(() => {
    const el = stageRef.current;
    if (!el || !open) return;
    const onWheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) < 4) return;
      e.preventDefault();
      const now = performance.now();
      if (now - lastWheelAtRef.current < 45) return;
      lastWheelAtRef.current = now;
      const step = e.ctrlKey
        ? LIGHTBOX_ZOOM_STEP
        : Math.min(LIGHTBOX_ZOOM_STEP, Math.abs(e.deltaY) / 240);
      stepZoom(e.deltaY < 0 ? step : -step);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [open, stepZoom]);

  React.useEffect(() => {
    if (!open || !isTop) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isImeComposing(e) || e.metaKey || e.ctrlKey || e.altKey) return;
      if (isToneEditableTarget(e.target)) return;
      const inThumbRail = Boolean((e.target as HTMLElement | null)?.closest?.('[role="tablist"]'));
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        goTo(safeIdx - 1, -1, inThumbRail);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        goTo(safeIdx + 1, 1, inThumbRail);
      } else if (e.key === "Home" && hasMultiple) {
        e.preventDefault();
        goTo(0, -1, inThumbRail);
      } else if (e.key === "End" && hasMultiple) {
        e.preventDefault();
        goTo(items.length - 1, 1, inThumbRail);
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        stepZoom(LIGHTBOX_ZOOM_STEP);
      } else if (e.key === "-") {
        e.preventDefault();
        stepZoom(-LIGHTBOX_ZOOM_STEP);
      } else if (e.key === "0") {
        e.preventDefault();
        resetTransform();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, isTop, hasMultiple, items.length, goTo, safeIdx, stepZoom, resetTransform]);

  const handleImagePointerDown = (e: React.PointerEvent<HTMLImageElement>) => {
    if (zoom <= 1 || e.button !== 0) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    panDragRef.current = {
      active: true,
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      originX: pan.x,
      originY: pan.y,
    };
    setPanning(true);
  };

  const handleImagePointerMove = (e: React.PointerEvent<HTMLImageElement>) => {
    const d = panDragRef.current;
    if (!d.active || d.pointerId !== e.pointerId) return;
    const dx = e.clientX - d.startX;
    const dy = e.clientY - d.startY;
    setPan(clampPan(d.originX + dx, d.originY + dy, zoom));
  };

  const handleImagePointerUp = (e: React.PointerEvent<HTMLImageElement>) => {
    const d = panDragRef.current;
    if (!d.active || d.pointerId !== e.pointerId) return;
    d.active = false;
    setPanning(false);
  };

  if (!present || !currentItem) return null;

  const isMobileShot = currentItem.aspect === "mobile";

  return (
    <TonePortal>
      <div
        ref={panelRef}
        data-slot="lightbox"
        data-state={state}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={
          currentItem.title ?? currentItem.alt ?? (isZh ? "图片预览" : "Image lightbox")
        }
        data-tone-mode="dark"
        onClick={closeOnBackdropClick ? onClose : undefined}
        style={{
          zIndex,
          fontFamily: "var(--tone-font-sans)",
        }}
        className={toneCn(
          "tone-lightbox-backdrop dark fixed inset-0 flex flex-col justify-between outline-none select-none focus-visible:shadow-[var(--tone-shadow-focus)]",
          className,
        )}
      >
        {/* Non-blurred deep semantic scrim */}
        <div
          aria-hidden="true"
          style={{
            backgroundColor: "color-mix(in srgb, var(--tone-bg) 92%, transparent)",
          }}
          className="tone-modal-scrim pointer-events-none fixed inset-0 -z-10"
        />

        {/* Top header bar */}
        <div
          onClick={(e) => e.stopPropagation()}
          className="flex shrink-0 flex-wrap items-center justify-between gap-3 px-4 pt-4 pb-2 sm:px-6"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            {hasMultiple && (
              <span className="tone-glass-floating tone-tabular inline-flex items-center rounded-[var(--tone-radius-pill)] border px-2.5 py-0.5 font-mono text-[12px] font-medium text-[var(--tone-ink)]">
                {safeIdx + 1} / {items.length}
              </span>
            )}
            {currentItem.title && (
              <h3 className="truncate text-[15px] font-semibold text-[var(--tone-ink)]">
                {currentItem.title}
              </h3>
            )}
          </div>

          <div className="flex items-center gap-2">
            {headerExtra}

            <button
              type="button"
              data-slot="lightbox-close"
              onClick={onClose}
              aria-label={isZh ? "关闭预览" : "Close preview"}
              className="tone-glass-floating tone-pressable tone-press-icon tone-focus tone-touch-target relative inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full border text-[var(--tone-ink)]"
            >
              <X size={16} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </button>
          </div>
        </div>

        {/* Center media stage */}
        <div
          ref={stageRef}
          data-state={state}
          onClick={(e) => {
            if (e.target === e.currentTarget && closeOnBackdropClick) onClose();
          }}
          className="tone-lightbox-stage relative flex min-h-0 flex-1 items-center justify-center overflow-hidden px-4 py-2 sm:px-14"
        >
          {canPrev && (
            <div className="absolute start-3 z-20 sm:start-5">
              <button
                type="button"
                data-slot="lightbox-prev"
                onClick={(e) => {
                  e.stopPropagation();
                  goTo(safeIdx - 1, -1);
                }}
                aria-label={isZh ? "上一张" : "Previous"}
                className="tone-glass-floating tone-pressable tone-press-icon tone-focus tone-touch-target relative inline-flex h-10 w-10 cursor-pointer items-center justify-center rounded-full border text-[var(--tone-ink)]"
              >
                <ChevronLeft size={18} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </button>
            </div>
          )}

          <div
            onClick={(e) => e.stopPropagation()}
            className="flex max-h-full max-w-full items-center justify-center"
          >
            <AnimatePresence mode="popLayout" initial={false} custom={slideDir}>
              <motion.div
                key={`${safeIdx}-${currentItem.src}`}
                custom={slideDir}
                variants={{
                  enter: (dir: 1 | -1 | 0) =>
                    motionMode === "instant"
                      ? { opacity: 1, x: 0, scale: 1 }
                      : reduced
                        ? { opacity: 0 }
                        : dir === 0
                          ? { opacity: 0, scale: 0.96 }
                          : { opacity: 0, x: dir * 24 },
                  center: { opacity: 1, x: 0, scale: 1 },
                  exit: (dir: 1 | -1 | 0) =>
                    reduced
                      ? { opacity: 0, transition: slideExitTx }
                      : dir === 0
                        ? { opacity: 0, scale: 0.97, transition: slideExitTx }
                        : { opacity: 0, x: -dir * 24, transition: slideExitTx },
                }}
                initial="enter"
                animate="center"
                exit="exit"
                transition={slideEnterTx}
                className="relative flex min-h-[160px] min-w-[200px] items-center justify-center"
              >
                {mediaStatus === "loading" && (
                  <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
                    <ToneSpinner size="lg" />
                  </div>
                )}
                {mediaStatus === "error" ? (
                  <div
                    role="alert"
                    className="flex flex-col items-center gap-2 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] px-8 py-10 text-center text-[var(--tone-ink-muted)]"
                  >
                    <ImageOff
                      size={24}
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                      aria-hidden="true"
                    />
                    <span className="text-[14px] font-medium text-[var(--tone-ink)]">
                      {isZh ? "图片加载失败" : "Failed to load image"}
                    </span>
                  </div>
                ) : (
                  <motion.img
                    src={currentItem.src}
                    alt={currentItem.alt ?? currentItem.title ?? ""}
                    draggable={false}
                    onLoad={() => setMediaStatus("loaded")}
                    onError={() => setMediaStatus("error")}
                    onPointerDown={handleImagePointerDown}
                    onPointerMove={handleImagePointerMove}
                    onPointerUp={handleImagePointerUp}
                    onPointerCancel={handleImagePointerUp}
                    animate={{
                      scale: zoom,
                      x: pan.x,
                      y: pan.y,
                    }}
                    transition={panning ? { duration: 0 } : springFluidTx}
                    onDoubleClick={(e) => {
                      e.stopPropagation();
                      if (zoom > 1) {
                        resetTransform();
                      } else {
                        setZoom(1.75);
                      }
                    }}
                    onDragStart={(e) => e.preventDefault()}
                    className={toneCn(
                      "tone-opacity-transition touch-none rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] object-contain shadow-[var(--tone-shadow-lg)] select-none",
                      isMobileShot
                        ? "max-h-[68vh] w-auto max-w-[390px]"
                        : "max-h-[68vh] max-w-[90vw]",
                      mediaStatus === "loading" ? "opacity-0" : "opacity-100",
                      zoom > 1 ? "cursor-grab active:cursor-grabbing" : "cursor-zoom-in",
                    )}
                  />
                )}
              </motion.div>
            </AnimatePresence>
          </div>

          {canNext && (
            <div className="absolute end-3 z-20 sm:end-5">
              <button
                type="button"
                data-slot="lightbox-next"
                onClick={(e) => {
                  e.stopPropagation();
                  goTo(safeIdx + 1, 1);
                }}
                aria-label={isZh ? "下一张" : "Next"}
                className="tone-glass-floating tone-pressable tone-press-icon tone-focus tone-touch-target relative inline-flex h-10 w-10 cursor-pointer items-center justify-center rounded-full border text-[var(--tone-ink)]"
              >
                <ChevronRight size={18} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </button>
            </div>
          )}
        </div>

        {/* Bottom caption + floating control capsule + thumbnail rail */}
        <div
          onClick={(e) => e.stopPropagation()}
          className="flex shrink-0 flex-col items-center gap-2.5 px-4 pt-2 pb-4"
        >
          {currentItem.caption && (
            <p className="max-w-[680px] text-center text-[13px] leading-relaxed text-[var(--tone-ink-secondary)]">
              {currentItem.caption}
            </p>
          )}

          <ToneGlassSurfaceProvider tier="floating">
            <div
              role="toolbar"
              aria-label={isZh ? "图片控制栏" : "Image controls"}
              className="tone-glass-floating relative inline-flex max-w-full items-center gap-1 overflow-x-auto rounded-[var(--tone-radius-pill)] border p-1 text-[var(--tone-ink)]"
            >
              {hasMultiple && (
                <>
                  <button
                    type="button"
                    data-slot="lightbox-action"
                    disabled={!canPrev}
                    onClick={() => goTo(safeIdx - 1, -1)}
                    aria-label={isZh ? "上一张" : "Previous"}
                    className="tone-focus tone-pressable tone-press-icon tone-touch-target inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full hover:bg-[var(--tone-bg-hover)] disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    <ChevronLeft size={15} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  </button>
                  <button
                    type="button"
                    data-slot="lightbox-action"
                    disabled={!canNext}
                    onClick={() => goTo(safeIdx + 1, 1)}
                    aria-label={isZh ? "下一张" : "Next"}
                    className="tone-focus tone-pressable tone-press-icon tone-touch-target inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full hover:bg-[var(--tone-bg-hover)] disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    <ChevronRight size={15} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  </button>
                  <span
                    aria-hidden="true"
                    className="mx-0.5 h-4 w-px shrink-0 bg-[var(--tone-border)]"
                  />
                </>
              )}

              <button
                type="button"
                data-slot="lightbox-action"
                disabled={zoom <= LIGHTBOX_MIN_ZOOM}
                onClick={() => stepZoom(-LIGHTBOX_ZOOM_STEP)}
                aria-label={isZh ? "缩小" : "Zoom out"}
                className="tone-focus tone-pressable tone-press-icon tone-touch-target inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full hover:bg-[var(--tone-bg-hover)] disabled:cursor-not-allowed disabled:opacity-35"
              >
                <ZoomOut size={15} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </button>

              <button
                type="button"
                data-slot="lightbox-action"
                onClick={resetTransform}
                aria-label={isZh ? "重置 1:1 比例" : "Reset zoom to 1:1"}
                className="tone-focus tone-tabular tone-pressable tone-touch-target inline-flex h-9 min-w-[52px] shrink-0 cursor-pointer items-center justify-center rounded-[var(--tone-radius-pill)] px-2 text-[13px] font-medium hover:bg-[var(--tone-bg-hover)]"
              >
                {zoom === 1 ? "1:1" : `${Math.round(zoom * 100)}%`}
              </button>

              <button
                type="button"
                data-slot="lightbox-action"
                disabled={zoom >= LIGHTBOX_MAX_ZOOM}
                onClick={() => stepZoom(LIGHTBOX_ZOOM_STEP)}
                aria-label={isZh ? "放大" : "Zoom in"}
                className="tone-focus tone-pressable tone-press-icon tone-touch-target inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-full hover:bg-[var(--tone-bg-hover)] disabled:cursor-not-allowed disabled:opacity-35"
              >
                <ZoomIn size={15} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </button>
            </div>
          </ToneGlassSurfaceProvider>

          {showThumbnails && hasMultiple && (
            <div
              role="tablist"
              aria-label={isZh ? "缩略图列表" : "Thumbnails"}
              className="tone-no-scrollbar flex max-w-full items-center gap-1.5 overflow-x-auto px-2 py-0.5"
            >
              {items.map((item, idx) => {
                const active = idx === safeIdx;
                return (
                  <button
                    key={`${idx}-${item.src}`}
                    ref={(el) => {
                      thumbRefs.current[idx] = el;
                    }}
                    type="button"
                    role="tab"
                    data-slot="lightbox-thumb"
                    tabIndex={active ? 0 : -1}
                    aria-selected={active}
                    aria-label={
                      item.title ?? (isZh ? `第 ${idx + 1} 张图片` : `Image ${idx + 1}`)
                    }
                    onClick={() => goTo(idx, idx > safeIdx ? 1 : -1)}
                    className={toneCn(
                      "tone-focus tone-thumb-transition h-11 w-11 shrink-0 cursor-pointer overflow-hidden rounded-[var(--tone-radius-sm)] border",
                      active
                        ? "scale-105 border-[var(--tone-ink)] opacity-100"
                        : "border-[var(--tone-border)] opacity-55 hover:opacity-90",
                    )}
                  >
                    <img
                      src={item.thumbnail ?? item.src}
                      alt=""
                      className="h-full w-full object-cover object-top"
                    />
                  </button>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </TonePortal>
  );
}

import { ChevronLeft, ChevronRight, Maximize2 } from "lucide-react";
import type { KeyboardEvent, MouseEvent } from "react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { Locale } from "../content";
import type { BilingualCopy, FitoutScreenshotSlide } from "../data/fitoutShowrooms";
import type { RegistryEntry } from "../data/registry";
import { ToneButton, ToneLightbox, type ToneLightboxItem } from "../tone";

export interface FitoutGalleryProps {
  locale: Locale;
  slides: readonly FitoutScreenshotSlide[];
  entryMap: Map<string, RegistryEntry>;
  onNavigate: (path: string) => void;
}

function handleInternalLink(
  e: MouseEvent<HTMLAnchorElement>,
  path: string,
  onNavigate: (nextPath: string) => void,
) {
  if (
    e.defaultPrevented ||
    e.button !== 0 ||
    e.metaKey ||
    e.ctrlKey ||
    e.shiftKey ||
    e.altKey
  ) {
    return;
  }
  e.preventDefault();
  onNavigate(path);
}

export function FitoutGallery({
  locale,
  slides,
  entryMap,
  onNavigate,
}: FitoutGalleryProps) {
  const isZh = locale === "zh";
  const pick = useCallback((text: BilingualCopy) => (isZh ? text.zh : text.en), [isZh]);

  const galleryId = useId();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [activeIndex, setActiveIndex] = useState(0);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  // Reset active slide when switching between Trade and Law Firm showrooms
  const slidesKey = slides[0]?.id ?? "";
  useEffect(() => {
    setActiveIndex(0);
    setLightboxOpen(false);
  }, [slidesKey]);

  const safeIndex = Math.max(0, Math.min(slides.length - 1, activeIndex));
  const activeSlide = slides[safeIndex];

  const lightboxItems = useMemo<ToneLightboxItem[]>(
    () =>
      slides.map((slide) => ({
        src: slide.src,
        thumbnail: slide.src,
        alt: pick(slide.title),
        title: `${pick(slide.roleLabel)} — ${pick(slide.title)}`,
        caption: pick(slide.caption),
        aspect: "desktop" as const,
      })),
    [slides, pick],
  );

  const handlePrev = useCallback(() => {
    setActiveIndex((prev) => (prev - 1 + slides.length) % slides.length);
  }, [slides.length]);

  const handleNext = useCallback(() => {
    setActiveIndex((prev) => (prev + 1) % slides.length);
  }, [slides.length]);

  const handleTabListKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDivElement>) => {
      if (slides.length <= 1) return;
      let nextIdx: number | null = null;
      if (e.key === "ArrowRight") {
        nextIdx = (safeIndex + 1) % slides.length;
      } else if (e.key === "ArrowLeft") {
        nextIdx = (safeIndex - 1 + slides.length) % slides.length;
      } else if (e.key === "Home") {
        nextIdx = 0;
      } else if (e.key === "End") {
        nextIdx = slides.length - 1;
      }
      if (nextIdx === null) return;
      e.preventDefault();
      setActiveIndex(nextIdx);
      tabRefs.current[nextIdx]?.focus();
    },
    [safeIndex, slides.length],
  );

  if (!activeSlide) return null;

  const stagePanelId = `${galleryId}-panel`;
  const activeTabId = `${galleryId}-tab-${safeIndex}`;

  return (
    <div className="space-y-4">
      {/* Main Interactive Stage */}
      <div
        id={stagePanelId}
        role="tabpanel"
        aria-labelledby={activeTabId}
        className="overflow-hidden rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]"
      >
        {/* Stage Header: Role + Index + Prev/Next + Fullscreen */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--tone-border-subtle)] px-4 py-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="tone-tabular inline-flex shrink-0 items-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2 py-0.5 font-mono text-[12px] font-medium text-[var(--tone-ink)]">
              {String(safeIndex + 1).padStart(2, "0")} / {String(slides.length).padStart(2, "0")}
            </span>
            <span className="truncate text-[13.5px] font-medium text-[var(--tone-ink-secondary)]">
              {pick(activeSlide.roleLabel)}
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <ToneButton
              variant="ghost"
              size="icon"
              onClick={handlePrev}
              aria-label={isZh ? "上一张实机截图" : "Previous screenshot"}
            >
              <ChevronLeft className="h-4 w-4" strokeWidth={1.7} />
            </ToneButton>
            <ToneButton
              variant="ghost"
              size="icon"
              onClick={handleNext}
              aria-label={isZh ? "下一张实机截图" : "Next screenshot"}
            >
              <ChevronRight className="h-4 w-4" strokeWidth={1.7} />
            </ToneButton>
            <ToneButton
              variant="secondary"
              size="sm"
              onClick={() => setLightboxOpen(true)}
              aria-label={isZh ? "全屏放大查看" : "Inspect full screen"}
            >
              <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.7} />
              <span className="hidden sm:inline">{isZh ? "放大查看" : "Zoom"}</span>
            </ToneButton>
          </div>
        </div>

        {/* Crisp 1440x900 (16:10) Live Screenshot Canvas */}
        <div className="relative bg-[var(--tone-bg-stage)]">
          <button
            type="button"
            onClick={() => setLightboxOpen(true)}
            aria-label={`${isZh ? "全屏查看" : "Inspect full screen"}: ${pick(activeSlide.title)}`}
            className="tone-focus group relative block aspect-[16/10] w-full cursor-zoom-in overflow-hidden border-0 bg-transparent p-0 text-left"
          >
            <img
              src={activeSlide.src}
              alt={pick(activeSlide.title)}
              width={1440}
              height={900}
              loading="eager"
              decoding="async"
              className="h-full w-full object-cover object-top"
            />
            <span
              aria-hidden="true"
              className="tone-glass-media pointer-events-none absolute right-3 bottom-3 inline-flex items-center gap-1.5 rounded-[var(--tone-radius-pill)] px-3 py-1.5 text-[12px] font-medium opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-visible:opacity-100"
            >
              <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.7} />
              <span>{isZh ? "点击放大 1440×900 原图" : "Click to zoom 1440×900"}</span>
            </span>
          </button>
        </div>

        {/* Scene Caption + Matched Plugin Pills */}
        <div className="border-t border-[var(--tone-border-subtle)] bg-[var(--tone-bg-surface)] px-4 py-4 sm:px-5">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
            <div className="max-w-[680px]">
              <h3 className="text-[15.5px] leading-[1.35] font-semibold text-[var(--tone-ink)]">
                {pick(activeSlide.title)}
              </h3>
              <p className="mt-1.5 text-[14px] leading-[1.65] text-[var(--tone-ink-secondary)]">
                {pick(activeSlide.caption)}
              </p>
            </div>

            {activeSlide.plugins.length > 0 && (
              <div className="flex shrink-0 flex-wrap items-center gap-1.5 sm:max-w-[260px] sm:justify-end">
                {activeSlide.plugins.map((pluginSlug) => {
                  const hasEntry = entryMap.has(pluginSlug);
                  if (hasEntry) {
                    const href = `/extensions/${pluginSlug}`;
                    return (
                      <a
                        key={pluginSlug}
                        href={href}
                        onClick={(e) => handleInternalLink(e, href, onNavigate)}
                        className="tone-focus tone-link-transition inline-flex items-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2 py-1 font-mono text-[12px] font-medium text-[var(--tone-ink-secondary)] hover:border-[var(--tone-border-strong)] hover:text-[var(--tone-ink)]"
                      >
                        {pluginSlug}
                      </a>
                    );
                  }
                  return (
                    <span
                      key={pluginSlug}
                      className="inline-flex items-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-2 py-1 font-mono text-[12px] text-[var(--tone-ink-muted)]"
                    >
                      {pluginSlug}
                    </span>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* 6-Shot Interactive Thumbnail Selector Strip */}
      <div
        role="tablist"
        aria-label={isZh ? "切换 6 张实机画面" : "Switch live screenshots"}
        onKeyDown={handleTabListKeyDown}
        className="grid grid-cols-2 gap-2.5 sm:grid-cols-3 lg:grid-cols-6"
      >
        {slides.map((slide, idx) => {
          const selected = idx === safeIndex;
          return (
            <button
              key={slide.id}
              ref={(el) => {
                tabRefs.current[idx] = el;
              }}
              id={`${galleryId}-tab-${idx}`}
              type="button"
              role="tab"
              tabIndex={selected ? 0 : -1}
              aria-selected={selected}
              aria-controls={stagePanelId}
              onClick={() => setActiveIndex(idx)}
              className={`tone-focus tone-pressable flex min-w-0 flex-col overflow-hidden rounded-[var(--tone-radius-md)] border text-left transition-colors duration-150 ${
                selected
                  ? "border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] shadow-[var(--tone-shadow-xs)]"
                  : "border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] hover:border-[var(--tone-border)]"
              }`}
            >
              <div className="aspect-[16/10] w-full overflow-hidden border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-stage)]">
                <img
                  src={slide.src}
                  alt={pick(slide.shortLabel)}
                  width={288}
                  height={180}
                  loading="lazy"
                  decoding="async"
                  className="h-full w-full object-cover object-top"
                />
              </div>
              <div className="flex items-center gap-1.5 px-2.5 py-2">
                <span className="tone-tabular shrink-0 font-mono text-[12px] text-[var(--tone-ink-faint)]">
                  0{idx + 1}
                </span>
                <span
                  className={`truncate text-[12.5px] leading-[1.3] ${
                    selected
                      ? "font-semibold text-[var(--tone-ink)]"
                      : "font-medium text-[var(--tone-ink-secondary)]"
                  }`}
                >
                  {pick(slide.shortLabel)}
                </span>
              </div>
            </button>
          );
        })}
      </div>

      {/* Fullscreen Lightbox */}
      <ToneLightbox
        open={lightboxOpen}
        items={lightboxItems}
        index={safeIndex}
        onIndexChange={setActiveIndex}
        onClose={() => setLightboxOpen(false)}
        locale={locale}
      />
    </div>
  );
}

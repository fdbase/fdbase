import { CheckCircle2, ChevronLeft, ChevronRight, ShieldCheck } from "lucide-react";
import type { KeyboardEvent, MouseEvent } from "react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { Locale } from "../content";
import type { BilingualCopy, FitoutScreenshotSlide } from "../data/fitoutShowrooms";
import type { RegistryEntry } from "../data/registry";
import { ToneButton } from "../tone";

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

  const slidesKey = slides[0]?.id ?? "";
  useEffect(() => {
    setActiveIndex(0);
  }, [slidesKey]);

  const safeIndex = Math.max(0, Math.min(slides.length - 1, activeIndex));
  const activeSlide = slides[safeIndex];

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
      {/* Main Interactive Structured Preview Stage */}
      <div
        id={stagePanelId}
        role="tabpanel"
        aria-labelledby={activeTabId}
        className="overflow-hidden rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]"
      >
        {/* Stage Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-4 py-3 sm:px-5">
          <div className="flex min-w-0 items-center gap-2.5">
            <span className="tone-tabular inline-flex shrink-0 items-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-2 py-0.5 font-mono text-[12px] font-medium text-[var(--tone-ink)]">
              {String(safeIndex + 1).padStart(2, "0")} / {String(slides.length).padStart(2, "0")}
            </span>
            <span className="truncate text-[13.5px] font-medium text-[var(--tone-ink-secondary)]">
              {pick(activeSlide.roleLabel)}
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <span className="hidden items-center gap-1 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-2 py-0.5 font-mono text-[12px] text-[var(--tone-ink-secondary)] sm:inline-flex">
              <ShieldCheck className="h-3.5 w-3.5 text-[var(--tone-success)]" strokeWidth={1.8} />
              <span>{pick(activeSlide.guardrailBadge)}</span>
            </span>
            <ToneButton
              variant="ghost"
              size="icon"
              onClick={handlePrev}
              aria-label={isZh ? "上一个核心场景" : "Previous workflow scene"}
            >
              <ChevronLeft className="h-4 w-4" strokeWidth={1.7} />
            </ToneButton>
            <ToneButton
              variant="ghost"
              size="icon"
              onClick={handleNext}
              aria-label={isZh ? "下一个核心场景" : "Next workflow scene"}
            >
              <ChevronRight className="h-4 w-4" strokeWidth={1.7} />
            </ToneButton>
          </div>
        </div>

        {/* Structured Tone UI Capability Preview Canvas */}
        <div className="bg-[var(--tone-bg-stage)] px-5 py-6 sm:px-7 sm:py-7">
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1fr_240px]">
            <div className="space-y-4">
              <div>
                <h3 className="text-[17.5px] leading-[1.35] font-semibold text-[var(--tone-ink)]">
                  {pick(activeSlide.title)}
                </h3>
                <p className="mt-2 text-[14.5px] leading-[1.7] text-[var(--tone-ink-secondary)]">
                  {pick(activeSlide.caption)}
                </p>
              </div>

              <ul className="space-y-2 border-t border-[var(--tone-border-subtle)] pt-4">
                {activeSlide.highlights.map((item) => (
                  <li
                    key={item.en}
                    className="flex items-start gap-2.5 text-[13.5px] leading-[1.6] text-[var(--tone-ink-secondary)]"
                  >
                    <CheckCircle2
                      aria-hidden="true"
                      className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tone-success)]"
                      strokeWidth={1.8}
                    />
                    <span>{pick(item)}</span>
                  </li>
                ))}
              </ul>
            </div>

            {/* Key Guardrail Metrics Column */}
            <dl className="flex flex-col justify-between gap-3 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4">
              {activeSlide.metrics.map((metric) => (
                <div
                  key={metric.label.en}
                  className="border-b border-[var(--tone-border-subtle)] pb-3 last:border-b-0 last:pb-0"
                >
                  <dt className="text-[12px] text-[var(--tone-ink-muted)]">
                    {pick(metric.label)}
                  </dt>
                  <dd className="tone-tabular mt-1 font-mono text-[15px] font-semibold text-[var(--tone-ink)]">
                    {pick(metric.value)}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        </div>

        {/* Matched Plugin Footer */}
        {activeSlide.plugins.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] bg-[var(--tone-bg-surface)] px-4 py-3 sm:px-5">
            <span className="text-[12.5px] text-[var(--tone-ink-muted)]">
              {isZh ? "关联官方纯 Rust 插件" : "Paired official pure-Rust plugins"}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {activeSlide.plugins.map((pluginSlug) => {
                const hasEntry = entryMap.has(pluginSlug);
                if (hasEntry) {
                  const href = `/extensions/${pluginSlug}`;
                  return (
                    <a
                      key={pluginSlug}
                      href={href}
                      onClick={(e) => handleInternalLink(e, href, onNavigate)}
                      className="tone-focus tone-link-transition inline-flex items-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2 py-0.5 font-mono text-[12px] font-medium text-[var(--tone-ink-secondary)] hover:border-[var(--tone-border-strong)] hover:text-[var(--tone-ink)]"
                    >
                      {pluginSlug}
                    </a>
                  );
                }
                return (
                  <span
                    key={pluginSlug}
                    className="inline-flex items-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-2 py-0.5 font-mono text-[12px] text-[var(--tone-ink-muted)]"
                  >
                    {pluginSlug}
                  </span>
                );
              })}
            </div>
          </div>
        )}
      </div>

      {/* 6-Scene Interactive Selector Strip */}
      <div
        role="tablist"
        aria-label={isZh ? "切换 6 大核心业务防线场景" : "Switch 6 core workflow scenes"}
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
              className={`tone-focus tone-pressable flex min-w-0 flex-col justify-between gap-1 rounded-[var(--tone-radius-md)] border px-3 py-2.5 text-left transition-colors duration-150 ${
                selected
                  ? "border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] shadow-[var(--tone-shadow-xs)]"
                  : "border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] hover:border-[var(--tone-border)]"
              }`}
            >
              <span className="tone-tabular font-mono text-[11.5px] text-[var(--tone-ink-faint)]">
                0{idx + 1}
              </span>
              <span
                className={`truncate text-[13px] leading-[1.35] ${
                  selected
                    ? "font-semibold text-[var(--tone-ink)]"
                    : "font-medium text-[var(--tone-ink-secondary)]"
                }`}
              >
                {pick(slide.shortLabel)}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

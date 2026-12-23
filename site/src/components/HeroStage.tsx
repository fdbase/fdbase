import { Maximize2, Moon, Sun } from "lucide-react";
import { useState, type KeyboardEvent } from "react";
import type { HeroStageTab, ScreenshotAsset } from "../content";
import { WindowFrame } from "./WindowFrame";

interface HeroStageProps {
  tabs: HeroStageTab[];
  screenshots: Record<string, ScreenshotAsset>;
  dark: boolean;
  zoomHint: string;
  darkAvailableLabel: string;
  onInspect: (screenshotId: string, initialDark: boolean) => void;
}

export function HeroStage({
  tabs,
  screenshots,
  dark,
  zoomHint,
  darkAvailableLabel,
  onInspect,
}: HeroStageProps) {
  const [activeId, setActiveId] = useState<string>(tabs[0]?.id ?? "hub-ai");
  const activeTab = tabs.find((item) => item.id === activeId) ?? tabs[0];
  const asset = screenshots[activeTab.screenshotId];
  const hasDarkVariant = Boolean(asset?.darkSrc);
  const currentSrc = dark && asset?.darkSrc ? asset.darkSrc : asset?.lightSrc ?? "";

  function handleKeyDown(e: KeyboardEvent<HTMLButtonElement>, index: number) {
    let nextIndex = index;
    if (e.key === "ArrowRight") {
      nextIndex = (index + 1) % tabs.length;
    } else if (e.key === "ArrowLeft") {
      nextIndex = (index - 1 + tabs.length) % tabs.length;
    } else if (e.key === "Home") {
      nextIndex = 0;
    } else if (e.key === "End") {
      nextIndex = tabs.length - 1;
    } else {
      return;
    }
    e.preventDefault();
    const target = tabs[nextIndex];
    if (target) {
      setActiveId(target.id);
      const nextEl = document.getElementById(`hero-stage-tab-${target.id}`);
      nextEl?.focus();
    }
  }

  return (
    <div className="mt-10 sm:mt-12">
      {/* Top-anchored capsule switcher (P1-09: never shifts position on state change) */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="tablist"
          aria-label="FDBase Workspace Showcase"
          className="tone-no-scrollbar flex max-w-full items-center gap-1.5 overflow-x-auto rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-1"
        >
          {tabs.map((tab, index) => {
            const selected = tab.id === activeTab.id;
            return (
              <button
                key={tab.id}
                id={`hero-stage-tab-${tab.id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls="hero-stage-panel"
                tabIndex={selected ? 0 : -1}
                onClick={() => setActiveId(tab.id)}
                onKeyDown={(e) => handleKeyDown(e, index)}
                className={`tone-focus tone-pressable tone-touch-target shrink-0 rounded-[var(--tone-radius-pill)] px-3.5 py-2 text-[13px] font-medium whitespace-nowrap ${
                  selected
                    ? "bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] shadow-[var(--tone-shadow-xs)]"
                    : "text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                }`}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {hasDarkVariant && (
          <div className="hidden items-center gap-1.5 text-[12px] text-[var(--tone-ink-muted)] lg:inline-flex">
            {dark ? (
              <Moon className="h-3.5 w-3.5 text-[var(--tone-accent-ink)]" strokeWidth={1.6} />
            ) : (
              <Sun className="h-3.5 w-3.5 text-[var(--tone-accent-ink)]" strokeWidth={1.6} />
            )}
            <span>{darkAvailableLabel}</span>
          </div>
        )}
      </div>

      {/* Architectural stage container with concentric radius */}
      <div
        id="hero-stage-panel"
        role="tabpanel"
        aria-labelledby={`hero-stage-tab-${activeTab.id}`}
        className="tone-stage-backdrop mt-4 rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] p-2.5 sm:p-4"
      >
        <WindowFrame
          src={currentSrc}
          alt={asset.title}
          urlPath={asset.urlPath}
          zoomHint={zoomHint}
          priority={activeTab.id === tabs[0]?.id}
          onInspect={() => onInspect(activeTab.screenshotId, dark && hasDarkVariant)}
        />

        <div className="mt-3 flex flex-col justify-between gap-2 px-1.5 sm:flex-row sm:items-center">
          <p className="text-[13px] leading-relaxed text-[var(--tone-ink-secondary)]">
            <span className="font-medium text-[var(--tone-ink)]">{asset.title}</span>
            <span className="mx-2 text-[var(--tone-border-strong)]" aria-hidden="true">
              /
            </span>
            <span>{activeTab.summary}</span>
          </p>
          <button
            type="button"
            onClick={() => onInspect(activeTab.screenshotId, dark && hasDarkVariant)}
            className="tone-focus tone-pressable inline-flex shrink-0 items-center gap-1.5 self-start rounded-[var(--tone-radius-sm)] px-2.5 py-1 text-[13px] font-medium text-[var(--tone-accent-ink)] hover:bg-[var(--tone-bg-hover)] sm:self-center"
          >
            <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.6} />
            <span>{zoomHint}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

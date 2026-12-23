import { Maximize2 } from "lucide-react";
import { useMemo, useState } from "react";
import type { ScreenshotAsset, StageTab } from "../content";
import { SegmentedControl } from "./SegmentedControl";

interface HeroStageProps {
  tabs: StageTab[];
  screenshots: Record<string, ScreenshotAsset>;
  dark: boolean;
  inspectLabel: string;
  onInspect: (screenshotId: string, initialDark: boolean) => void;
}

export function HeroStage({
  tabs,
  screenshots,
  dark,
  inspectLabel,
  onInspect,
}: HeroStageProps) {
  const [activeId, setActiveId] = useState<string>(tabs[0]?.id ?? "hub-ai");
  const activeTab = tabs.find((item) => item.id === activeId) ?? tabs[0];
  const asset = screenshots[activeTab.screenshotId];
  const hasDarkVariant = Boolean(asset?.darkSrc);
  const currentSrc = dark && asset?.darkSrc ? asset.darkSrc : asset?.lightSrc ?? "";

  const options = useMemo(
    () => tabs.map((tab) => ({ value: tab.id, label: tab.label })),
    [tabs],
  );

  return (
    <div className="mt-8 sm:mt-10">
      <SegmentedControl
        idPrefix="hero-stage-tab"
        ariaLabel="FDBase Workspace"
        panelId="hero-stage-panel"
        options={options}
        value={activeTab.id}
        onChange={setActiveId}
      />

      {/* Flush single-border squircle stage (P0-04: zero fake browser chrome or nested boxes) */}
      <div
        id="hero-stage-panel"
        role="tabpanel"
        aria-labelledby={`hero-stage-tab-${activeTab.id}`}
        className="mt-4"
      >
        <div className="tone-stage-frame group relative overflow-hidden">
          <button
            type="button"
            onClick={() => onInspect(activeTab.screenshotId, dark && hasDarkVariant)}
            aria-label={`${inspectLabel}: ${asset.title}`}
            className="tone-btn tone-focus relative block aspect-[16/10] w-full cursor-zoom-in overflow-hidden rounded-none border-0 bg-[var(--tone-bg-stage)] p-0 text-left active:scale-100"
          >
            <img
              key={currentSrc}
              src={currentSrc}
              alt={asset.title}
              width={1440}
              height={900}
              loading={activeTab.id === tabs[0]?.id ? "eager" : "lazy"}
              decoding={activeTab.id === tabs[0]?.id ? "sync" : "async"}
              className="tone-stage-enter block h-full w-full object-cover object-top"
            />
            <span
              aria-hidden="true"
              className="tone-glass-media tone-hover-reveal pointer-events-none absolute right-3.5 bottom-3.5 inline-flex h-8 w-8 items-center justify-center rounded-[var(--tone-radius-pill)]"
            >
              <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.6} />
            </span>
          </button>
        </div>

        <p className="mt-3 text-[14px] leading-relaxed text-[var(--tone-ink-muted)]">
          {asset.caption}
        </p>
      </div>
    </div>
  );
}

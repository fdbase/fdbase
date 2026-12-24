import { Maximize2 } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import type { ScreenshotAsset, StageTab } from "../content";
import { ToneButton, ToneSegmentedControl, ToneTransitionPanel } from "../tone";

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
  const [direction, setDirection] = useState<number>(1);

  const activeIndex = Math.max(
    0,
    tabs.findIndex((item) => item.id === activeId),
  );
  const activeTab = tabs[activeIndex] ?? tabs[0];
  const asset = screenshots[activeTab.screenshotId];
  const hasDarkVariant = Boolean(asset?.darkSrc);
  const currentSrc = dark && asset?.darkSrc ? asset.darkSrc : asset?.lightSrc ?? "";

  const options = useMemo(
    () => tabs.map((tab) => ({ value: tab.id, label: tab.label })),
    [tabs],
  );

  const handleSelect = useCallback(
    (nextId: string) => {
      const nextIndex = tabs.findIndex((tab) => tab.id === nextId);
      if (nextIndex >= 0 && nextIndex !== activeIndex) {
        setDirection(nextIndex > activeIndex ? 1 : -1);
      }
      setActiveId(nextId);
    },
    [activeIndex, tabs],
  );

  return (
    <div className="mt-8 sm:mt-10">
      <ToneSegmentedControl
        variant="track"
        size="md"
        ariaLabel="FDBase Workspace"
        asTabs={{ idPrefix: "hero-stage-tab", panelId: "hero-stage-panel" }}
        options={options}
        value={activeTab.id}
        onChange={handleSelect}
      />

      {/* Flush single-border squircle stage (P0-04: zero fake browser chrome or nested boxes) */}
      <div
        id="hero-stage-panel"
        role="tabpanel"
        aria-labelledby={`hero-stage-tab-${activeTab.id}`}
        className="mt-4"
      >
        <div className="tone-stage-frame group relative overflow-hidden">
          <ToneButton
            variant="ghost"
            onClick={() => onInspect(activeTab.screenshotId, dark && hasDarkVariant)}
            aria-label={`${inspectLabel}: ${asset.title}`}
            className="block aspect-[16/10] h-auto w-full cursor-zoom-in overflow-hidden rounded-none border-0 bg-[var(--tone-bg-stage)] p-0 text-left hover:bg-[var(--tone-bg-stage)] active:scale-100 [&>.tone-btn-label]:block [&>.tone-btn-label]:h-full"
          >
            <ToneTransitionPanel
              activeKey={activeTab.id}
              direction={direction}
              className="h-full w-full"
            >
              <img
                src={currentSrc}
                alt={asset.title}
                width={1440}
                height={900}
                loading={activeTab.id === tabs[0]?.id ? "eager" : "lazy"}
                decoding={activeTab.id === tabs[0]?.id ? "sync" : "async"}
                className={`block aspect-[16/10] w-full object-cover object-top ${
                  !hasDarkVariant ? "dark:brightness-[0.94] dark:contrast-[1.02]" : ""
                }`}
              />
            </ToneTransitionPanel>

            <span
              aria-hidden="true"
              className="tone-glass-media tone-hover-reveal pointer-events-none absolute right-3.5 bottom-3.5 z-10 inline-flex h-8 w-8 items-center justify-center rounded-[var(--tone-radius-pill)]"
            >
              <Maximize2 className="h-3.5 w-3.5" strokeWidth={1.6} />
            </span>
          </ToneButton>
        </div>

        <ToneTransitionPanel activeKey={activeTab.id} direction={direction} className="mt-3">
          <p className="text-[14px] leading-relaxed text-[var(--tone-ink-muted)]">
            {asset.caption}
          </p>
        </ToneTransitionPanel>
      </div>
    </div>
  );
}

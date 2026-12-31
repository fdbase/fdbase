import { CheckCircle2, ShieldCheck } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import type { ScreenshotAsset, StageTab } from "../content";
import { ToneSegmentedControl, ToneTransitionPanel } from "../tone";

interface HeroStageProps {
  tabs: StageTab[];
  screenshots: Record<string, ScreenshotAsset>;
}

export function HeroStage({ tabs, screenshots }: HeroStageProps) {
  const [activeId, setActiveId] = useState<string>(tabs[0]?.id ?? "hub-ai");
  const [direction, setDirection] = useState<number>(1);

  const activeIndex = Math.max(
    0,
    tabs.findIndex((item) => item.id === activeId),
  );
  const activeTab = tabs[activeIndex] ?? tabs[0];
  const asset = screenshots[activeTab.screenshotId];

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

      <div
        id="hero-stage-panel"
        role="tabpanel"
        aria-labelledby={`hero-stage-tab-${activeTab.id}`}
        className="mt-4"
      >
        <div className="tone-stage-frame overflow-hidden bg-[var(--tone-bg-surface)]">
          <ToneTransitionPanel activeKey={activeTab.id} direction={direction}>
            <div className="border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-5 py-3.5 sm:px-6">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2.5">
                  <span className="tone-tabular rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-2 py-0.5 font-mono text-[12px] font-medium text-[var(--tone-ink)]">
                    0{activeIndex + 1} / 0{tabs.length}
                  </span>
                  <span className="text-[13px] font-medium text-[var(--tone-ink-secondary)]">
                    {asset.badge}
                  </span>
                </div>
                <span className="inline-flex items-center gap-1.5 font-mono text-[12px] text-[var(--tone-ink-muted)]">
                  <ShieldCheck className="h-3.5 w-3.5 text-[var(--tone-success)]" strokeWidth={1.8} />
                  <span>{asset.surfaceTag}</span>
                </span>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-6 bg-[var(--tone-bg-stage)] p-5 sm:p-7 lg:grid-cols-[1fr_260px]">
              <div className="space-y-4">
                <div>
                  <h2 className="text-[19px] leading-[1.32] font-semibold text-[var(--tone-ink)] sm:text-[21px]">
                    {asset.title}
                  </h2>
                  <p className="mt-2 text-[14.5px] leading-[1.7] text-[var(--tone-ink-secondary)]">
                    {asset.caption}
                  </p>
                </div>

                <ul className="space-y-2.5 border-t border-[var(--tone-border-subtle)] pt-4">
                  {asset.highlights.map((item) => (
                    <li
                      key={item}
                      className="flex items-start gap-2.5 text-[13.5px] leading-[1.6] text-[var(--tone-ink-secondary)]"
                    >
                      <CheckCircle2
                        aria-hidden="true"
                        className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tone-success)]"
                        strokeWidth={1.8}
                      />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <dl className="flex flex-col justify-between gap-3 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4">
                {asset.metrics.map((m) => (
                  <div
                    key={m.label}
                    className="border-b border-[var(--tone-border-subtle)] pb-3 last:border-b-0 last:pb-0"
                  >
                    <dt className="text-[12px] text-[var(--tone-ink-muted)]">{m.label}</dt>
                    <dd className="tone-tabular mt-1 font-mono text-[14.5px] font-semibold text-[var(--tone-ink)]">
                      {m.value}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          </ToneTransitionPanel>
        </div>
      </div>
    </div>
  );
}

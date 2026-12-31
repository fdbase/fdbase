import { useCallback, useMemo, useState } from "react";
import type { DeployTab } from "../content";
import { ToneCopyButton, ToneSegmentedControl, ToneTransitionPanel } from "../tone";

interface DeployTerminalProps {
  tabs: DeployTab[];
  copyLabel: string;
  copiedLabel: string;
  copyFailedLabel: string;
}

export function DeployTerminal({
  tabs,
  copyLabel,
  copiedLabel,
  copyFailedLabel,
}: DeployTerminalProps) {
  const [activeId, setActiveId] = useState<DeployTab["id"]>(tabs[0]?.id ?? "docker");
  const [direction, setDirection] = useState<number>(1);

  const activeIndex = Math.max(
    0,
    tabs.findIndex((t) => t.id === activeId),
  );
  const current = tabs[activeIndex] ?? tabs[0];

  const options = useMemo(
    () => tabs.map((tab) => ({ value: tab.id, label: tab.label })),
    [tabs],
  );

  const handleSelect = useCallback(
    (nextId: DeployTab["id"]) => {
      const nextIndex = tabs.findIndex((tab) => tab.id === nextId);
      if (nextIndex >= 0 && nextIndex !== activeIndex) {
        setDirection(nextIndex > activeIndex ? 1 : -1);
      }
      setActiveId(nextId);
    },
    [activeIndex, tabs],
  );

  return (
    <div className="mt-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <ToneSegmentedControl
          variant="track"
          size="md"
          ariaLabel="Deployment methods"
          asTabs={{ idPrefix: "deploy-tab", panelId: "deploy-panel" }}
          options={options}
          value={current.id}
          onChange={handleSelect}
        />

        <ToneCopyButton
          value={current.command}
          label={copyLabel}
          copiedLabel={copiedLabel}
          failedLabel={copyFailedLabel}
          variant="secondary"
          size="sm"
        />
      </div>

      <div
        id="deploy-panel"
        role="tabpanel"
        aria-labelledby={`deploy-tab-${current.id}`}
        className="tone-card mt-4 overflow-hidden bg-[var(--tone-bg-subtle)]"
      >
        <ToneTransitionPanel activeKey={current.id} direction={direction}>
          <pre className="overflow-x-auto px-5 py-4 font-mono text-[13.5px] leading-[1.75] text-[var(--tone-ink)]">
            <code>{current.command}</code>
          </pre>
        </ToneTransitionPanel>
      </div>
    </div>
  );
}

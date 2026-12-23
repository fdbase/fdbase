import { Check, Copy } from "lucide-react";
import { useMemo, useState } from "react";
import type { DeployTab } from "../content";
import { SegmentedControl } from "./SegmentedControl";

interface DeployTerminalProps {
  tabs: DeployTab[];
  copyLabel: string;
  copiedLabel: string;
  copyFailedLabel: string;
  copyStatus: { key: string; state: "copied" | "failed" } | null;
  onCopy: (key: string, text: string) => void;
}

export function DeployTerminal({
  tabs,
  copyLabel,
  copiedLabel,
  copyFailedLabel,
  copyStatus,
  onCopy,
}: DeployTerminalProps) {
  const [activeId, setActiveId] = useState<DeployTab["id"]>(tabs[0]?.id ?? "docker");
  const current = tabs.find((t) => t.id === activeId) ?? tabs[0];
  const copyKey = `deploy-${current.id}`;
  const isCopied = copyStatus?.key === copyKey && copyStatus.state === "copied";
  const isFailed = copyStatus?.key === copyKey && copyStatus.state === "failed";

  const options = useMemo(
    () => tabs.map((tab) => ({ value: tab.id, label: tab.label })),
    [tabs],
  );

  return (
    <div className="mt-6">
      <SegmentedControl
        idPrefix="deploy-tab"
        ariaLabel="Deployment methods"
        panelId="deploy-panel"
        options={options}
        value={current.id}
        onChange={setActiveId}
      />

      <div
        id="deploy-panel"
        role="tabpanel"
        aria-labelledby={`deploy-tab-${current.id}`}
        className="tone-card mt-4 overflow-hidden"
      >
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--tone-border-subtle)] px-4 py-3 sm:px-5">
          <span className="text-[13px] text-[var(--tone-ink-muted)]">{current.meta}</span>

          <button
            type="button"
            onClick={() => onCopy(copyKey, current.command)}
            className="tone-btn tone-btn-secondary tone-focus tone-touch-target h-8 min-w-[84px] px-3 text-[13px]"
          >
            {isCopied ? (
              <>
                <Check className="h-3.5 w-3.5 text-[var(--tone-success)]" strokeWidth={2} />
                <span>{copiedLabel}</span>
              </>
            ) : isFailed ? (
              <span className="text-[var(--tone-danger)]">{copyFailedLabel}</span>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]" strokeWidth={1.6} />
                <span>{copyLabel}</span>
              </>
            )}
          </button>
        </div>

        <pre className="overflow-x-auto bg-[var(--tone-bg-subtle)] px-4 py-4 font-mono text-[13px] leading-[1.75] text-[var(--tone-ink)] sm:px-5">
          <code>
            {current.command.split("\n").map((line, idx) => {
              const isComment = line.trim().startsWith("#");
              return (
                <span
                  key={`${current.id}-line-${idx}`}
                  className={`block ${isComment ? "text-[var(--tone-ink-muted)]" : "text-[var(--tone-ink)]"}`}
                >
                  {line || " "}
                </span>
              );
            })}
          </code>
        </pre>
      </div>
    </div>
  );
}

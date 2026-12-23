import { Check, Copy, Terminal } from "lucide-react";
import { useState, type KeyboardEvent } from "react";
import type { DeployTab } from "../content";

interface DeployTerminalProps {
  tabs: DeployTab[];
  copyLabel: string;
  copiedLabel: string;
  copiedKey: string | null;
  onCopy: (key: string, text: string) => void;
}

export function DeployTerminal({
  tabs,
  copyLabel,
  copiedLabel,
  copiedKey,
  onCopy,
}: DeployTerminalProps) {
  const [activeId, setActiveId] = useState<DeployTab["id"]>(tabs[0]?.id ?? "docker");
  const current = tabs.find((t) => t.id === activeId) ?? tabs[0];
  const isCopied = copiedKey === `deploy-${current.id}`;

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
      document.getElementById(`deploy-tab-${target.id}`)?.focus();
    }
  }

  return (
    <div>
      {/* Top-anchored underline tabs */}
      <div
        role="tablist"
        aria-label="Deployment methods"
        className="tone-no-scrollbar flex items-center gap-1 overflow-x-auto border-b border-[var(--tone-border)]"
      >
        {tabs.map((tab, index) => {
          const selected = tab.id === current.id;
          return (
            <button
              key={tab.id}
              id={`deploy-tab-${tab.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls="deploy-panel"
              tabIndex={selected ? 0 : -1}
              onClick={() => setActiveId(tab.id)}
              onKeyDown={(e) => handleKeyDown(e, index)}
              className={`tone-focus tone-touch-target -mb-px shrink-0 border-b-2 px-4 py-3 text-[14px] font-medium whitespace-nowrap transition-colors duration-150 ${
                selected
                  ? "border-[var(--tone-ink)] text-[var(--tone-ink)]"
                  : "border-transparent text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {/* Crisp terminal card */}
      <div
        id="deploy-panel"
        role="tabpanel"
        aria-labelledby={`deploy-tab-${current.id}`}
        className="tone-card mt-5 overflow-hidden"
      >
        <div className="flex flex-col justify-between gap-4 border-b border-[var(--tone-border)] px-5 py-4 sm:flex-row sm:items-center sm:px-6">
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-2 text-[13px] font-medium text-[var(--tone-accent-ink)]">
              <Terminal className="h-4 w-4 shrink-0" strokeWidth={1.6} />
              <span>{current.target}</span>
            </div>
            <p className="text-[14px] leading-relaxed text-[var(--tone-ink-secondary)]">
              {current.summary}
            </p>
          </div>

          {/* Width-locked copy button (P1-09) */}
          <button
            type="button"
            onClick={() => onCopy(`deploy-${current.id}`, current.command)}
            className="tone-focus tone-pressable tone-touch-target inline-flex h-9 min-w-[116px] shrink-0 items-center justify-center gap-1.5 self-start rounded-[var(--tone-radius-md)] border border-[var(--tone-border-strong)] bg-[var(--tone-bg-subtle)] px-3.5 text-[13px] font-medium text-[var(--tone-ink)] hover:bg-[var(--tone-bg-hover)] sm:self-center"
          >
            {isCopied ? (
              <>
                <Check className="h-3.5 w-3.5 text-[var(--tone-success)]" strokeWidth={2} />
                <span>{copiedLabel}</span>
              </>
            ) : (
              <>
                <Copy className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]" strokeWidth={1.6} />
                <span>{copyLabel}</span>
              </>
            )}
          </button>
        </div>

        <pre className="overflow-x-auto bg-[var(--tone-bg-subtle)] px-5 py-5 font-mono text-[13px] leading-[1.7] text-[var(--tone-ink)] sm:px-6">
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

        <div className="flex flex-wrap gap-x-8 gap-y-2 border-t border-[var(--tone-border)] px-5 py-3.5 text-[13px] text-[var(--tone-ink-muted)] sm:px-6">
          {current.notes.map((note) => (
            <span key={note} className="inline-flex items-center gap-2">
              <span
                aria-hidden="true"
                className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--tone-accent)]"
              />
              <span>{note}</span>
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

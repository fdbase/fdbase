import { AlertTriangle, ArrowRight, BarChart3, Bot, CheckCircle2, Info } from "lucide-react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import type { ExecutiveBrief } from "@/lib/api-gov-ops";
import { toneCn } from "@/lib/tone-cn";

export function DashboardBriefCard({
  brief,
  isZh,
  onNavigateAction,
  onAskAI,
}: {
  brief: ExecutiveBrief;
  isZh: boolean;
  onNavigateAction?: (target: string) => void;
  onAskAI?: (prompt: string) => void;
}) {
  const headline = isZh ? brief.headline_zh : brief.headline_en;
  const highlights = isZh ? brief.highlights_zh : brief.highlights_en;
  const prompt = isZh ? brief.ask_ai_prompt_zh : brief.ask_ai_prompt_en;

  return (
    <ToneCard className="min-w-0 max-w-full space-y-3.5 overflow-hidden p-3.5 sm:p-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-secondary)]">
              <BarChart3
                aria-hidden="true"
                className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {isZh ? "经营简报与异常雷达" : "Executive Brief & Radar"}
            </span>
            <ToneBadge tone="neutral" className="tone-tabular">
              {isZh ? `近 ${brief.days} 天` : `Last ${brief.days}d`}
            </ToneBadge>
          </div>
          <p className="break-words text-[length:var(--tone-text-sm)] font-medium leading-relaxed text-[var(--tone-ink)]">
            {headline}
          </p>
          {highlights.length > 0 && (
            <ul className="space-y-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
              {highlights.map((line, idx) => (
                <li key={idx} className="flex min-w-0 items-start gap-1.5">
                  <CheckCircle2
                    aria-hidden="true"
                    className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span className="min-w-0 break-words">{line}</span>
                </li>
              ))}
            </ul>
          )}
        </div>

        {onAskAI && (
          <ToneButton
            variant="secondary"
            size="sm"
            className="min-h-[44px] w-full shrink-0 sm:min-h-0 sm:w-auto"
            onClick={() => onAskAI(prompt)}
          >
            <Bot
              aria-hidden="true"
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            <span>{isZh ? "AI 深度诊断" : "Ask AI Analyst"}</span>
          </ToneButton>
        )}
      </div>

      {brief.alerts.length > 0 && (
        <div className="grid min-w-0 grid-cols-1 gap-2 border-t border-[var(--tone-border-subtle)] pt-3 md:grid-cols-2">
          {brief.alerts.map((alert) => {
            const isCrit = alert.severity === "critical";
            const isWarn = alert.severity === "warning";
            return (
              <div
                key={alert.id}
                className={toneCn(
                  "flex min-w-0 flex-col gap-2 rounded-[var(--tone-radius-md)] px-3 py-2.5 sm:flex-row sm:items-start sm:justify-between sm:gap-2.5",
                  isCrit ? "bg-[var(--tone-danger-soft)]/55" : "bg-[var(--tone-bg-subtle)]",
                )}
              >
                <div className="flex min-w-0 flex-1 items-start gap-2">
                  {isCrit || isWarn ? (
                    <AlertTriangle
                      aria-hidden="true"
                      className={toneCn(
                        "mt-0.5 h-3.5 w-3.5 shrink-0",
                        isCrit ? "text-[var(--tone-danger)]" : "text-[var(--tone-warning)]",
                      )}
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  ) : (
                    <Info
                      aria-hidden="true"
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="break-words text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink)]">
                      {isZh ? alert.title_zh : alert.title_en}
                    </div>
                    <div className="mt-0.5 break-words text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      {isZh ? alert.detail_zh : alert.detail_en}
                    </div>
                  </div>
                </div>
                {alert.action_to && onNavigateAction && (
                  <ToneButton
                    variant="ghost"
                    size="xs"
                    className="min-h-[36px] shrink-0 self-end sm:min-h-0 sm:self-auto"
                    onClick={() => onNavigateAction(alert.action_to!)}
                  >
                    {isZh ? "处理" : "Open"}
                    <ArrowRight
                      aria-hidden="true"
                      className="h-3 w-3"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  </ToneButton>
                )}
              </div>
            );
          })}
        </div>
      )}
    </ToneCard>
  );
}

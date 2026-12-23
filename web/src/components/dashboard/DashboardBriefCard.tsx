import { AlertTriangle, ArrowRight, BarChart3, Bot, Info } from "lucide-react";
import { useMemo } from "react";

import { ToneCitationChip } from "@/components/tone/citation-chip";
import { ToneSourcesBar, type ToneCitationSource } from "@/components/tone/sources-bar";
import { ToneStreamMarkdown } from "@/components/tone/stream-markdown";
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
  const toneLocale = isZh ? "zh" : "en";

  const alertSources = useMemo<ReadonlyArray<ToneCitationSource>>(
    () =>
      brief.alerts.map((alert, idx) => ({
        id: alert.id,
        index: idx + 1,
        title: isZh ? alert.title_zh : alert.title_en,
        domain: alert.severity,
        url: alert.action_to || undefined,
        excerpt: isZh ? alert.detail_zh : alert.detail_en,
      })),
    [brief.alerts, isZh],
  );

  const briefMarkdown = useMemo(() => {
    const lines = [headline, ...highlights.map((h) => `- ${h}`)].filter(Boolean);
    return lines.join("\n\n");
  }, [headline, highlights]);

  return (
    <ToneCard className="min-w-0 max-w-full space-y-3.5 overflow-hidden p-3.5 sm:p-5">
      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1 space-y-2">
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
          <ToneStreamMarkdown
            content={briefMarkdown}
            mode="static"
            size="sm"
            citations={alertSources}
            onSelectCitation={(cit) => {
              if (cit.url && onNavigateAction) onNavigateAction(cit.url);
            }}
            locale={toneLocale}
          />
          {alertSources.length > 0 && (
            <ToneSourcesBar
              sources={alertSources}
              locale={toneLocale}
              onSelectSource={(src) => {
                if (src.url && onNavigateAction) onNavigateAction(src.url);
              }}
            />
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
          {brief.alerts.map((alert, idx) => {
            const isCrit = alert.severity === "critical";
            const isWarn = alert.severity === "warning";
            const src = alertSources[idx];
            return (
              <div
                key={alert.id}
                className={toneCn(
                  "flex min-w-0 flex-col gap-2 rounded-[var(--tone-radius-md)] border px-3 py-2.5 sm:flex-row sm:items-start sm:justify-between sm:gap-2.5",
                  isCrit
                    ? "border-[var(--tone-danger-border)] bg-[var(--tone-bg-subtle)]"
                    : isWarn
                      ? "border-[var(--tone-warning-border)] bg-[var(--tone-bg-subtle)]"
                      : "border-transparent bg-[var(--tone-bg-subtle)]",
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
                    <div className="flex flex-wrap items-center gap-1.5 break-words text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink)]">
                      <span>{isZh ? alert.title_zh : alert.title_en}</span>
                      {src && (
                        <ToneCitationChip
                          source={src}
                          locale={toneLocale}
                          onSelect={(selected) => {
                            if (selected.url && onNavigateAction) onNavigateAction(selected.url);
                          }}
                        />
                      )}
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

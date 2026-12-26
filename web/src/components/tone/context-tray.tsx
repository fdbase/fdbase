"use client";

/* @tone-ui-primitive */

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSegmentedControl } from "@/components/ui/segmented-control";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale, triggerToneSound } from "@/lib/tone-format";
import { triggerToneHaptic, useToneLocale } from "@/lib/tone-runtime";
import { HubContextProviderHost } from "@/shell/HubSlotHosts";
import type { ShellSlotEntry } from "@/shell/plugin-registry";
import type { ResolvedHubContextProvider } from "@/shell/slot-helpers";
import { Layers, Pin, Scissors, Trash2 } from "lucide-react";
import * as React from "react";

function formatCompactTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1)}k`;
  return String(n);
}

export type ToneContextItemCategory = "system" | "file" | "history" | "tool";

export interface ToneContextItem {
  id: string;
  category: ToneContextItemCategory;
  label: string;
  detail?: string;
  tokens: number;
  enabled?: boolean;
  pinned?: boolean;
  priority?: "high" | "normal" | "low";
}

export interface ToneContextTrayProps {
  items: ReadonlyArray<ToneContextItem>;
  maxTokens: number;
  title?: string;
  onToggleItem?: (id: string, enabled: boolean) => void;
  onRemoveItem?: (id: string) => void;
  onCompact?: () => void;
  onPrune?: () => void;
  compacting?: boolean;
  /** When true, also lists built-in `hub.contextProvider` entries alongside external plugins. */
  showAllContextProviders?: boolean;
  /** Callback when a user toggles a `hub.contextProvider` source pill. */
  onToggleContextProvider?: (provider: ResolvedHubContextProvider, selected: boolean) => void;
  /** Optional explicit `hub.contextProvider` slots override for isolated testing. */
  contextProviderSlots?: ReadonlyArray<ShellSlotEntry>;
  locale?: ToneLocale;
  className?: string;
}

const CONTEXT_CATEGORY_COLORS: Record<ToneContextItemCategory, string> = {
  system: "var(--tone-chart-1)",
  file: "var(--tone-chart-4)",
  history: "var(--tone-chart-2)",
  tool: "var(--tone-chart-7)",
};

export function ToneContextTray({
  items,
  maxTokens,
  title,
  onToggleItem,
  onRemoveItem,
  onCompact,
  onPrune,
  compacting = false,
  showAllContextProviders = false,
  onToggleContextProvider,
  contextProviderSlots,
  locale: localeProp,
  className = "",
}: ToneContextTrayProps) {
  const activeLocale = useToneLocale(localeProp);
  const isZh = isToneZhLocale(activeLocale);
  const [filter, setFilter] = React.useState<"all" | ToneContextItemCategory>("all");

  const categoryLabels: Record<ToneContextItemCategory, string> = {
    system: isZh ? "系统" : "System",
    file: isZh ? "文件" : "File",
    history: isZh ? "历史" : "History",
    tool: isZh ? "工具" : "Tool",
  };

  const summary = React.useMemo(() => {
    const byCategory: Record<ToneContextItemCategory, number> = {
      system: 0,
      file: 0,
      history: 0,
      tool: 0,
    };
    let activeTokens = 0;
    let lowPriorityCount = 0;
    for (const item of items) {
      const enabled = item.enabled !== false;
      if (enabled) {
        activeTokens += item.tokens;
        byCategory[item.category] += item.tokens;
        if (item.priority === "low" && !item.pinned) lowPriorityCount += 1;
      }
    }
    const pct = Math.max(
      0,
      Math.min(100, Math.round((activeTokens / Math.max(1, maxTokens)) * 100)),
    );
    return { activeTokens, byCategory, pct, lowPriorityCount };
  }, [items, maxTokens]);

  const visibleItems = React.useMemo(
    () => (filter === "all" ? items : items.filter((item) => item.category === filter)),
    [items, filter],
  );

  const categories: ReadonlyArray<ToneContextItemCategory> = ["system", "file", "history", "tool"];

  const trayInner = (
    <div className="flex flex-col">
      {/* Header & Budget Bar */}
      <div className="space-y-3 border-b border-[var(--tone-border)] px-4 py-3.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Layers
              size={14}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              className="shrink-0 text-[var(--tone-ink-muted)]"
            />
            <h3
              style={{ fontSize: "var(--tone-text-caption)" }}
              className="font-semibold text-[var(--tone-ink)]"
            >
              {title ?? (isZh ? "上下文预算与来源" : "Context Budget & Sources")}
            </h3>
          </div>
          <span
            style={{
              fontFamily: "var(--tone-font-mono)",
              fontSize: "var(--tone-text-sm)",
              color:
                summary.pct >= 85
                  ? "var(--tone-danger-ink)"
                  : summary.pct >= 68
                    ? "var(--tone-warning-ink)"
                    : "var(--tone-ink-secondary)",
            }}
            className="tone-tabular font-semibold"
          >
            {formatCompactTokens(summary.activeTokens)} / {formatCompactTokens(maxTokens)} (
            {summary.pct}%)
          </span>
        </div>

        {/* Multi-Category Segmented Proportion Bar (GPU-composited cumulative scaleX layers) */}
        <div
          role="progressbar"
          aria-valuenow={summary.pct}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={isZh ? "上下文占用比例" : "Context usage ratio"}
          className="relative h-2 w-full overflow-hidden rounded-[var(--tone-radius-pill)] bg-[var(--tone-bg-muted)]"
        >
          {(() => {
            let acc = 0;
            const layers = categories.map((cat) => {
              acc += Math.max(0, summary.byCategory[cat] / Math.max(1, maxTokens));
              return { cat, ratio: Math.min(1, acc) };
            });
            return layers.reverse().map((layer) => (
              <span
                key={layer.cat}
                style={{
                  transform: `scaleX(${layer.ratio})`,
                  transformOrigin: "left center",
                  backgroundColor: CONTEXT_CATEGORY_COLORS[layer.cat],
                }}
                className="absolute inset-0 transition-transform duration-[var(--tone-dur-panel)] ease-[var(--tone-ease-out)]"
              />
            ));
          })()}
        </div>

        {/* Category Filter Switcher */}
        <ToneSegmentedControl<"all" | ToneContextItemCategory>
          ariaLabel={isZh ? "按上下文类别筛选" : "Filter context by category"}
          size="sm"
          value={filter}
          onChange={setFilter}
          locale={localeProp}
          options={[
            {
              value: "all",
              label: (
                <span className="tone-tabular inline-flex items-center gap-1">
                  <span>{isZh ? "全部" : "All"}</span>
                  <span className="text-[var(--tone-ink-muted)]">{items.length}</span>
                </span>
              ),
            },
            ...categories
              .filter((cat) => items.some((it) => it.category === cat))
              .map((cat) => ({
                value: cat,
                label: (
                  <span className="tone-tabular inline-flex items-center gap-1.5">
                    <span
                      className="h-1.5 w-1.5 rounded-full"
                      style={{ backgroundColor: CONTEXT_CATEGORY_COLORS[cat] }}
                    />
                    <span>{categoryLabels[cat]}</span>
                    <span className="text-[var(--tone-ink-muted)]">
                      {formatCompactTokens(summary.byCategory[cat])}
                    </span>
                  </span>
                ),
              })),
          ]}
        />
      </div>

      {/* Item List */}
      <div className="tone-scrollbar max-h-72 divide-y divide-[var(--tone-border-subtle)] overflow-y-auto px-2 py-1">
        {visibleItems.length === 0 ? (
          <ToneEmptyState
            compact
            title={isZh ? "当前分类暂无上下文条目" : "No context items in this category"}
            className="my-2"
          />
        ) : (
          visibleItems.map((item) => {
            const isEnabled = item.enabled !== false;
            const sharePct = Math.min(
              100,
              Math.max(2, Math.round((item.tokens / Math.max(1, maxTokens)) * 100)),
            );
            return (
              <div
                key={item.id}
                data-enabled={isEnabled ? "true" : "false"}
                className={toneCn(
                  "group flex items-center justify-between gap-2.5 rounded-[var(--tone-radius-md)] px-2 py-2 transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)]",
                  !isEnabled && "bg-[var(--tone-bg-subtle)]",
                )}
              >
                <div className="flex min-w-0 flex-1 items-start gap-2.5">
                  {onToggleItem ? (
                    <ToneCheckbox
                      checked={isEnabled}
                      onCheckedChange={(checked) => onToggleItem(item.id, checked)}
                      ariaLabel={
                        isEnabled
                          ? isZh
                            ? `停用 ${item.label}`
                            : `Disable ${item.label}`
                          : isZh
                            ? `启用 ${item.label}`
                            : `Enable ${item.label}`
                      }
                      locale={localeProp}
                      className="mt-0.5 shrink-0"
                    />
                  ) : (
                    <span
                      className="mt-1.5 h-2 w-2 shrink-0 rounded-full"
                      style={{ backgroundColor: CONTEXT_CATEGORY_COLORS[item.category] }}
                    />
                  )}

                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span
                        className="h-1.5 w-1.5 shrink-0 rounded-full"
                        style={{ backgroundColor: CONTEXT_CATEGORY_COLORS[item.category] }}
                      />
                      <span
                        style={{ fontSize: "var(--tone-text-caption)" }}
                        className={toneCn(
                          "truncate font-medium",
                          isEnabled
                            ? "text-[var(--tone-ink)]"
                            : "text-[var(--tone-ink-muted)] line-through",
                        )}
                      >
                        {item.label}
                      </span>
                      {item.pinned && (
                        <Pin
                          size={11}
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                          className="shrink-0 text-[var(--tone-ink-muted)]"
                        />
                      )}
                      {item.priority === "low" && (
                        <ToneBadge tone="neutral">{isZh ? "低优" : "Low"}</ToneBadge>
                      )}
                    </div>
                    {item.detail && (
                      <div
                        style={{
                          fontFamily: "var(--tone-font-mono)",
                          fontSize: "var(--tone-text-sm)",
                        }}
                        className="mt-0.5 truncate text-[var(--tone-ink-muted)]"
                      >
                        {item.detail}
                      </div>
                    )}
                    <div className="mt-1.5 h-1 w-24 overflow-hidden rounded-[var(--tone-radius-pill)] bg-[var(--tone-bg-muted)]">
                      <div
                        style={{
                          transform: `scaleX(${sharePct / 100})`,
                          transformOrigin: "left center",
                          backgroundColor: CONTEXT_CATEGORY_COLORS[item.category],
                        }}
                        className="h-full w-full rounded-[var(--tone-radius-pill)] transition-transform duration-[var(--tone-dur-panel)] ease-[var(--tone-ease-out)]"
                      />
                    </div>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  <span
                    style={{
                      fontFamily: "var(--tone-font-mono)",
                      fontSize: "var(--tone-text-sm)",
                    }}
                    className="tone-tabular font-medium text-[var(--tone-ink-secondary)]"
                  >
                    {formatCompactTokens(item.tokens)}
                  </span>
                  {onRemoveItem && !item.pinned && (
                    <button
                      type="button"
                      aria-label={isZh ? `移除 ${item.label}` : `Remove ${item.label}`}
                      onClick={() => {
                        triggerToneHaptic("impact-light");
                        triggerToneSound("tick");
                        onRemoveItem(item.id);
                      }}
                      className="tone-focus tone-touch-target inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]"
                    >
                      <Trash2 size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                    </button>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Plugin Context Provider Sources (`hub.contextProvider`) */}
      <HubContextProviderHost
        locale={activeLocale}
        includeBuiltin={showAllContextProviders}
        onToggleProvider={onToggleContextProvider}
        slots={contextProviderSlots}
      />

      {/* Footer Actions: Compact & Prune */}
      {(onCompact || onPrune) && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-4 py-2.5">
          {onPrune ? (
            <ToneButton
              variant="secondary"
              size="sm"
              onClick={() => {
                triggerToneHaptic("impact-light");
                triggerToneSound("tick");
                onPrune();
              }}
            >
              <Trash2 size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              <span>
                {isZh
                  ? summary.lowPriorityCount > 0
                    ? `清理低优先级 (${summary.lowPriorityCount})`
                    : "清理低优先级"
                  : summary.lowPriorityCount > 0
                    ? `Prune low-priority (${summary.lowPriorityCount})`
                    : "Prune low-priority"}
              </span>
            </ToneButton>
          ) : (
            <span />
          )}

          {onCompact && (
            <ToneButton
              variant="primary"
              size="sm"
              loading={compacting}
              onClick={() => {
                triggerToneHaptic("selection");
                triggerToneSound("confirm");
                onCompact();
              }}
            >
              <Scissors size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              <span>{isZh ? "压缩上下文" : "Compact context"}</span>
            </ToneButton>
          )}
        </div>
      )}
    </div>
  );

  return (
    <div
      data-slot="tone-context-tray"
      data-tone-context-tray="true"
      className={toneCn("tone-card overflow-hidden", className)}
    >
      {trayInner}
    </div>
  );
}

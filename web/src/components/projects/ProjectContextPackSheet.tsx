import { FolderGit2, Layers, MessageSquarePlus, Pin, Search, X } from "lucide-react";
import { useMemo } from "react";

import { ToneContextTray, type ToneContextItem } from "@/components/tone/context-tray";
import { ToneTokenMeter } from "@/components/tone/token-meter";
import { ToneAccordion, type ToneAccordionItem } from "@/components/ui/accordion";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneDescriptions, type ToneDescriptionItem } from "@/components/ui/descriptions";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneInputGroup, ToneInputGroupAddon } from "@/components/ui/input-group";
import { ToneLabel } from "@/components/ui/label";
import { ToneProgressRing } from "@/components/ui/progress-ring";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneThinkingShimmer } from "@/components/ui/thinking-shimmer";
import { useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { isImeComposing } from "@/lib/tone-runtime";
import type { ContextPackResponse, ContextPackSection, ProjectItem } from "@/types";

import { authorityTone, getSectionLabelKey } from "./project-utils";

export interface ProjectContextPackSheetProps {
  open: boolean;
  selectedProject: ProjectItem | null;
  packQuery: string;
  packBudget: string;
  packing: boolean;
  packError: string | null;
  packResult: ContextPackResponse | null;
  orderedPackSections: ContextPackSection[];
  budgetPercent: number;
  onNavigateUri?: FdbNavigateHandler;
  resolveUriDisplayLabel: (uri: string, resolvedTitle?: string) => string;
  onClose: () => void;
  onChangePackQuery: (q: string) => void;
  onChangePackBudget: (budget: string) => void;
  onRunContextPack: () => void;
  onOpenInHub: (prompt?: string) => void;
}

export function ProjectContextPackSheet({
  open,
  selectedProject,
  packQuery,
  packBudget,
  packing,
  packError,
  packResult,
  orderedPackSections,
  budgetPercent,
  onNavigateUri,
  resolveUriDisplayLabel,
  onClose,
  onChangePackQuery,
  onChangePackBudget,
  onRunContextPack,
  onOpenInHub,
}: ProjectContextPackSheetProps) {
  const { toneLocale, t } = useI18n();
  const td = useDataT();

  const packAccordionItems = useMemo<ReadonlyArray<ToneAccordionItem>>(
    () =>
      orderedPackSections.map((section) => {
        const labelKey = getSectionLabelKey(section.name);
        const secTitle = labelKey ? t(labelKey) : section.title || section.name;
        const trimNotes: string[] = [];
        if (section.compressed_count && section.compressed_count > 0) {
          trimNotes.push(td("projects.ext.packCompressed", { count: section.compressed_count }));
        }
        if (section.dropped_count && section.dropped_count > 0) {
          trimNotes.push(td("projects.ext.packDropped", { count: section.dropped_count }));
        }
        return {
          id: section.name,
          title: secTitle,
          icon: (
            <FolderGit2
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          ),
          meta: (
            <span className="font-sans tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              {section.items.length} · {section.used_tokens ?? 0} tok
            </span>
          ),
          content:
            section.items.length === 0 ? (
              <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                {t("projects.pack.emptySection")}
              </p>
            ) : (
              <div className="min-w-0 space-y-2.5">
                {trimNotes.length > 0 && (
                  <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                    {trimNotes.join(" · ")}
                  </p>
                )}
                {section.items.map((item, idx) => (
                  <div
                    key={item.id ?? `${section.name}-${idx}`}
                    className="min-w-0 space-y-1 border-l-2 border-[var(--tone-border)] pl-2"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      {item.title && (
                        <span className="min-w-0 break-words text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                          {item.title}
                        </span>
                      )}
                      {item.pinned && (
                        <Pin
                          className="h-3 w-3 shrink-0 text-[var(--tone-info-ink)]"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      )}
                      {item.authority && (
                        <ToneBadge tone={authorityTone(item.authority)}>
                          {t(
                            item.authority === "human"
                              ? "projects.authority.human"
                              : item.authority === "agent"
                                ? "projects.authority.agent"
                                : "projects.authority.inferred",
                          )}
                        </ToneBadge>
                      )}
                      {item.freshness === "stale" && (
                        <ToneBadge tone="destructive">{t("projects.freshness.stale")}</ToneBadge>
                      )}
                      {typeof item.tokens === "number" && (
                        <span className="ml-auto font-sans tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                          {item.tokens} tok
                        </span>
                      )}
                    </div>
                    {item.stale_reason && (
                      <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-danger-ink)]">
                        {item.stale_reason}
                      </p>
                    )}
                    <p className="tn-prose-cjk break-words whitespace-pre-wrap text-[length:var(--tone-text-caption)] text-[var(--tone-ink-secondary)]">
                      {item.content}
                    </p>
                    {item.citation &&
                      (item.citation.startsWith("fdb://") && onNavigateUri ? (
                        <ToneButton
                          variant="link"
                          size="xs"
                          onClick={() => {
                            onClose();
                            onNavigateUri(item.citation!);
                          }}
                          className="h-auto max-w-full justify-start px-0 py-0 text-left font-mono text-[length:var(--tone-text-xs)]"
                        >
                          <span className="break-all">{resolveUriDisplayLabel(item.citation)}</span>
                        </ToneButton>
                      ) : (
                        <span className="block break-all font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                          {item.citation}
                        </span>
                      ))}
                  </div>
                ))}
              </div>
            ),
        };
      }),
    [onClose, onNavigateUri, orderedPackSections, resolveUriDisplayLabel, t, td],
  );

  return (
    <ToneSheet
      open={open}
      onClose={onClose}
      side="right"
      title={t("projects.pack.title")}
      locale={toneLocale}
      className="w-full max-w-full sm:max-w-xl"
      footer={
        selectedProject && onNavigateUri ? (
          <ToneButton
            variant="primary"
            size="sm"
            onClick={() => {
              onClose();
              onOpenInHub(packQuery.trim() || undefined);
            }}
          >
            <MessageSquarePlus
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {td("projects.ext.packOpenInHub")}
          </ToneButton>
        ) : undefined
      }
    >
      <div className="min-w-0 space-y-4">
        <div className="space-y-3 border-b border-[var(--tone-border)] pb-4">
          <div className="space-y-1.5">
            <ToneLabel htmlFor="pack-query">{t("projects.pack.queryLabel")}</ToneLabel>
            <div className="flex flex-wrap items-center gap-2">
              <ToneInputGroup size="sm" className="min-w-0 flex-1 basis-[140px]">
                <ToneInputGroupAddon align="inline-start">
                  <Search
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                </ToneInputGroupAddon>
                <ToneInput
                  id="pack-query"
                  size="sm"
                  value={packQuery}
                  onChange={(e) => onChangePackQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !isImeComposing(e)) {
                      e.preventDefault();
                      onRunContextPack();
                    }
                  }}
                  placeholder={t("projects.pack.queryPlaceholder")}
                />
                {packQuery && (
                  <ToneInputGroupAddon align="inline-end" className="bg-transparent px-1">
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => onChangePackQuery("")}
                      aria-label={t("common.close")}
                      className="h-6 w-6"
                    >
                      <X
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  </ToneInputGroupAddon>
                )}
              </ToneInputGroup>
              <ToneButton
                variant="secondary"
                size="sm"
                loading={packing}
                onClick={onRunContextPack}
              >
                <Layers
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {packing ? t("projects.pack.running") : t("projects.pack.runBtn")}
              </ToneButton>
            </div>
          </div>

          <ToneCollapsible
            trigger={
              <span className="flex w-full items-center justify-between gap-2 text-[var(--tone-ink-secondary)]">
                <span>{td("projects.ext.packAdvanced")}</span>
                <span className="font-sans tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  {packBudget || "32000"} tok
                </span>
              </span>
            }
          >
            <div className="w-40 space-y-1.5 pt-1">
              <ToneLabel htmlFor="pack-budget">{t("projects.pack.budgetLabel")}</ToneLabel>
              <ToneInput
                id="pack-budget"
                size="sm"
                type="number"
                min={512}
                step={1024}
                value={packBudget}
                onChange={(e) => onChangePackBudget(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !isImeComposing(e)) {
                    e.preventDefault();
                    onRunContextPack();
                  }
                }}
                className="font-sans tone-tabular"
              />
            </div>
          </ToneCollapsible>
        </div>

        {packError && (
          <ToneAlert
            tone="destructive"
            title={toneLocale === "zh" ? "上下文打包失败" : "Context pack failed"}
            action={
              <ToneButton
                variant="secondary"
                size="xs"
                loading={packing}
                onClick={onRunContextPack}
              >
                {t("projects.pack.runBtn")}
              </ToneButton>
            }
          >
            {packError}
          </ToneAlert>
        )}

        {packing && (
          <div role="status" aria-live="polite" className="py-1">
            <ToneThinkingShimmer text={t("projects.pack.running")} />
          </div>
        )}

        {packResult && (
          <div className="min-w-0 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <ToneTokenMeter
                usedTokens={packResult.manifest.used_tokens}
                maxTokens={packResult.manifest.budget_tokens}
                model={selectedProject?.name || "Context Pack"}
                locale={toneLocale}
              />
              <span className="tone-tabular font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                {t("projects.memoryVersion", {
                  version: packResult.manifest.memory_version ?? 0,
                })}
                {packResult.manifest.pack_hash
                  ? ` · ${packResult.manifest.pack_hash.slice(0, 12)}`
                  : ""}
              </span>
            </div>

            <ToneContextTray
              items={orderedPackSections.map<ToneContextItem>((section) => {
                const labelKey = getSectionLabelKey(section.name);
                const category: ToneContextItem["category"] =
                  section.name === "sources"
                    ? "file"
                    : section.name === "sessions"
                      ? "history"
                      : section.name === "tasks"
                        ? "tool"
                        : "system";
                return {
                  id: section.name,
                  category,
                  label: labelKey ? t(labelKey) : section.title || section.name,
                  detail: `${section.items.length} items`,
                  tokens: section.used_tokens ?? 0,
                  enabled: section.items.length > 0,
                  pinned: section.name === "brief" || section.name === "decisions",
                };
              })}
              maxTokens={packResult.manifest.budget_tokens}
              title={t("projects.pack.title")}
              locale={toneLocale}
            />

            <div className="flex min-w-0 items-center gap-3.5">
              <ToneProgressRing
                value={budgetPercent}
                max={100}
                size="md"
                showValue
                tone="usage"
                label={t("projects.pack.budgetLabel")}
                locale={toneLocale}
              />
              <div className="min-w-0 flex-1">
                <ToneDescriptions
                  bordered={false}
                  columns={1}
                  className="tone-tabular"
                  items={
                    [
                      {
                        id: "budget",
                        label: t("projects.pack.budgetLabel"),
                        value: t("projects.pack.budgetUsage", {
                          used: packResult.manifest.used_tokens,
                          budget: packResult.manifest.budget_tokens,
                          percent: budgetPercent,
                        }),
                      },
                      {
                        id: "snapshot",
                        label: t("projects.memoryVersion", {
                          version: packResult.manifest.memory_version ?? 0,
                        }),
                        value: packResult.manifest.pack_hash
                          ? packResult.manifest.pack_hash.slice(0, 12)
                          : "—",
                        mono: true,
                      },
                    ] satisfies ToneDescriptionItem[]
                  }
                />
              </div>
            </div>

            {packResult.l1_invariants && packResult.l1_invariants.length > 0 && (
              <ToneCallout
                tone="neutral"
                title={`${td("projects.ext.packL1Invariants")} (${packResult.l1_invariants.length})`}
              >
                <ul className="list-disc space-y-1 pl-4 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                  {packResult.l1_invariants.map((inv, idx) => (
                    <li key={idx} className="break-words">
                      {inv}
                    </li>
                  ))}
                </ul>
              </ToneCallout>
            )}

            <ToneAccordion
              key={packResult.manifest.pack_hash || String(packResult.manifest.used_tokens)}
              type="multiple"
              defaultValue={orderedPackSections
                .filter((section) => section.items.length > 0)
                .map((section) => section.name)}
              items={packAccordionItems}
            />
          </div>
        )}
      </div>
    </ToneSheet>
  );
}

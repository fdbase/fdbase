import { Archive, GitBranch, Search, X } from "lucide-react";

import { ToneDiffViewer } from "@/components/tone/diff-viewer";
import { ToneSourcesBar, type ToneCitationSource } from "@/components/tone/sources-bar";
import { ToneStreamMarkdown } from "@/components/tone/stream-markdown";
import { ToneAlert } from "@/components/ui/alert";
import { ToneApprovalCard } from "@/components/ui/approval-card";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneInputGroup, ToneInputGroupAddon } from "@/components/ui/input-group";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { isImeComposing } from "@/lib/tone-runtime";
import type { ProjectMemory } from "@/types";

import {
  getMemoryKindKey,
  getMemoryStatusKey,
  memoryStatusTone,
  type MemoryFilter,
} from "./project-utils";

export interface ProjectMemoryTabProps {
  filteredMemories: ProjectMemory[];
  memoryById: ReadonlyMap<string, ProjectMemory>;
  memoryFilter: MemoryFilter;
  memoryKindFilter: string;
  memorySearch: string;
  actingMemoryId: string | null;
  memoryFilterOptions: ReadonlyArray<ToneSegmentedOption<MemoryFilter>>;
  memoryKindFilterOptions: ReadonlyArray<ToneSelectOption>;
  onNavigateUri?: FdbNavigateHandler;
  resolveUriDisplayLabel: (uri: string, resolvedTitle?: string) => string;
  onChangeMemoryFilter: (filter: MemoryFilter) => void;
  onChangeMemoryKindFilter: (kind: string) => void;
  onChangeMemorySearch: (search: string) => void;
  onOpenProposeMemory: (reviseFrom?: ProjectMemory) => void;
  onApproveMemory: (memoryId: string) => void;
  onRejectMemory: (memoryId: string) => void;
  onArchiveMemory: (memoryId: string) => void;
  onOpenCitationUrl: (url?: string) => void;
}

export function ProjectMemoryTab({
  filteredMemories,
  memoryById,
  memoryFilter,
  memoryKindFilter,
  memorySearch,
  actingMemoryId,
  memoryFilterOptions,
  memoryKindFilterOptions,
  onNavigateUri,
  resolveUriDisplayLabel,
  onChangeMemoryFilter,
  onChangeMemoryKindFilter,
  onChangeMemorySearch,
  onOpenProposeMemory,
  onApproveMemory,
  onRejectMemory,
  onArchiveMemory,
  onOpenCitationUrl,
}: ProjectMemoryTabProps) {
  const { toneLocale, t } = useI18n();
  const td = useDataT();

  return (
    <div className="space-y-4">
      <div className="flex flex-col gap-2.5">
        <div className="tone-no-scrollbar max-w-full overflow-x-auto pb-0.5">
          <ToneSegmentedControl
            aria-label={t("projects.memoriesTitle")}
            size="sm"
            options={memoryFilterOptions}
            value={memoryFilter}
            onChange={onChangeMemoryFilter}
          />
        </div>
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
          <ToneInputGroup size="sm" className="min-w-0 sm:flex-1">
            <ToneInputGroupAddon align="inline-start">
              <Search className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </ToneInputGroupAddon>
            <ToneInput
              size="sm"
              value={memorySearch}
              onChange={(e) => onChangeMemorySearch(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Escape" && memorySearch) {
                  e.preventDefault();
                  onChangeMemorySearch("");
                }
              }}
              placeholder={td("projects.ext.memorySearchPlaceholder")}
              aria-label={td("projects.ext.memorySearchPlaceholder")}
            />
            {memorySearch && (
              <ToneInputGroupAddon align="inline-end" className="bg-transparent px-1">
                <ToneButton
                  variant="ghost"
                  size="icon-sm"
                  onClick={() => onChangeMemorySearch("")}
                  aria-label={t("common.close")}
                  className="tone-touch-target h-6 w-6"
                >
                  <X className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                </ToneButton>
              </ToneInputGroupAddon>
            )}
          </ToneInputGroup>
          <div className="w-full sm:w-36 sm:shrink-0">
            <ToneSelect
              size="sm"
              value={memoryKindFilter}
              onValueChange={onChangeMemoryKindFilter}
              options={memoryKindFilterOptions}
              aria-label={t("projects.memoryDialog.kind")}
            />
          </div>
        </div>
      </div>

      {filteredMemories.length === 0 ? (
        <p className="py-6 text-center text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
          {t("projects.memoriesEmpty")}
        </p>
      ) : (
        <div className="divide-y divide-[var(--tone-border-subtle)]">
          {filteredMemories.map((mem) => {
            const kindKey = getMemoryKindKey(mem.kind);
            const statusKey = getMemoryStatusKey(mem.status);
            const isBusy = actingMemoryId === mem.id;
            const prevMem = mem.supersedes_id ? memoryById.get(mem.supersedes_id) : undefined;
            const showStatusBadge =
              mem.status === "proposed" ||
              mem.status === "rejected" ||
              mem.status === "archived" ||
              mem.status === "superseded" ||
              mem.stale;
            const memSources: ToneCitationSource[] = mem.source_links.map((uri, sIdx) => {
              const label = resolveUriDisplayLabel(uri);
              return {
                id: `${mem.id}-src-${sIdx}`,
                index: sIdx + 1,
                title: label,
                domain: label,
                url: uri,
                excerpt: uri,
              };
            });

            return (
              <div key={mem.id} className="space-y-2.5 py-4 first:pt-0">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                        {mem.title}
                      </span>
                      {showStatusBadge && (
                        <ToneBadge tone={memoryStatusTone(mem.status)}>
                          {statusKey ? t(statusKey) : mem.status}
                        </ToneBadge>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      <span>{kindKey ? t(kindKey) : mem.kind}</span>
                      <span>·</span>
                      <span>
                        {t(
                          mem.authority === "human"
                            ? "projects.authority.human"
                            : mem.authority === "agent"
                              ? "projects.authority.agent"
                              : "projects.authority.inferred",
                        )}
                      </span>
                      <span>·</span>
                      <span className="font-sans tone-tabular">v{mem.version}</span>
                      {mem.supersedes_id && (
                        <>
                          <span>·</span>
                          <span>
                            {t("projects.memorySupersedes", {
                              id: mem.supersedes_id.slice(0, 8),
                            })}
                          </span>
                        </>
                      )}
                    </div>
                  </div>

                  {mem.status === "proposed"
                    ? null
                    : mem.status === "active" && (
                        <div className="flex shrink-0 items-center gap-1.5">
                          <ToneButton
                            variant="ghost"
                            size="xs"
                            disabled={isBusy}
                            onClick={() => onOpenProposeMemory(mem)}
                          >
                            <GitBranch
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            {td("projects.ext.memoryRevise")}
                          </ToneButton>
                          <ToneButton
                            variant="ghost"
                            size="xs"
                            loading={isBusy}
                            onClick={() => onArchiveMemory(mem.id)}
                          >
                            <Archive
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            {td("projects.ext.memoryArchive")}
                          </ToneButton>
                        </div>
                      )}
                </div>

                {mem.status === "proposed" && (
                  <ToneApprovalCard
                    title={mem.title}
                    riskLevel={mem.stale ? "high" : mem.supersedes_id ? "medium" : "low"}
                    scope={[
                      kindKey ? t(kindKey) : mem.kind,
                      t(
                        mem.authority === "human"
                          ? "projects.authority.human"
                          : mem.authority === "agent"
                            ? "projects.authority.agent"
                            : "projects.authority.inferred",
                      ),
                      `v${mem.version}`,
                    ]}
                    parameters={
                      mem.supersedes_id
                        ? [
                            {
                              key: td("projects.ext.memoryDiffTitle"),
                              value: mem.supersedes_id.slice(0, 8),
                            },
                          ]
                        : []
                    }
                    status="pending"
                    loading={isBusy}
                    onApprove={() => onApproveMemory(mem.id)}
                    onReject={() => onRejectMemory(mem.id)}
                    locale={toneLocale}
                  />
                )}

                {mem.stale && (
                  <ToneAlert
                    tone="destructive"
                    title={toneLocale === "zh" ? "记忆已过期" : "Memory is stale"}
                    action={
                      <ToneButton
                        variant="secondary"
                        size="xs"
                        onClick={() => onOpenProposeMemory(mem)}
                      >
                        {td("projects.ext.memoryRevise")}
                      </ToneButton>
                    }
                  >
                    {t("projects.memoryStaleNotice", {
                      reason: mem.stale_reason || "source revision updated",
                    })}
                  </ToneAlert>
                )}

                <ToneStreamMarkdown
                  content={mem.content_md}
                  mode="static"
                  size="sm"
                  onNavigateUri={onNavigateUri}
                  locale={toneLocale}
                />

                {prevMem && (
                  <ToneCollapsible
                    defaultOpen={mem.status === "proposed"}
                    trigger={
                      <span className="font-sans tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                        {td("projects.ext.memoryDiffTitle")} · v{prevMem.version} → v{mem.version}
                      </span>
                    }
                  >
                    <ToneDiffViewer
                      filename={`${td("projects.ext.memoryDiffTitle")} · v${prevMem.version} → v${mem.version}`}
                      oldCode={prevMem.content_md}
                      newCode={mem.content_md}
                      collapseThreshold={0}
                      locale={toneLocale}
                      className="mt-1.5"
                    />
                  </ToneCollapsible>
                )}

                {memSources.length > 0 && (
                  <ToneSourcesBar
                    sources={memSources}
                    locale={toneLocale}
                    onSelectSource={(src) => onOpenCitationUrl(src.url)}
                    className="border-0 bg-[var(--tone-bg-subtle)]/55"
                  />
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

import { ArrowLeft, Eye, MessageSquare, MessageSquarePlus, Plus, Save, Trash2 } from "lucide-react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInlineEdit } from "@/components/ui/inline-edit";
import { ToneSegmentedControl } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneTabs, type ToneTabItem } from "@/components/ui/tabs";
import { useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import { buildFdbUri, type FdbNavigateHandler } from "@/lib/navigation";
import { shellPluginRegistry } from "@/shell/plugin-registry";
import type { ProjectItem, ProjectStatus, ProjectVisibility } from "@/types";

import { getProjectStatusKey, projectStatusTone, type ProjectDetailTab } from "./project-utils";

export interface ProjectWorkspaceHeaderProps {
  selectedProject: ProjectItem;
  activeSpaceSlug: string;
  currentUserId?: string;
  isDesktopMd: boolean;
  staleCount: number;
  proposedCount: number;
  updatingMeta: boolean;
  detailTab: ProjectDetailTab;
  detailTabItems: ReadonlyArray<ToneTabItem<ProjectDetailTab>>;
  briefMode: "preview" | "edit";
  briefDraft: string;
  savingBrief: boolean;
  projectStatusOptions: ReadonlyArray<ToneSelectOption>;
  visibilitySelectOptions: ReadonlyArray<ToneSelectOption>;
  onNavigateUri?: FdbNavigateHandler;
  onCloseMobileDetail: () => void;
  onRenameProject: (nextName: string) => Promise<void>;
  onOpenInHub: () => void;
  onOpenPackDrawer: () => void;
  onRequestDeleteProject: (proj: ProjectItem) => void;
  onChangeStatus: (status: ProjectStatus) => void;
  onChangeVisibility: (vis: ProjectVisibility) => void;
  onChangeDetailTab: (tab: ProjectDetailTab) => void;
  onChangeBriefMode: (mode: "preview" | "edit") => void;
  onSaveBrief: () => void;
  onOpenProposeMemory: () => void;
}

export function ProjectWorkspaceHeader({
  selectedProject,
  activeSpaceSlug,
  currentUserId,
  isDesktopMd,
  staleCount,
  proposedCount,
  updatingMeta,
  detailTab,
  detailTabItems,
  briefMode,
  briefDraft,
  savingBrief,
  projectStatusOptions,
  visibilitySelectOptions,
  onNavigateUri,
  onCloseMobileDetail,
  onRenameProject,
  onOpenInHub,
  onOpenPackDrawer,
  onRequestDeleteProject,
  onChangeStatus,
  onChangeVisibility,
  onChangeDetailTab,
  onChangeBriefMode,
  onSaveBrief,
  onOpenProposeMemory,
}: ProjectWorkspaceHeaderProps) {
  const { toneLocale, t } = useI18n();
  const td = useDataT();

  return (
    <>
      {!isDesktopMd && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--tone-border)] px-3 py-2">
          <ToneButton
            variant="ghost"
            size="sm"
            className="tone-touch-target -ml-1 min-h-11 shrink-0 gap-1.5 px-2"
            onClick={onCloseMobileDetail}
          >
            <ArrowLeft
              className="h-4 w-4 shrink-0"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            <span>{toneLocale === "zh" ? "返回项目列表" : "Back to Projects"}</span>
          </ToneButton>
          <span className="min-w-0 truncate text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink-muted)]">
            {selectedProject.slug}
          </span>
        </div>
      )}

      {/* Workspace Header */}
      <div className="shrink-0 space-y-2.5 border-b border-[var(--tone-border)] px-3.5 py-3 sm:px-5 sm:py-4">
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <div className="min-w-0 max-w-full">
              <ToneInlineEdit
                key={selectedProject.id}
                value={selectedProject.name}
                onSave={onRenameProject}
                allowEmpty={false}
                size="lg"
                locale={toneLocale}
                aria-label={t("projects.dialog.name")}
                displayClassName="-ml-2 max-w-full truncate"
              />
            </div>
            {selectedProject.status !== "active" && (
              <ToneBadge tone={projectStatusTone(selectedProject.status)} className="shrink-0">
                {t(getProjectStatusKey(selectedProject.status))}
              </ToneBadge>
            )}
            {staleCount > 0 && (
              <ToneBadge tone="destructive" className="shrink-0 whitespace-nowrap tone-tabular">
                {t("projects.memoryStaleBadge")} ({staleCount})
              </ToneBadge>
            )}
          </div>

          <div className="flex max-w-full flex-wrap items-center gap-1.5">
            {onNavigateUri && (
              <ToneButton
                variant={detailTab === "overview" && briefMode === "edit" ? "secondary" : "primary"}
                size="xs"
                onClick={onOpenInHub}
              >
                <MessageSquarePlus
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {td("projects.ext.openInHub")}
              </ToneButton>
            )}
            <ToneButton variant="secondary" size="xs" onClick={onOpenPackDrawer}>
              <Eye className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("projects.previewPackBtn")}
            </ToneButton>
            <ToneButton
              variant="ghost"
              size="icon-sm"
              aria-label={td("projects.ext.collabBtn")}
              onClick={() => {
                shellPluginRegistry.openResourceDrawer({
                  spaceSlug: activeSpaceSlug,
                  uri: buildFdbUri({
                    spaceSlug: activeSpaceSlug,
                    kind: "project",
                    target: selectedProject.id,
                  }),
                  title: selectedProject.name,
                  currentUserId,
                  onNavigateUri,
                });
              }}
              className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
            >
              <MessageSquare
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            </ToneButton>
            <ToneButton
              variant="ghost"
              size="icon-sm"
              aria-label={td("projects.ext.deleteProject")}
              onClick={() => onRequestDeleteProject(selectedProject)}
              className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]"
            >
              <Trash2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </ToneButton>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <div className="flex flex-wrap items-center gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
            <span className="font-mono">{selectedProject.slug}</span>
            <span>·</span>
            <span className="font-sans tone-tabular">
              {t("projects.memoryVersion", { version: selectedProject.memory_version })}
            </span>
            {proposedCount > 0 && (
              <>
                <span>·</span>
                <span className="font-sans tone-tabular font-medium text-[var(--tone-warning-ink)]">
                  {t("projects.memoriesFilter.proposed")} {proposedCount}
                </span>
              </>
            )}
          </div>

          <div className="flex max-w-full flex-wrap items-center gap-1.5">
            <div className="w-24">
              <ToneSelect
                size="sm"
                value={selectedProject.status}
                onValueChange={(v) => onChangeStatus(v as ProjectStatus)}
                options={projectStatusOptions}
                disabled={updatingMeta}
                aria-label={t(getProjectStatusKey(selectedProject.status))}
              />
            </div>
            <div className="w-28">
              <ToneSelect
                size="sm"
                value={selectedProject.visibility}
                onValueChange={(v) => onChangeVisibility(v as ProjectVisibility)}
                options={visibilitySelectOptions}
                disabled={updatingMeta}
                aria-label={t("projects.dialog.visibility")}
              />
            </div>
          </div>
        </div>
      </div>

      {/* Sub-tab Strip */}
      <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] px-3.5 py-2.5 sm:px-5">
        <ToneTabs
          aria-label={selectedProject.name}
          size="sm"
          items={detailTabItems}
          value={detailTab}
          onChange={onChangeDetailTab}
          locale={toneLocale}
          rootClassName="min-w-0 max-w-full"
        />

        {detailTab === "overview" && (
          <div className="flex items-center gap-2">
            <ToneSegmentedControl
              aria-label={t("projects.briefTitle")}
              size="sm"
              options={[
                { value: "preview", label: td("projects.ext.previewBrief") },
                { value: "edit", label: td("projects.ext.editBrief") },
              ]}
              value={briefMode}
              onChange={onChangeBriefMode}
            />
            {briefMode === "edit" && (
              <ToneButton
                variant="primary"
                size="sm"
                loading={savingBrief}
                disabled={briefDraft === (selectedProject.brief_md ?? "")}
                onClick={onSaveBrief}
              >
                <Save className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {t("common.save")}
              </ToneButton>
            )}
          </div>
        )}

        {detailTab === "memory" && (
          <ToneButton variant="secondary" size="sm" onClick={onOpenProposeMemory}>
            <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("projects.memoryProposeBtn")}
          </ToneButton>
        )}
      </div>
    </>
  );
}

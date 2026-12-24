import { Plus, RefreshCw, Search, X } from "lucide-react";

import { TonePageHeader } from "@/components/tone/page-header";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneInputGroup, ToneInputGroupAddon } from "@/components/ui/input-group";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import { isImeComposing } from "@/lib/tone-runtime";

import type { StatusFilter } from "./project-utils";

export interface ProjectsTopBarProps {
  projectCount: number;
  hasSelectedProject: boolean;
  loadingList: boolean;
  activeSpaceSlug: string;
  statusFilter: StatusFilter;
  projectSearch: string;
  spaceOptions: ReadonlyArray<ToneSelectOption>;
  statusFilterOptions: ReadonlyArray<ToneSelectOption>;
  onSelectSpace: (slug: string) => void;
  onChangeStatusFilter: (filter: StatusFilter) => void;
  onChangeSearch: (q: string) => void;
  onOpenCreate: () => void;
  onRefresh: () => void;
}

export function ProjectsTopBar({
  projectCount,
  hasSelectedProject,
  loadingList,
  activeSpaceSlug,
  statusFilter,
  projectSearch,
  spaceOptions,
  statusFilterOptions,
  onSelectSpace,
  onChangeStatusFilter,
  onChangeSearch,
  onOpenCreate,
  onRefresh,
}: ProjectsTopBarProps) {
  const { t } = useI18n();
  const td = useDataT();

  return (
    <TonePageHeader
      title={t("nav.projects")}
      status={
        projectCount > 0 ? (
          <ToneBadge tone="neutral" className="tone-tabular">
            {projectCount}
          </ToneBadge>
        ) : undefined
      }
      actions={
        <div className="flex w-full max-w-full flex-wrap items-center gap-1.5 sm:w-auto sm:gap-2">
          <div className="min-w-0 flex-1 basis-[132px] lg:hidden sm:w-40 sm:flex-none">
            <ToneSelect
              size="sm"
              value={activeSpaceSlug}
              onValueChange={onSelectSpace}
              options={spaceOptions}
              aria-label={t("projects.spaceLabel")}
              disabled={spaceOptions.length === 0}
            />
          </div>
          <div className="min-w-0 flex-1 basis-[108px] sm:w-28 sm:flex-none">
            <ToneSelect
              size="sm"
              value={statusFilter}
              onValueChange={(v) => onChangeStatusFilter(v as StatusFilter)}
              options={statusFilterOptions}
              aria-label={td("projects.ext.statusFilterAll")}
            />
          </div>
          <div className="min-w-0 flex-1 basis-[160px] sm:w-48 sm:flex-none">
            <ToneInputGroup size="sm">
              <ToneInputGroupAddon align="inline-start">
                <Search
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneInputGroupAddon>
              <ToneInput
                size="sm"
                value={projectSearch}
                onChange={(e) => onChangeSearch(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (e.key === "Escape" && projectSearch) {
                    e.preventDefault();
                    onChangeSearch("");
                  }
                }}
                placeholder={td("projects.ext.searchPlaceholder")}
                aria-label={td("projects.ext.searchPlaceholder")}
              />
              {projectSearch && (
                <ToneInputGroupAddon align="inline-end" className="bg-transparent px-1">
                  <ToneButton
                    variant="ghost"
                    size="icon-sm"
                    onClick={() => onChangeSearch("")}
                    aria-label={t("common.close")}
                    className="tone-touch-target h-6 w-6"
                  >
                    <X className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  </ToneButton>
                </ToneInputGroupAddon>
              )}
            </ToneInputGroup>
          </div>
          {(projectCount > 0 || loadingList) && (
            <ToneButton
              variant={projectCount > 0 && !hasSelectedProject ? "primary" : "secondary"}
              size="sm"
              className="tone-touch-target"
              onClick={onOpenCreate}
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("projects.newProject")}
            </ToneButton>
          )}
          <ToneButton
            variant="ghost"
            size="icon-sm"
            loading={loadingList}
            onClick={onRefresh}
            aria-label={t("common.refresh")}
            className="tone-touch-target"
          >
            <RefreshCw className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </ToneButton>
        </div>
      }
    />
  );
}

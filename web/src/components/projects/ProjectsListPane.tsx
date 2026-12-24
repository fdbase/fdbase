import { Lock, Plus } from "lucide-react";

import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneListCell, ToneListGroup } from "@/components/ui/list-cell";
import { ToneScrollArea } from "@/components/ui/scroll-area";
import { ToneSkeleton } from "@/components/ui/skeleton";
import {
  ProjectsBlueprintIllustration,
  SearchRadarIllustration,
} from "@/components/visuals/WorkspaceIllustrations";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import type { ProjectItem } from "@/types";

import { getProjectStatusKey, projectStatusTone, type StatusFilter } from "./project-utils";

export interface ProjectsListPaneProps {
  projects: ProjectItem[];
  filteredProjects: ProjectItem[];
  selectedId: string | null;
  loadingList: boolean;
  isDesktopMd: boolean;
  projectSearch: string;
  statusFilter: StatusFilter;
  onClearFilters: () => void;
  onOpenCreate: () => void;
  onSelectProject: (proj: ProjectItem) => void;
}

export function ProjectsListPane({
  projects,
  filteredProjects,
  selectedId,
  loadingList,
  isDesktopMd,
  projectSearch,
  statusFilter,
  onClearFilters,
  onOpenCreate,
  onSelectProject,
}: ProjectsListPaneProps) {
  const { t } = useI18n();

  return (
    <ToneScrollArea className={isDesktopMd ? "h-full" : undefined}>
      {loadingList && projects.length === 0 ? (
        <div className="p-4">
          <ToneSkeleton variant="text" lines={5} />
        </div>
      ) : filteredProjects.length === 0 ? (
        <div className="p-4">
          {projectSearch.trim() || statusFilter !== "all" ? (
            <ToneEmptyState
              compact
              illustration={<SearchRadarIllustration size="sm" animated />}
              title={t("projects.searchEmptyTitle")}
              description={t("projects.searchEmptyDesc")}
              action={
                <ToneButton variant="secondary" size="sm" onClick={onClearFilters}>
                  {t("common.clearSearch")}
                </ToneButton>
              }
            />
          ) : (
            <ToneEmptyState
              compact
              illustration={<ProjectsBlueprintIllustration size="sm" animated />}
              title={t("projects.emptyTitle")}
              description={t("projects.emptyDesc")}
              action={
                <ToneButton variant="primary" size="sm" onClick={onOpenCreate}>
                  <Plus
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("projects.newProject")}
                </ToneButton>
              }
            />
          )}
        </div>
      ) : (
        <ToneListGroup variant="plain">
          {filteredProjects.map((proj) => {
            const selected = proj.id === selectedId;
            return (
              <ToneListCell
                key={proj.id}
                title={proj.name}
                description={`${proj.slug} · ${t("projects.memoryVersion", { version: proj.memory_version })}`}
                trailing={
                  <div className="flex shrink-0 items-center gap-1.5">
                    {proj.status !== "active" && (
                      <ToneBadge tone={projectStatusTone(proj.status)}>
                        {t(getProjectStatusKey(proj.status))}
                      </ToneBadge>
                    )}
                    {proj.visibility === "private" && (
                      <Lock
                        className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    )}
                  </div>
                }
                showChevron={!isDesktopMd}
                onClick={() => onSelectProject(proj)}
                className={toneCn(
                  "min-h-12 md:min-h-0",
                  selected ? "bg-[var(--tone-bg-selected)]" : undefined,
                )}
              />
            );
          })}
        </ToneListGroup>
      )}
    </ToneScrollArea>
  );
}

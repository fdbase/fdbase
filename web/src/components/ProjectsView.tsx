import { useMemo } from "react";

import { ToneSplitPane } from "@/components/tone/split-pane";
import { ToneAlert } from "@/components/ui/alert";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneScrollArea } from "@/components/ui/scroll-area";
import type { ToneSegmentedOption } from "@/components/ui/segmented-control";
import type { ToneSelectOption } from "@/components/ui/select";
import type { ToneTabItem } from "@/components/ui/tabs";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import { ProjectsBlueprintIllustration } from "@/components/visuals/WorkspaceIllustrations";
import { useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import type { ProjectVisibility } from "@/types";

import { ProjectContextPackSheet } from "./projects/ProjectContextPackSheet";
import { ProjectCreateDialog } from "./projects/ProjectCreateDialog";
import { ProjectDialogs } from "./projects/ProjectDialogs";
import { ProjectMemoryTab } from "./projects/ProjectMemoryTab";
import { ProjectOverviewTab } from "./projects/ProjectOverviewTab";
import { ProjectsListPane } from "./projects/ProjectsListPane";
import { ProjectSourcePreviewSheet } from "./projects/ProjectSourcePreviewSheet";
import { ProjectSourcesTab } from "./projects/ProjectSourcesTab";
import { ProjectsTopBar } from "./projects/ProjectsTopBar";
import { ProjectWorkspaceHeader } from "./projects/ProjectWorkspaceHeader";
import {
  getMemoryKindKey,
  getRelationKey,
  LINK_RELATIONS,
  MEMORY_KINDS,
  type MemoryFilter,
  type ProjectDetailTab,
  type ProjectsViewProps,
} from "./projects/project-utils";
import { useProjectLifecycleAndMembers } from "./projects/useProjectLifecycleAndMembers";
import { useProjectLinksAndPreview } from "./projects/useProjectLinksAndPreview";
import { useProjectResourcesAndMemory } from "./projects/useProjectResourcesAndMemory";
import { useProjectsWorkspace } from "./projects/useProjectsWorkspace";

export type { ProjectsViewProps } from "./projects/project-utils";

export function ProjectsView({
  spaces,
  selectedSpaceSlug,
  currentUserId,
  onSelectSpace,
  onNavigateUri,
  initialTargetId,
  onInitialTargetHandled,
  onSelectedProjectChange,
}: ProjectsViewProps) {
  const { toneLocale, t } = useI18n();
  const td = useDataT();

  const ws = useProjectsWorkspace({
    spaces,
    selectedSpaceSlug,
    onNavigateUri,
    initialTargetId,
    onInitialTargetHandled,
    onSelectedProjectChange,
    t,
  });

  const lm = useProjectLifecycleAndMembers({
    activeSpaceSlug: ws.activeSpaceSlug,
    selectedId: ws.selectedId,
    setSelectedId: ws.setSelectedId,
    selectedProject: ws.selectedProject,
    setProjects: ws.setProjects,
    setLinks: ws.setLinks,
    setMemories: ws.setMemories,
    setMembers: ws.setMembers,
    setPackResult: ws.setPackResult,
    setDetailError: ws.setDetailError,
    loadProjectDetail: ws.loadProjectDetail,
    commitSelectProject: ws.commitSelectProject,
    t,
    td,
  });

  const lp = useProjectLinksAndPreview({
    activeSpaceSlug: ws.activeSpaceSlug,
    selectedProject: ws.selectedProject,
    links: ws.links,
    setLinks: ws.setLinks,
    setDetailError: ws.setDetailError,
    setPackResult: ws.setPackResult,
    setPreviewState: ws.setPreviewState,
    editingLink: ws.editingLink,
    setEditingLink: ws.setEditingLink,
    sourceCandidates: ws.sourceCandidates,
    resolveUriDisplayLabel: ws.resolveUriDisplayLabel,
    onNavigateUri,
    t,
    td,
  });

  const rm = useProjectResourcesAndMemory({
    activeSpaceSlug: ws.activeSpaceSlug,
    selectedProject: ws.selectedProject,
    memories: ws.memories,
    setMemories: ws.setMemories,
    setProjects: ws.setProjects,
    setDetailError: ws.setDetailError,
    packBudget: ws.packBudget,
    packQuery: ws.packQuery,
    packResult: ws.packResult,
    setPackResult: ws.setPackResult,
    t,
    td,
  });

  const spaceOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => spaces.map((sp) => ({ value: sp.slug, label: sp.name, description: sp.slug })),
    [spaces],
  );

  const statusFilterOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "all", label: td("projects.ext.statusFilterAll") },
      { value: "active", label: t("projects.status.active") },
      { value: "paused", label: t("projects.status.paused") },
      { value: "archived", label: t("projects.status.archived") },
    ],
    [t, td],
  );

  const projectStatusOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "active", label: t("projects.status.active") },
      { value: "paused", label: t("projects.status.paused") },
      { value: "archived", label: t("projects.status.archived") },
    ],
    [t],
  );

  const visibilityOptions = useMemo<ReadonlyArray<ToneSegmentedOption<ProjectVisibility>>>(
    () => [
      { value: "space", label: t("projects.visibility.space") },
      { value: "private", label: t("projects.visibility.private") },
    ],
    [t],
  );

  const visibilitySelectOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "space", label: t("projects.visibility.space") },
      { value: "private", label: t("projects.visibility.private") },
    ],
    [t],
  );

  const relationOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => LINK_RELATIONS.map((rel) => ({ value: rel, label: td(getRelationKey(rel)) })),
    [td],
  );

  const memoryKindOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () =>
      MEMORY_KINDS.map((k) => {
        const key = getMemoryKindKey(k);
        return { value: k, label: key ? t(key) : k };
      }),
    [t],
  );

  const memoryKindFilterOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [{ value: "all", label: td("projects.ext.memoryKindAll") }, ...memoryKindOptions],
    [memoryKindOptions, td],
  );

  const memoryFilterOptions = useMemo<ReadonlyArray<ToneSegmentedOption<MemoryFilter>>>(
    () => [
      { value: "all", label: t("projects.memoriesFilter.all") },
      { value: "proposed", label: t("projects.memoriesFilter.proposed") },
      { value: "active", label: t("projects.memoriesFilter.active") },
      { value: "stale", label: t("projects.memoriesFilter.stale") },
      { value: "rejected", label: t("projects.memoriesFilter.rejected") },
    ],
    [t],
  );

  const memberRoleOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "owner", label: td("projects.ext.roleOwner") },
      { value: "editor", label: td("projects.ext.roleEditor") },
      { value: "viewer", label: td("projects.ext.roleViewer") },
    ],
    [td],
  );

  const detailTabItems = useMemo<ReadonlyArray<ToneTabItem<ProjectDetailTab>>>(
    () => [
      { value: "overview", label: td("projects.ext.tabOverview") },
      {
        value: "sources",
        label: td("projects.ext.tabSources"),
        badge: ws.links.length > 0 ? ws.links.length : undefined,
      },
      {
        value: "memory",
        label: td("projects.ext.tabMemory"),
        badge: ws.memories.length > 0 ? ws.memories.length : undefined,
      },
    ],
    [td, ws.links.length, ws.memories.length],
  );

  const projectListPane = (
    <ProjectsListPane
      projects={ws.projects}
      filteredProjects={ws.filteredProjects}
      selectedId={ws.selectedId}
      loadingList={ws.loadingList}
      isDesktopMd={ws.isDesktopMd}
      projectSearch={ws.projectSearch}
      statusFilter={ws.statusFilter}
      onClearFilters={() => {
        ws.setProjectSearch("");
        ws.setStatusFilter("all");
      }}
      onOpenCreate={lm.openCreateDialog}
      onSelectProject={ws.handleSelectProject}
    />
  );

  const projectWorkspacePane = !ws.selectedProject ? (
    <div className="flex min-h-[360px] items-center justify-center p-6">
      <ToneEmptyState
        compact
        illustration={<ProjectsBlueprintIllustration size="md" animated />}
        title={t("projects.selectHint")}
      />
    </div>
  ) : (
    <div className="flex h-full min-h-0 min-w-0 max-w-full flex-col">
      <ProjectWorkspaceHeader
        selectedProject={ws.selectedProject}
        activeSpaceSlug={ws.activeSpaceSlug}
        currentUserId={currentUserId}
        isDesktopMd={ws.isDesktopMd}
        staleCount={rm.staleCount}
        proposedCount={rm.proposedCount}
        updatingMeta={lm.updatingMeta}
        detailTab={ws.detailTab}
        detailTabItems={detailTabItems}
        briefMode={ws.briefMode}
        briefDraft={ws.briefDraft}
        savingBrief={ws.savingBrief}
        projectStatusOptions={projectStatusOptions}
        visibilitySelectOptions={visibilitySelectOptions}
        onNavigateUri={onNavigateUri}
        onCloseMobileDetail={() => ws.setMobileDetailOpen(false)}
        onRenameProject={lm.handleRenameProject}
        onOpenInHub={() => ws.handleOpenInHub()}
        onOpenPackDrawer={rm.openPackDrawer}
        onRequestDeleteProject={lm.setPendingDeleteProject}
        onChangeStatus={(next) => void lm.handleChangeProjectStatus(next)}
        onChangeVisibility={(next) => void lm.handleChangeProjectVisibility(next)}
        onChangeDetailTab={ws.setDetailTab}
        onChangeBriefMode={ws.setBriefMode}
        onSaveBrief={() => void ws.handleSaveBrief()}
        onOpenProposeMemory={() => rm.openProposeMemoryDialog()}
      />

      <ToneScrollArea className="min-h-0 min-w-0 flex-1" viewportClassName="min-w-0 p-3.5 sm:p-5">
        {ws.detailError && (
          <div className="mb-4">
            <ToneAlert
              tone="destructive"
              title={toneLocale === "zh" ? "项目详情加载失败" : "Could not load project details"}
              dismissible
              onDismiss={() => ws.setDetailError(null)}
              action={
                <ToneButton variant="secondary" size="xs" onClick={ws.loadProjectDetail}>
                  {t("common.refresh")}
                </ToneButton>
              }
            >
              {ws.detailError}
            </ToneAlert>
          </div>
        )}
        <ToneTransitionPanel activeKey={ws.detailTab}>
          {ws.detailTab === "overview" ? (
            <ProjectOverviewTab
              briefMode={ws.briefMode}
              briefDraft={ws.briefDraft}
              briefDirty={ws.briefDirty}
              savingBrief={ws.savingBrief}
              members={ws.members}
              orgUsers={ws.orgUsers}
              orgUsersUnavailable={ws.orgUsersUnavailable}
              newMemberUserId={lm.newMemberUserId}
              newMemberRole={lm.newMemberRole}
              addingMember={lm.addingMember}
              updatingMemberId={lm.updatingMemberId}
              removingMemberId={lm.removingMemberId}
              memberRoleOptions={memberRoleOptions}
              onNavigateUri={onNavigateUri}
              onChangeBriefDraft={ws.setBriefDraft}
              onChangeBriefMode={ws.setBriefMode}
              onSaveBrief={() => void ws.handleSaveBrief()}
              onChangeNewMemberUserId={lm.setNewMemberUserId}
              onChangeNewMemberRole={lm.setNewMemberRole}
              onAddMember={() => void lm.handleAddMember()}
              onChangeMemberRole={(m, role) => void lm.handleChangeMemberRole(m, role)}
              onRemoveMember={(m) => void lm.handleRemoveMember(m)}
            />
          ) : ws.detailTab === "sources" ? (
            <ProjectSourcesTab
              links={ws.links}
              loadingDetail={ws.loadingDetail}
              sourcePickerOpen={lp.sourcePickerOpen}
              sourcePickerQuery={lp.sourcePickerQuery}
              newLinkUri={lp.newLinkUri}
              newLinkRelation={lp.newLinkRelation}
              newLinkNote={lp.newLinkNote}
              newLinkPinned={lp.newLinkPinned}
              addingLink={lp.addingLink}
              updatingLinkId={lp.updatingLinkId}
              removingLinkId={lp.removingLinkId}
              effectiveSourceRaw={lp.effectiveSourceRaw}
              hasCandidateSourceInput={lp.hasCandidateSourceInput}
              filteredSourceCandidates={lp.filteredSourceCandidates}
              linkCitationSources={lp.linkCitationSources}
              relationOptions={relationOptions}
              onNavigateUri={onNavigateUri}
              resolveUriDisplayLabel={ws.resolveUriDisplayLabel}
              onChangeSourcePickerOpen={lp.setSourcePickerOpen}
              onChangeSourceInput={(q) => {
                lp.setNewLinkUri("");
                lp.setSourcePickerQuery(q);
              }}
              onPickCandidate={(item) => {
                lp.setNewLinkUri(item.uri);
                lp.setSourcePickerQuery(item.title);
                lp.setSourcePickerOpen(false);
              }}
              onChangeNewLinkRelation={lp.setNewLinkRelation}
              onChangeNewLinkNote={lp.setNewLinkNote}
              onChangeNewLinkPinned={lp.setNewLinkPinned}
              onAddLink={(uri) => void lp.handleAddLink(uri)}
              onOpenCitationUrl={lp.handleOpenCitationUrl}
              onPreviewSource={(link) => void lp.handlePreviewSource(link)}
              onToggleLinkPinned={(link) => void lp.handleToggleLinkPinned(link)}
              onOpenEditLink={lp.openEditLinkDialog}
              onRemoveLink={(link) => void lp.handleRemoveLink(link)}
            />
          ) : (
            <ProjectMemoryTab
              filteredMemories={rm.filteredMemories}
              memoryById={rm.memoryById}
              memoryFilter={rm.memoryFilter}
              memoryKindFilter={rm.memoryKindFilter}
              memorySearch={rm.memorySearch}
              actingMemoryId={rm.actingMemoryId}
              memoryFilterOptions={memoryFilterOptions}
              memoryKindFilterOptions={memoryKindFilterOptions}
              onNavigateUri={onNavigateUri}
              resolveUriDisplayLabel={ws.resolveUriDisplayLabel}
              onChangeMemoryFilter={rm.setMemoryFilter}
              onChangeMemoryKindFilter={rm.setMemoryKindFilter}
              onChangeMemorySearch={rm.setMemorySearch}
              onOpenProposeMemory={rm.openProposeMemoryDialog}
              onApproveMemory={(id) => void rm.handleApproveMemory(id)}
              onRejectMemory={(id) => void rm.handleRejectMemory(id)}
              onArchiveMemory={(id) => void rm.handleArchiveMemory(id)}
              onOpenCitationUrl={lp.handleOpenCitationUrl}
            />
          )}
        </ToneTransitionPanel>
      </ToneScrollArea>
    </div>
  );

  return (
    <div className="min-w-0 max-w-full space-y-4">
      <ProjectsTopBar
        projectCount={ws.projects.length}
        hasSelectedProject={Boolean(ws.selectedProject)}
        loadingList={ws.loadingList}
        activeSpaceSlug={ws.activeSpaceSlug}
        statusFilter={ws.statusFilter}
        projectSearch={ws.projectSearch}
        spaceOptions={spaceOptions}
        statusFilterOptions={statusFilterOptions}
        onSelectSpace={onSelectSpace}
        onChangeStatusFilter={ws.setStatusFilter}
        onChangeSearch={ws.setProjectSearch}
        onOpenCreate={lm.openCreateDialog}
        onRefresh={() => void ws.loadProjects()}
      />

      {ws.error && (
        <ToneAlert
          tone="destructive"
          title={toneLocale === "zh" ? "项目操作失败" : "Project action failed"}
          dismissible
          onDismiss={() => ws.setError(null)}
          action={
            <ToneButton
              variant="secondary"
              size="xs"
              onClick={() => {
                ws.loadProjects();
                if (ws.selectedId) ws.loadProjectDetail();
              }}
            >
              {t("common.refresh")}
            </ToneButton>
          }
        >
          {ws.error}
        </ToneAlert>
      )}

      {ws.isDesktopMd ? (
        <ToneSplitPane
          className="h-[calc(100dvh-11rem)] min-h-[420px]"
          defaultRatio={0.32}
          minFirstPx={220}
          minSecondPx={340}
          stackBelow={768}
          storageKey="fdbase-projects-split"
          collapsible="first"
          firstLabel={t("nav.projects")}
          secondLabel={ws.selectedProject?.name}
          locale={toneLocale}
          firstClassName="overflow-hidden"
          secondClassName="overflow-hidden"
          first={projectListPane}
          second={projectWorkspacePane}
        />
      ) : ws.mobileDetailOpen && ws.selectedProject ? (
        <ToneCard radius="lg" className="min-h-[420px] min-w-0 max-w-full overflow-hidden">
          {projectWorkspacePane}
        </ToneCard>
      ) : (
        <ToneCard radius="lg" className="min-w-0 max-w-full overflow-hidden">
          {projectListPane}
        </ToneCard>
      )}

      <ProjectSourcePreviewSheet
        previewState={ws.previewState}
        onClose={() => ws.setPreviewState(null)}
        onNavigateUri={onNavigateUri}
        onOpenCitationUrl={lp.handleOpenCitationUrl}
      />

      <ProjectContextPackSheet
        open={rm.packOpen}
        selectedProject={ws.selectedProject}
        packQuery={ws.packQuery}
        packBudget={ws.packBudget}
        packing={rm.packing}
        packError={rm.packError}
        packResult={ws.packResult}
        orderedPackSections={rm.orderedPackSections}
        budgetPercent={rm.budgetPercent}
        onNavigateUri={onNavigateUri}
        resolveUriDisplayLabel={ws.resolveUriDisplayLabel}
        onClose={() => rm.setPackOpen(false)}
        onChangePackQuery={ws.setPackQuery}
        onChangePackBudget={ws.setPackBudget}
        onRunContextPack={() => void rm.handleRunContextPack()}
        onOpenInHub={ws.handleOpenInHub}
      />

      <ProjectCreateDialog
        open={lm.createOpen}
        creatingProject={lm.creatingProject}
        createError={lm.createError}
        newName={lm.newName}
        newSlug={lm.newSlug}
        slugTouched={lm.slugTouched}
        newVisibility={lm.newVisibility}
        newBrief={lm.newBrief}
        visibilityOptions={visibilityOptions}
        onClose={() => lm.setCreateOpen(false)}
        onClearError={() => lm.setCreateError(null)}
        onChangeName={lm.setNewName}
        onChangeSlug={(slug, touched) => {
          if (touched !== undefined) lm.setSlugTouched(touched);
          lm.setNewSlug(slug);
        }}
        onChangeVisibility={lm.setNewVisibility}
        onChangeBrief={lm.setNewBrief}
        onConfirm={() => void lm.handleCreateProject()}
      />

      <ProjectDialogs
        editingLink={ws.editingLink}
        editLinkRelation={lp.editLinkRelation}
        editLinkNote={lp.editLinkNote}
        editLinkPinned={lp.editLinkPinned}
        savingLinkEdit={lp.savingLinkEdit}
        relationOptions={relationOptions}
        onCloseEditLink={() => ws.setEditingLink(null)}
        onChangeEditLinkRelation={lp.setEditLinkRelation}
        onChangeEditLinkNote={lp.setEditLinkNote}
        onChangeEditLinkPinned={lp.setEditLinkPinned}
        onSaveLinkEdit={() => void lp.handleSaveLinkEdit()}
        pendingDeleteProject={lm.pendingDeleteProject}
        deletingProject={lm.deletingProject}
        onCloseDeleteProject={() => lm.setPendingDeleteProject(null)}
        onConfirmDeleteProject={() => void lm.handleDeleteProject()}
        proposeOpen={rm.proposeOpen}
        proposingMemory={rm.proposingMemory}
        proposeError={rm.proposeError}
        memSupersedesId={rm.memSupersedesId}
        memKind={rm.memKind}
        memTitle={rm.memTitle}
        memContent={rm.memContent}
        memSourceLinks={rm.memSourceLinks}
        selectedMemLinksSet={rm.selectedMemLinksSet}
        links={ws.links}
        memoryKindOptions={memoryKindOptions}
        resolveUriDisplayLabel={ws.resolveUriDisplayLabel}
        onCloseProposeMemory={() => rm.setProposeOpen(false)}
        onClearProposeError={() => rm.setProposeError(null)}
        onChangeMemKind={rm.setMemKind}
        onChangeMemTitle={rm.setMemTitle}
        onChangeMemContent={rm.setMemContent}
        onChangeMemSourceLinks={rm.setMemSourceLinks}
        onToggleMountedSourceInMemory={rm.toggleMountedSourceInMemory}
        onConfirmProposeMemory={() => void rm.handleProposeMemory()}
        pendingLeaveAction={ws.pendingLeaveAction}
        onClosePendingLeave={() => ws.setPendingLeaveAction(null)}
        onConfirmPendingLeave={() => {
          const action = ws.pendingLeaveAction;
          ws.setPendingLeaveAction(null);
          if (!action) return;
          if (action.kind === "switch") {
            ws.commitSelectProject(action.project);
          } else {
            ws.commitOpenInHub(action.prompt);
          }
        }}
      />
    </div>
  );
}

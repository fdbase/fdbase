import { useState, type Dispatch, type SetStateAction } from "react";

import { api } from "@/api";
import { toneToast } from "@/components/ui/toaster";
import type { useDataT } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import type { useI18n } from "@/lib/i18n";
import type {
  ContextPackResponse,
  ProjectItem,
  ProjectLink,
  ProjectMember,
  ProjectMemory,
  ProjectStatus,
  ProjectVisibility,
} from "@/types";

import { PROJECT_SLUG_RE } from "./project-utils";

interface UseProjectLifecycleAndMembersArgs {
  activeSpaceSlug: string;
  selectedId: string | null;
  setSelectedId: Dispatch<SetStateAction<string | null>>;
  selectedProject: ProjectItem | null;
  setProjects: Dispatch<SetStateAction<ProjectItem[]>>;
  setLinks: Dispatch<SetStateAction<ProjectLink[]>>;
  setMemories: Dispatch<SetStateAction<ProjectMemory[]>>;
  setMembers: Dispatch<SetStateAction<ProjectMember[]>>;
  setPackResult: Dispatch<SetStateAction<ContextPackResponse | null>>;
  setDetailError: Dispatch<SetStateAction<string | null>>;
  loadProjectDetail: () => void;
  commitSelectProject: (proj: ProjectItem) => void;
  t: ReturnType<typeof useI18n>["t"];
  td: ReturnType<typeof useDataT>;
}

export function useProjectLifecycleAndMembers({
  activeSpaceSlug,
  selectedId,
  setSelectedId,
  selectedProject,
  setProjects,
  setLinks,
  setMemories,
  setMembers,
  setPackResult,
  setDetailError,
  loadProjectDetail,
  commitSelectProject,
  t,
  td,
}: UseProjectLifecycleAndMembersArgs) {
  const [updatingMeta, setUpdatingMeta] = useState(false);

  const [newMemberUserId, setNewMemberUserId] = useState("");
  const [newMemberRole, setNewMemberRole] = useState("editor");
  const [addingMember, setAddingMember] = useState(false);
  const [updatingMemberId, setUpdatingMemberId] = useState<string | null>(null);
  const [removingMemberId, setRemovingMemberId] = useState<string | null>(null);

  const [pendingDeleteProject, setPendingDeleteProject] = useState<ProjectItem | null>(null);
  const [deletingProject, setDeletingProject] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [creatingProject, setCreatingProject] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [newSlug, setNewSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [newVisibility, setNewVisibility] = useState<ProjectVisibility>("space");
  const [newBrief, setNewBrief] = useState("");

  function openCreateDialog() {
    setCreateError(null);
    setNewName("");
    setNewSlug("");
    setSlugTouched(false);
    setNewVisibility("space");
    setNewBrief("");
    setCreateOpen(true);
  }

  async function handleCreateProject() {
    const name = newName.trim();
    const slug = newSlug.trim();
    if (!name) {
      setCreateError(t("projects.dialog.requiredError"));
      return;
    }
    if (slug && !PROJECT_SLUG_RE.test(slug)) {
      setCreateError(td("projects.ext.slugInvalidError"));
      return;
    }
    setCreatingProject(true);
    setCreateError(null);
    try {
      const created = await api.createProject(activeSpaceSlug, {
        ...(slug ? { slug } : {}),
        name,
        visibility: newVisibility,
        brief_md: newBrief.trim(),
      });
      setProjects((prev) => [created, ...prev]);
      commitSelectProject(created);
      setCreateOpen(false);
      toneToast.success(t("projects.dialog.createdToast", { name: created.name }));
    } catch (err) {
      setCreateError(formatHumanError(err, t, "projects.loadFailed").message);
    } finally {
      setCreatingProject(false);
    }
  }

  async function handleDeleteProject() {
    if (!pendingDeleteProject || deletingProject) return;
    const target = pendingDeleteProject;
    setDeletingProject(true);
    setDetailError(null);
    try {
      await api.deleteProject(target.id);
      setProjects((prev) => {
        const next = prev.filter((p) => p.id !== target.id);
        if (selectedId === target.id) {
          const fallback = next.find((p) => p.status !== "archived") ?? next[0] ?? null;
          setSelectedId(fallback?.id ?? null);
          if (!fallback) {
            setLinks([]);
            setMemories([]);
            setMembers([]);
            setPackResult(null);
          }
        }
        return next;
      });
      setPendingDeleteProject(null);
      toneToast.success(td("projects.ext.projectDeletedToast"));
    } catch (err) {
      const msg = formatHumanError(err, t, "projects.loadFailed").message;
      setDetailError(msg);
      toneToast.error(msg);
    } finally {
      setDeletingProject(false);
    }
  }

  async function handleChangeProjectStatus(nextStatus: ProjectStatus) {
    if (!selectedProject || updatingMeta || nextStatus === selectedProject.status) return;
    setUpdatingMeta(true);
    setDetailError(null);
    try {
      const updated = await api.updateProject(selectedProject.id, { status: nextStatus });
      setProjects((prev) => prev.map((p) => (p.id === updated.id ? { ...p, ...updated } : p)));
      toneToast.success(td("projects.ext.statusUpdatedToast"));
    } catch (err) {
      const msg = formatHumanError(err, t, "projects.loadFailed").message;
      setDetailError(msg);
      toneToast.error(msg);
    } finally {
      setUpdatingMeta(false);
    }
  }

  async function handleChangeProjectVisibility(nextVis: ProjectVisibility) {
    if (!selectedProject || updatingMeta || nextVis === selectedProject.visibility) return;
    setUpdatingMeta(true);
    setDetailError(null);
    try {
      const updated = await api.updateProject(selectedProject.id, { visibility: nextVis });
      setProjects((prev) => prev.map((p) => (p.id === updated.id ? { ...p, ...updated } : p)));
      toneToast.success(td("projects.ext.visibilityUpdatedToast"));
      loadProjectDetail();
    } catch (err) {
      const msg = formatHumanError(err, t, "projects.loadFailed").message;
      setDetailError(msg);
      toneToast.error(msg);
    } finally {
      setUpdatingMeta(false);
    }
  }

  async function handleRenameProject(nextName: string) {
    if (!selectedProject) return;
    const trimmed = nextName.trim();
    if (!trimmed || trimmed === selectedProject.name) return;
    try {
      const updated = await api.updateProject(selectedProject.id, { name: trimmed });
      setProjects((prev) =>
        prev.map((p) =>
          p.id === updated.id ? { ...p, ...updated, name: updated.name || trimmed } : p,
        ),
      );
      toneToast.success(t("projects.renamedToast"));
    } catch (err) {
      const msg = formatHumanError(err, t, "projects.loadFailed").message;
      setDetailError(msg);
      toneToast.error(msg);
      throw err;
    }
  }

  async function handleAddMember() {
    if (!selectedProject || !newMemberUserId || addingMember) return;
    setAddingMember(true);
    setDetailError(null);
    try {
      const added = await api.upsertProjectMember(selectedProject.id, {
        user_id: newMemberUserId,
        role: newMemberRole,
      });
      setMembers((prev) => [...prev.filter((m) => m.user_id !== added.user_id), added]);
      setNewMemberUserId("");
      toneToast.success(td("projects.ext.memberAddedToast"));
    } catch (err) {
      const msg = formatHumanError(err, t, "projects.loadFailed").message;
      setDetailError(msg);
      toneToast.error(msg);
    } finally {
      setAddingMember(false);
    }
  }

  async function handleChangeMemberRole(member: ProjectMember, nextRole: string) {
    if (!selectedProject || updatingMemberId || nextRole === member.role) return;
    setUpdatingMemberId(member.user_id);
    setDetailError(null);
    try {
      const updated = await api.upsertProjectMember(selectedProject.id, {
        user_id: member.user_id,
        role: nextRole,
      });
      setMembers((prev) =>
        prev.map((m) => (m.user_id === member.user_id ? { ...m, ...updated } : m)),
      );
      toneToast.success(td("projects.ext.memberRoleUpdatedToast"));
    } catch (err) {
      const msg = formatHumanError(err, t, "projects.loadFailed").message;
      setDetailError(msg);
      toneToast.error(msg);
    } finally {
      setUpdatingMemberId(null);
    }
  }

  async function handleRemoveMember(member: ProjectMember) {
    if (!selectedProject || removingMemberId) return;
    const projectId = selectedProject.id;
    setRemovingMemberId(member.user_id);
    setDetailError(null);
    try {
      await api.removeProjectMember(projectId, member.user_id);
      setMembers((prev) => prev.filter((m) => m.user_id !== member.user_id));
      toneToast.success(td("projects.ext.memberRemovedToast"), {
        action: {
          label: t("common.undo"),
          onClick: () => {
            void api
              .upsertProjectMember(projectId, { user_id: member.user_id, role: member.role })
              .then((restored) => {
                setMembers((prev) => [
                  ...prev.filter((m) => m.user_id !== restored.user_id),
                  restored,
                ]);
              })
              .catch((err: unknown) => {
                const msg = formatHumanError(err, t, "projects.loadFailed").message;
                setDetailError(msg);
                toneToast.error(msg);
              });
          },
        },
      });
    } catch (err) {
      const msg = formatHumanError(err, t, "projects.loadFailed").message;
      setDetailError(msg);
      toneToast.error(msg);
    } finally {
      setRemovingMemberId(null);
    }
  }

  return {
    updatingMeta,
    handleChangeProjectStatus,
    handleChangeProjectVisibility,
    handleRenameProject,
    newMemberUserId,
    setNewMemberUserId,
    newMemberRole,
    setNewMemberRole,
    addingMember,
    updatingMemberId,
    removingMemberId,
    handleAddMember,
    handleChangeMemberRole,
    handleRemoveMember,
    pendingDeleteProject,
    setPendingDeleteProject,
    deletingProject,
    handleDeleteProject,
    createOpen,
    setCreateOpen,
    creatingProject,
    createError,
    setCreateError,
    newName,
    setNewName,
    newSlug,
    setNewSlug,
    slugTouched,
    setSlugTouched,
    newVisibility,
    setNewVisibility,
    newBrief,
    setNewBrief,
    openCreateDialog,
    handleCreateProject,
  };
}

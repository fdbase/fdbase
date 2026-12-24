import { useMemo, useState, type Dispatch, type SetStateAction } from "react";

import { api } from "@/api";
import { toneToast } from "@/components/ui/toaster";
import type { useDataT } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import type { useI18n } from "@/lib/i18n";
import type { ContextPackResponse, ProjectItem, ProjectMemory, ProjectMemoryKind } from "@/types";

import {
  buildOrderedPackSections,
  computePackBudgetPercent,
  normalizeProjectTargetUri,
  type MemoryFilter,
} from "./project-utils";

interface UseProjectResourcesAndMemoryArgs {
  activeSpaceSlug: string;
  selectedProject: ProjectItem | null;
  memories: ProjectMemory[];
  setMemories: Dispatch<SetStateAction<ProjectMemory[]>>;
  setProjects: Dispatch<SetStateAction<ProjectItem[]>>;
  setDetailError: Dispatch<SetStateAction<string | null>>;
  packBudget: string;
  packQuery: string;
  packResult: ContextPackResponse | null;
  setPackResult: Dispatch<SetStateAction<ContextPackResponse | null>>;
  t: ReturnType<typeof useI18n>["t"];
  td: ReturnType<typeof useDataT>;
}

export function useProjectResourcesAndMemory({
  activeSpaceSlug,
  selectedProject,
  memories,
  setMemories,
  setProjects,
  setDetailError,
  packBudget,
  packQuery,
  packResult,
  setPackResult,
  t,
  td,
}: UseProjectResourcesAndMemoryArgs) {
  const [memoryFilter, setMemoryFilter] = useState<MemoryFilter>("all");
  const [memoryKindFilter, setMemoryKindFilter] = useState<string>("all");
  const [memorySearch, setMemorySearch] = useState("");
  const [actingMemoryId, setActingMemoryId] = useState<string | null>(null);

  const [proposeOpen, setProposeOpen] = useState(false);
  const [proposingMemory, setProposingMemory] = useState(false);
  const [proposeError, setProposeError] = useState<string | null>(null);
  const [memKind, setMemKind] = useState<ProjectMemoryKind>("decision");
  const [memTitle, setMemTitle] = useState("");
  const [memContent, setMemContent] = useState("");
  const [memSourceLinks, setMemSourceLinks] = useState("");
  const [memSupersedesId, setMemSupersedesId] = useState<string | null>(null);

  const [packOpen, setPackOpen] = useState(false);
  const [packing, setPacking] = useState(false);
  const [packError, setPackError] = useState<string | null>(null);

  const memoryById = useMemo(() => {
    const map = new Map<string, ProjectMemory>();
    for (const m of memories) map.set(m.id, m);
    return map;
  }, [memories]);

  const filteredMemories = useMemo(() => {
    const q = memorySearch.trim().toLowerCase();
    return memories.filter((m) => {
      if (memoryFilter === "stale") {
        if (!m.stale) return false;
      } else if (memoryFilter !== "all" && m.status !== memoryFilter) {
        return false;
      }
      if (memoryKindFilter !== "all" && m.kind !== memoryKindFilter) {
        return false;
      }
      if (q) {
        const hay = `${m.title}\n${m.content_md}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [memories, memoryFilter, memoryKindFilter, memorySearch]);

  const staleCount = useMemo(() => memories.filter((m) => m.stale).length, [memories]);
  const proposedCount = useMemo(
    () => memories.filter((m) => m.status === "proposed").length,
    [memories],
  );

  const selectedMemLinksSet = useMemo(
    () =>
      new Set(
        memSourceLinks
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean),
      ),
    [memSourceLinks],
  );

  const orderedPackSections = useMemo(() => buildOrderedPackSections(packResult), [packResult]);
  const budgetPercent = useMemo(() => computePackBudgetPercent(packResult), [packResult]);

  function openProposeMemoryDialog(reviseFrom?: ProjectMemory) {
    setProposeError(null);
    if (reviseFrom) {
      setMemSupersedesId(reviseFrom.id);
      setMemKind(reviseFrom.kind);
      setMemTitle(reviseFrom.title);
      setMemContent(reviseFrom.content_md);
      setMemSourceLinks((reviseFrom.source_links ?? []).join("\n"));
    } else {
      setMemSupersedesId(null);
      setMemKind("decision");
      setMemTitle("");
      setMemContent("");
      setMemSourceLinks("");
    }
    setProposeOpen(true);
  }

  function toggleMountedSourceInMemory(uri: string) {
    const lines = memSourceLinks
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.includes(uri)) {
      setMemSourceLinks(lines.filter((l) => l !== uri).join("\n"));
    } else {
      setMemSourceLinks([...lines, uri].join("\n"));
    }
  }

  async function handleProposeMemory() {
    if (!selectedProject || proposingMemory) return;
    const title = memTitle.trim();
    const content = memContent.trim();
    if (!title || !content) {
      setProposeError(t("projects.memoryDialog.requiredError"));
      return;
    }
    const rawLinks = memSourceLinks
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    const sourceLinks: string[] = [];
    for (const raw of rawLinks) {
      const norm = normalizeProjectTargetUri(raw, activeSpaceSlug);
      if (!norm) {
        setProposeError(td("projects.ext.uriHttpsOnlyError"));
        return;
      }
      sourceLinks.push(norm);
    }

    setProposingMemory(true);
    setProposeError(null);
    try {
      const created = await api.proposeProjectMemory(selectedProject.id, {
        kind: memKind,
        title,
        content_md: content,
        authority: "human",
        source_links: sourceLinks,
        ...(memSupersedesId ? { supersedes_id: memSupersedesId } : {}),
      });
      setMemories((prev) => [created, ...prev]);
      setProposeOpen(false);
      setMemSupersedesId(null);
      setMemTitle("");
      setMemContent("");
      setMemSourceLinks("");
      toneToast.success(t("projects.memoryProposedToast"));
    } catch (err) {
      setProposeError(formatHumanError(err, t, "projects.loadFailed").message);
    } finally {
      setProposingMemory(false);
    }
  }

  async function handleApproveMemory(memoryId: string) {
    if (!selectedProject || actingMemoryId) return;
    setActingMemoryId(memoryId);
    setDetailError(null);
    try {
      const updated = await api.approveProjectMemory(selectedProject.id, memoryId);
      setMemories((prev) =>
        prev.map((m) => {
          if (m.id === memoryId) return { ...m, ...updated, status: updated.status || "active" };
          if (updated.supersedes_id && m.id === updated.supersedes_id) {
            return { ...m, status: "superseded" };
          }
          return m;
        }),
      );
      setProjects((prev) =>
        prev.map((p) =>
          p.id === selectedProject.id ? { ...p, memory_version: (p.memory_version ?? 0) + 1 } : p,
        ),
      );
      setPackResult(null);
      toneToast.success(t("projects.memoryApprovedToast"));
    } catch (err) {
      const msg = formatHumanError(err, t, "projects.loadFailed").message;
      setDetailError(msg);
      toneToast.error(msg);
    } finally {
      setActingMemoryId(null);
    }
  }

  async function handleRejectMemory(memoryId: string) {
    if (!selectedProject || actingMemoryId) return;
    setActingMemoryId(memoryId);
    setDetailError(null);
    try {
      const updated = await api.rejectProjectMemory(selectedProject.id, memoryId);
      setMemories((prev) =>
        prev.map((m) =>
          m.id === memoryId ? { ...m, ...updated, status: updated.status || "rejected" } : m,
        ),
      );
      toneToast.success(t("projects.memoryRejectedToast"));
    } catch (err) {
      const msg = formatHumanError(err, t, "projects.loadFailed").message;
      setDetailError(msg);
      toneToast.error(msg);
    } finally {
      setActingMemoryId(null);
    }
  }

  async function handleArchiveMemory(memoryId: string) {
    if (!selectedProject || actingMemoryId) return;
    setActingMemoryId(memoryId);
    setDetailError(null);
    try {
      const updated = await api.archiveProjectMemory(selectedProject.id, memoryId);
      setMemories((prev) =>
        prev.map((m) =>
          m.id === memoryId ? { ...m, ...updated, status: updated.status || "archived" } : m,
        ),
      );
      setPackResult(null);
      toneToast.success(td("projects.ext.memoryArchivedToast"));
    } catch (err) {
      const msg = formatHumanError(err, t, "projects.loadFailed").message;
      setDetailError(msg);
      toneToast.error(msg);
    } finally {
      setActingMemoryId(null);
    }
  }

  async function handleRunContextPack(overrideQuery?: string) {
    if (!selectedProject || packing) return;
    setPacking(true);
    setPackError(null);
    const parsedBudget = Math.max(512, Number.parseInt(packBudget, 10) || 32000);
    try {
      const res = await api.packProjectContext(selectedProject.id, {
        query: (overrideQuery ?? packQuery).trim(),
        budget_tokens: parsedBudget,
      });
      setPackResult(res);
    } catch (err) {
      setPackError(formatHumanError(err, t, "projects.loadFailed").message);
    } finally {
      setPacking(false);
    }
  }

  function openPackDrawer() {
    setPackOpen(true);
    setPackError(null);
    void handleRunContextPack();
  }

  return {
    memoryFilter,
    setMemoryFilter,
    memoryKindFilter,
    setMemoryKindFilter,
    memorySearch,
    setMemorySearch,
    actingMemoryId,
    memoryById,
    filteredMemories,
    staleCount,
    proposedCount,
    proposeOpen,
    setProposeOpen,
    proposingMemory,
    proposeError,
    setProposeError,
    memKind,
    setMemKind,
    memTitle,
    setMemTitle,
    memContent,
    setMemContent,
    memSourceLinks,
    setMemSourceLinks,
    memSupersedesId,
    selectedMemLinksSet,
    openProposeMemoryDialog,
    toggleMountedSourceInMemory,
    handleProposeMemory,
    handleApproveMemory,
    handleRejectMemory,
    handleArchiveMemory,
    packOpen,
    setPackOpen,
    packing,
    packError,
    orderedPackSections,
    budgetPercent,
    handleRunContextPack,
    openPackDrawer,
  };
}

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import { toneToast } from "@/components/ui/toaster";
import { apiData, type OrgUserSummary } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import type { useI18n } from "@/lib/i18n";
import { buildFdbUri, formatFdbUriLabel, type FdbNavigateHandler } from "@/lib/navigation";
import { isImeComposing } from "@/lib/tone-runtime";
import type {
  ContextPackResponse,
  ProjectItem,
  ProjectLink,
  ProjectMember,
  ProjectMemory,
  SpaceSummary,
} from "@/types";

import {
  listSpaceFilesRecursive,
  type InlineSourcePreviewState,
  type PendingProjectLeaveAction,
  type PickableSource,
  type ProjectDetailTab,
  type StatusFilter,
} from "./project-utils";

interface UseProjectsWorkspaceArgs {
  spaces: SpaceSummary[];
  selectedSpaceSlug: string;
  onNavigateUri?: FdbNavigateHandler;
  initialTargetId?: string;
  onInitialTargetHandled?: () => void;
  onSelectedProjectChange?: (projectId: string | null) => void;
  t: ReturnType<typeof useI18n>["t"];
}

export function useProjectsWorkspace({
  spaces,
  selectedSpaceSlug,
  onNavigateUri,
  initialTargetId,
  onInitialTargetHandled,
  onSelectedProjectChange,
  t,
}: UseProjectsWorkspaceArgs) {
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  const activeSpaceSlug = selectedSpaceSlug || spaces[0]?.slug || "org-all";

  const [projects, setProjects] = useState<ProjectItem[]>([]);
  const [projectSearch, setProjectSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [loadedSpaceKey, setLoadedSpaceKey] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(initialTargetId ?? null);

  const [detailTab, setDetailTab] = useState<ProjectDetailTab>("overview");
  const [briefDraft, setBriefDraft] = useState("");
  const [briefMode, setBriefMode] = useState<"preview" | "edit">("preview");
  const [savingBrief, setSavingBrief] = useState(false);
  const [links, setLinks] = useState<ProjectLink[]>([]);
  const [memories, setMemories] = useState<ProjectMemory[]>([]);
  const [members, setMembers] = useState<ProjectMember[]>([]);
  const [orgUsers, setOrgUsers] = useState<OrgUserSummary[]>([]);
  const [orgUsersUnavailable, setOrgUsersUnavailable] = useState(false);
  const [loadedDetailId, setLoadedDetailId] = useState<string | null>(null);
  const [detailTick, setDetailTick] = useState(0);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [sourceCandidatesState, setSourceCandidatesState] = useState<{
    key: string;
    items: PickableSource[];
  }>({ key: "", items: [] });
  const sourceCandidates = useMemo(
    () =>
      sourceCandidatesState.key.startsWith(`${activeSpaceSlug}:`)
        ? sourceCandidatesState.items
        : [],
    [activeSpaceSlug, sourceCandidatesState],
  );

  const [editingLink, setEditingLink] = useState<ProjectLink | null>(null);
  const [previewState, setPreviewState] = useState<InlineSourcePreviewState | null>(null);
  const [packQuery, setPackQuery] = useState("");
  const [packBudget, setPackBudget] = useState("32000");
  const [packResult, setPackResult] = useState<ContextPackResponse | null>(null);

  const [pendingLeaveAction, setPendingLeaveAction] = useState<PendingProjectLeaveAction | null>(
    null,
  );
  const [isDesktopMd, setIsDesktopMd] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(min-width: 768px)").matches : true,
  );
  const [mobileDetailOpen, setMobileDetailOpen] = useState(() => Boolean(initialTargetId));

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(min-width: 768px)");
    const onChange = (e: MediaQueryListEvent) => setIsDesktopMd(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const loadingList = loadedSpaceKey !== `${activeSpaceSlug}:${refreshTick}`;
  const loadingDetail = Boolean(selectedId) && loadedDetailId !== `${selectedId}:${detailTick}`;

  const loadProjects = useCallback(() => {
    setError(null);
    setRefreshTick((tick) => tick + 1);
  }, []);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const key = `${activeSpaceSlug}:${refreshTick}`;
    api
      .listProjects(activeSpaceSlug, { signal: controller.signal })
      .then((list) => {
        if (!active) return;
        setProjects(list);
        setError(null);
        setSelectedId((prev) => {
          if (initialTargetId) {
            const matched = list.find(
              (p) => p.id === initialTargetId || p.slug === initialTargetId,
            );
            if (matched) {
              onInitialTargetHandled?.();
              return matched.id;
            }
          }
          if (prev && list.some((p) => p.id === prev)) return prev;
          const firstActive = list.find((p) => p.status !== "archived");
          return firstActive?.id ?? list[0]?.id ?? null;
        });
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setError(formatHumanError(err, tRef.current, "projects.loadFailed").message);
        setProjects([]);
      })
      .finally(() => {
        if (active) setLoadedSpaceKey(key);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [activeSpaceSlug, initialTargetId, onInitialTargetHandled, refreshTick]);

  useEffect(() => {
    if (!loadedSpaceKey || !loadedSpaceKey.startsWith(`${activeSpaceSlug}:`)) return;
    onSelectedProjectChange?.(selectedId);
  }, [activeSpaceSlug, loadedSpaceKey, onSelectedProjectChange, selectedId]);

  useEffect(() => {
    if (!activeSpaceSlug) return;
    const key = `${activeSpaceSlug}:${refreshTick}`;
    if (sourceCandidatesState.key === key) return;
    let active = true;
    const controller = new AbortController();
    Promise.all([
      listSpaceFilesRecursive(activeSpaceSlug, controller.signal),
      api.listTables(activeSpaceSlug, { signal: controller.signal }).catch(() => []),
      api.listMeetings(activeSpaceSlug, { signal: controller.signal }).catch(() => []),
    ]).then(([fileList, tableList, meetingList]) => {
      if (!active) return;
      const list: PickableSource[] = [];
      for (const f of fileList) {
        list.push({
          uri: buildFdbUri({ spaceSlug: activeSpaceSlug, kind: "file", target: f.rel_path }),
          title: f.rel_path || f.name,
          kind: "file",
        });
      }
      for (const tb of tableList) {
        list.push({
          uri: buildFdbUri({ spaceSlug: activeSpaceSlug, kind: "table", target: tb.id }),
          title: tb.name,
          kind: "table",
        });
      }
      for (const mt of meetingList) {
        list.push({
          uri: buildFdbUri({ spaceSlug: activeSpaceSlug, kind: "meeting", target: mt.id }),
          title: mt.title,
          kind: "meeting",
        });
      }
      setSourceCandidatesState({ key, items: list });
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [activeSpaceSlug, refreshTick, sourceCandidatesState.key]);

  const sourceTitleByUri = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of sourceCandidates) map.set(item.uri, item.title);
    return map;
  }, [sourceCandidates]);

  const resolveUriDisplayLabel = useCallback(
    (uri: string, resolvedTitle?: string) => {
      if (resolvedTitle?.trim()) return resolvedTitle.trim();
      const fromCandidates = sourceTitleByUri.get(uri);
      if (fromCandidates) return fromCandidates;
      return uri.startsWith("fdb://") ? formatFdbUriLabel(uri) : uri;
    },
    [sourceTitleByUri],
  );

  const filteredProjects = useMemo(() => {
    const q = projectSearch.trim().toLowerCase();
    return projects.filter((p) => {
      if (statusFilter !== "all" && p.status !== statusFilter) return false;
      if (!q) return true;
      return p.name.toLowerCase().includes(q) || p.slug.toLowerCase().includes(q);
    });
  }, [projectSearch, projects, statusFilter]);

  const selectedProject = useMemo(
    () => projects.find((p) => p.id === selectedId) ?? null,
    [projects, selectedId],
  );

  const loadProjectDetail = useCallback(() => {
    setDetailTick((tick) => tick + 1);
  }, []);

  useEffect(() => {
    let active = true;
    apiData
      .listOrgUsers()
      .then((list) => {
        if (active) {
          setOrgUsers(list);
          setOrgUsersUnavailable(false);
        }
      })
      .catch(() => {
        if (active) setOrgUsersUnavailable(true);
      });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!selectedId) return;
    let active = true;
    const controller = new AbortController();
    const key = `${selectedId}:${detailTick}`;
    Promise.all([
      api.getProject(selectedId, { signal: controller.signal }),
      api.listProjectLinks(selectedId, { signal: controller.signal }),
      api.listProjectMemories(selectedId, { signal: controller.signal }),
      api.listProjectMembers(selectedId, { signal: controller.signal }).catch(() => []),
    ])
      .then(([detail, linkList, memList, memberList]) => {
        if (!active) return;
        setDetailError(null);
        if (detail) {
          setBriefDraft(detail.brief_md ?? "");
          setBriefMode(detail.brief_md?.trim() ? "preview" : "edit");
          setProjects((prev) => prev.map((p) => (p.id === detail.id ? { ...p, ...detail } : p)));
          const policyBudget =
            typeof detail.context_policy?.budget_tokens === "number" &&
            detail.context_policy.budget_tokens >= 512
              ? String(detail.context_policy.budget_tokens)
              : "32000";
          setPackBudget(policyBudget);
        }
        setLinks(linkList);
        setMemories(memList);
        setMembers(memberList);
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setDetailError(formatHumanError(err, tRef.current, "projects.loadFailed").message);
      })
      .finally(() => {
        if (active) setLoadedDetailId(key);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [selectedId, detailTick]);

  const briefDirty = Boolean(selectedProject && briefDraft !== (selectedProject.brief_md ?? ""));

  const handleSaveBrief = useCallback(async () => {
    if (!selectedProject || savingBrief) return;
    setSavingBrief(true);
    setDetailError(null);
    try {
      const updated = await api.updateProject(selectedProject.id, { brief_md: briefDraft });
      setProjects((prev) => prev.map((p) => (p.id === updated.id ? { ...p, ...updated } : p)));
      setPackResult(null);
      setBriefMode("preview");
      toneToast.success(t("projects.briefSaved"));
    } catch (err) {
      const msg = formatHumanError(err, t, "projects.briefSaveFailed").message;
      setDetailError(msg);
      toneToast.error(msg);
    } finally {
      setSavingBrief(false);
    }
  }, [briefDraft, savingBrief, selectedProject, t]);

  useEffect(() => {
    if (detailTab !== "overview" || briefMode !== "edit") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e)) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (briefDirty && !savingBrief) void handleSaveBrief();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [briefDirty, briefMode, detailTab, handleSaveBrief, savingBrief]);

  function commitSelectProject(proj: ProjectItem) {
    setSelectedId(proj.id);
    setMobileDetailOpen(true);
    setBriefDraft(proj.brief_md ?? "");
    setBriefMode(proj.brief_md?.trim() ? "preview" : "edit");
    setDetailError(null);
    setLinks([]);
    setMemories([]);
    setMembers([]);
    setPackResult(null);
    setPackQuery("");
    setPreviewState(null);
    setEditingLink(null);
  }

  function handleSelectProject(proj: ProjectItem) {
    if (proj.id === selectedId) {
      setMobileDetailOpen(true);
      return;
    }
    if (selectedProject && briefDraft !== (selectedProject.brief_md ?? "")) {
      setPendingLeaveAction({ kind: "switch", project: proj });
      return;
    }
    commitSelectProject(proj);
  }

  function commitOpenInHub(optionalPrompt?: string) {
    if (!selectedProject || !onNavigateUri) return;
    const qs = new URLSearchParams({ project: selectedProject.id });
    if (optionalPrompt?.trim()) qs.set("prompt", optionalPrompt.trim());
    const hubUri = `fdb://${encodeURIComponent(activeSpaceSlug)}/conversation?${qs.toString()}`;
    onNavigateUri(hubUri);
  }

  function handleOpenInHub(optionalPrompt?: string) {
    if (!selectedProject || !onNavigateUri) return;
    if (briefDirty) {
      setPendingLeaveAction({ kind: "openHub", prompt: optionalPrompt });
      return;
    }
    commitOpenInHub(optionalPrompt);
  }

  return {
    activeSpaceSlug,
    isDesktopMd,
    mobileDetailOpen,
    setMobileDetailOpen,
    projects,
    setProjects,
    projectSearch,
    setProjectSearch,
    statusFilter,
    setStatusFilter,
    loadingList,
    error,
    setError,
    loadProjects,
    selectedId,
    setSelectedId,
    selectedProject,
    filteredProjects,
    detailTab,
    setDetailTab,
    briefDraft,
    setBriefDraft,
    briefMode,
    setBriefMode,
    briefDirty,
    savingBrief,
    handleSaveBrief,
    links,
    setLinks,
    memories,
    setMemories,
    members,
    setMembers,
    orgUsers,
    orgUsersUnavailable,
    loadingDetail,
    detailError,
    setDetailError,
    loadProjectDetail,
    sourceCandidates,
    resolveUriDisplayLabel,
    editingLink,
    setEditingLink,
    previewState,
    setPreviewState,
    packQuery,
    setPackQuery,
    packBudget,
    setPackBudget,
    packResult,
    setPackResult,
    pendingLeaveAction,
    setPendingLeaveAction,
    commitSelectProject,
    handleSelectProject,
    commitOpenInHub,
    handleOpenInHub,
  };
}

import {
  Check,
  Eye,
  FileText,
  FolderGit2,
  Layers,
  Link2,
  Lock,
  MessageSquarePlus,
  Mic,
  Pin,
  Plus,
  RefreshCw,
  Save,
  Search,
  Table2,
  Trash2,
  Unlink,
  UserMinus,
  Users,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import { ToneDiffViewer } from "@/components/tone/diff-viewer";
import { TonePageHeader } from "@/components/tone/page-header";
import { ToneSourcesBar, type ToneCitationSource } from "@/components/tone/sources-bar";
import { ToneSplitPane } from "@/components/tone/split-pane";
import { ToneAccordion, type ToneAccordionItem } from "@/components/ui/accordion";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge, type ToneBadgeTone } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDescriptions, type ToneDescriptionItem } from "@/components/ui/descriptions";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInlineEdit } from "@/components/ui/inline-edit";
import { ToneInput } from "@/components/ui/input";
import { ToneInputGroup, ToneInputGroupAddon } from "@/components/ui/input-group";
import { ToneLabel } from "@/components/ui/label";
import { ToneListCell, ToneListGroup } from "@/components/ui/list-cell";
import { TonePopover, TonePopoverBody } from "@/components/ui/popover";
import { ToneProgressRing } from "@/components/ui/progress-ring";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSeparator } from "@/components/ui/separator";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneSwitch } from "@/components/ui/switch";
import { ToneTabs, type ToneTabItem } from "@/components/ui/tabs";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import { apiData, type OrgUserSummary, type ProjectMemberItem, useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import { SafeMarkdown } from "@/lib/markdown";
import { type FdbNavigateHandler, buildFdbUri, formatFdbUriLabel } from "@/lib/navigation";
import { shouldIgnoreEnterForIME } from "@/lib/tables-ux";
import { isImeComposing } from "@/lib/tone-runtime";
import type {
  ContextAuthority,
  ContextFreshness,
  ContextPackResponse,
  ProjectItem,
  ProjectLink,
  ProjectMemory,
  ProjectMemoryKind,
  ProjectVisibility,
  SpaceSummary,
} from "@/types";

interface ProjectsViewProps {
  spaces: SpaceSummary[];
  selectedSpaceSlug: string;
  onSelectSpace: (slug: string) => void;
  onNavigateUri?: FdbNavigateHandler;
  initialTargetId?: string;
}

type ProjectDetailTab = "overview" | "sources" | "memory";
type MemoryFilter = "all" | "proposed" | "active" | "stale" | "rejected";

interface PickableSource {
  uri: string;
  title: string;
  kind: "file" | "table" | "meeting";
}

const CANONICAL_PACK_SECTIONS = [
  "brief",
  "decisions",
  "constraints",
  "glossary",
  "sources",
  "sessions",
  "tasks",
] as const;

const MEMORY_KINDS: ReadonlyArray<ProjectMemoryKind> = [
  "decision",
  "constraint",
  "fact",
  "glossary",
  "stakeholder",
  "lesson",
  "open_question",
];

function memoryStatusTone(status: string): ToneBadgeTone {
  if (status === "active") return "success";
  if (status === "proposed") return "warning";
  if (status === "rejected") return "destructive";
  return "neutral";
}

function freshnessTone(freshness?: ContextFreshness): ToneBadgeTone {
  if (freshness === "fresh") return "success";
  if (freshness === "stale") return "destructive";
  return "neutral";
}

function authorityTone(authority?: ContextAuthority): ToneBadgeTone {
  if (authority === "human") return "info";
  if (authority === "agent") return "ai";
  return "neutral";
}

function getMemoryKindKey(kind: string): TranslationKey | null {
  switch (kind) {
    case "decision":
      return "projects.memoryKind.decision";
    case "constraint":
      return "projects.memoryKind.constraint";
    case "fact":
      return "projects.memoryKind.fact";
    case "glossary":
      return "projects.memoryKind.glossary";
    case "stakeholder":
      return "projects.memoryKind.stakeholder";
    case "lesson":
      return "projects.memoryKind.lesson";
    case "open_question":
      return "projects.memoryKind.open_question";
    default:
      return null;
  }
}

function getMemoryStatusKey(status: string): TranslationKey | null {
  switch (status) {
    case "proposed":
      return "projects.memoryStatus.proposed";
    case "active":
      return "projects.memoryStatus.active";
    case "superseded":
      return "projects.memoryStatus.superseded";
    case "rejected":
      return "projects.memoryStatus.rejected";
    case "archived":
      return "projects.memoryStatus.archived";
    default:
      return null;
  }
}

function getSectionLabelKey(name: string): TranslationKey | null {
  switch (name) {
    case "brief":
      return "projects.pack.section.brief";
    case "decisions":
      return "projects.pack.section.decisions";
    case "constraints":
      return "projects.pack.section.constraints";
    case "glossary":
      return "projects.pack.section.glossary";
    case "sources":
      return "projects.pack.section.sources";
    case "sessions":
      return "projects.pack.section.sessions";
    case "tasks":
      return "projects.pack.section.tasks";
    default:
      return null;
  }
}

export function ProjectsView({
  spaces,
  selectedSpaceSlug,
  onSelectSpace,
  onNavigateUri,
  initialTargetId,
}: ProjectsViewProps) {
  const { toneLocale, t } = useI18n();
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);
  const appliedInitialTargetRef = useRef<string | undefined>(undefined);
  const loadedSourcesSpaceRef = useRef<string | null>(null);
  const td = useDataT();
  const activeSpaceSlug = selectedSpaceSlug || spaces[0]?.slug || "org-all";

  const [projects, setProjects] = useState<ProjectItem[]>([]);
  const [projectSearch, setProjectSearch] = useState("");
  const [loadedSpaceKey, setLoadedSpaceKey] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(initialTargetId ?? null);

  // Selected project detail state
  const [detailTab, setDetailTab] = useState<ProjectDetailTab>("overview");
  const [briefDraft, setBriefDraft] = useState("");
  const [briefMode, setBriefMode] = useState<"preview" | "edit">("preview");
  const [savingBrief, setSavingBrief] = useState(false);
  const [links, setLinks] = useState<ProjectLink[]>([]);
  const [memories, setMemories] = useState<ProjectMemory[]>([]);
  const [members, setMembers] = useState<ProjectMemberItem[]>([]);
  const [orgUsers, setOrgUsers] = useState<OrgUserSummary[]>([]);
  const [newMemberUserId, setNewMemberUserId] = useState("");
  const [newMemberRole, setNewMemberRole] = useState("editor");
  const [addingMember, setAddingMember] = useState(false);
  const [removingMemberId, setRemovingMemberId] = useState<string | null>(null);
  const [loadedDetailId, setLoadedDetailId] = useState<string | null>(null);
  const [detailTick, setDetailTick] = useState(0);
  const [detailError, setDetailError] = useState<string | null>(null);

  // Searchable source picker state
  const [sourceCandidatesState, setSourceCandidatesState] = useState<{
    spaceSlug: string;
    items: PickableSource[];
  }>({ spaceSlug: "", items: [] });
  const sourceCandidates = useMemo(
    () => (sourceCandidatesState.spaceSlug === activeSpaceSlug ? sourceCandidatesState.items : []),
    [activeSpaceSlug, sourceCandidatesState],
  );
  const [sourcePickerOpen, setSourcePickerOpen] = useState(false);
  const [sourcePickerQuery, setSourcePickerQuery] = useState("");
  const [newLinkUri, setNewLinkUri] = useState("");
  const [newLinkNote, setNewLinkNote] = useState("");
  const [newLinkPinned, setNewLinkPinned] = useState(false);
  const [addingLink, setAddingLink] = useState(false);
  const [removingLinkId, setRemovingLinkId] = useState<string | null>(null);

  // Memory review state
  const [memoryFilter, setMemoryFilter] = useState<MemoryFilter>("all");
  const [actingMemoryId, setActingMemoryId] = useState<string | null>(null);

  // Delete project confirmation
  const [pendingDeleteProject, setPendingDeleteProject] = useState<ProjectItem | null>(null);
  const [deletingProject, setDeletingProject] = useState(false);

  // Create project dialog state
  const [createOpen, setCreateOpen] = useState(false);
  const [creatingProject, setCreatingProject] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [newSlug, setNewSlug] = useState("");
  const [newName, setNewName] = useState("");
  const [newVisibility, setNewVisibility] = useState<ProjectVisibility>("space");
  const [newBrief, setNewBrief] = useState("");

  // Propose memory dialog state
  const [proposeOpen, setProposeOpen] = useState(false);
  const [proposingMemory, setProposingMemory] = useState(false);
  const [proposeError, setProposeError] = useState<string | null>(null);
  const [memKind, setMemKind] = useState<ProjectMemoryKind>("decision");
  const [memTitle, setMemTitle] = useState("");
  const [memContent, setMemContent] = useState("");
  const [memSourceLinks, setMemSourceLinks] = useState("");

  // Context Pack preview sheet
  const [packOpen, setPackOpen] = useState(false);
  const [packQuery, setPackQuery] = useState("");
  const [packBudget, setPackBudget] = useState("32000");
  const [packing, setPacking] = useState(false);
  const [packError, setPackError] = useState<string | null>(null);
  const [packResult, setPackResult] = useState<ContextPackResponse | null>(null);
  const [isDesktopLg, setIsDesktopLg] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(min-width: 1024px)").matches : true,
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(min-width: 1024px)");
    const onChange = (e: MediaQueryListEvent) => setIsDesktopLg(e.matches);
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);

  const spaceOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () =>
      spaces.map((sp) => ({
        value: sp.slug,
        label: sp.name,
        description: sp.slug,
      })),
    [spaces],
  );

  const visibilityOptions = useMemo<ReadonlyArray<ToneSegmentedOption<ProjectVisibility>>>(
    () => [
      { value: "space", label: t("projects.visibility.space") },
      { value: "private", label: t("projects.visibility.private") },
    ],
    [t],
  );

  const memoryKindOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () =>
      MEMORY_KINDS.map((k) => {
        const key = getMemoryKindKey(k);
        return { value: k, label: key ? t(key) : k };
      }),
    [t],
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
          if (
            initialTargetId &&
            appliedInitialTargetRef.current !== initialTargetId &&
            list.some((p) => p.id === initialTargetId || p.slug === initialTargetId)
          ) {
            const matched = list.find(
              (p) => p.id === initialTargetId || p.slug === initialTargetId,
            );
            if (matched) {
              appliedInitialTargetRef.current = initialTargetId;
              return matched.id;
            }
          }
          if (prev && list.some((p) => p.id === prev)) return prev;
          return list[0]?.id ?? null;
        });
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setError(err instanceof Error ? err.message : tRef.current("projects.loadFailed"));
        setProjects([]);
      })
      .finally(() => {
        if (active) setLoadedSpaceKey(key);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [activeSpaceSlug, initialTargetId, refreshTick]);

  // Lazy-load pickable vault files, tables, and meetings ONLY when Sources tab is open
  useEffect(() => {
    if (detailTab !== "sources" || !activeSpaceSlug) return;
    if (loadedSourcesSpaceRef.current === activeSpaceSlug) return;
    let active = true;
    const controller = new AbortController();
    Promise.all([
      api
        .listSpaceFiles(activeSpaceSlug, "", { signal: controller.signal })
        .catch(() => ({ items: [] })),
      api.listTables(activeSpaceSlug, { signal: controller.signal }).catch(() => []),
      api.listMeetings(activeSpaceSlug, { signal: controller.signal }).catch(() => []),
    ]).then(([filesRes, tableList, meetingList]) => {
      if (!active) return;
      const list: PickableSource[] = [];
      for (const f of filesRes.items ?? []) {
        if (f.is_dir) continue;
        list.push({
          uri: buildFdbUri({ spaceSlug: activeSpaceSlug, kind: "file", target: f.rel_path }),
          title: f.name,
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
      loadedSourcesSpaceRef.current = activeSpaceSlug;
      setSourceCandidatesState({ spaceSlug: activeSpaceSlug, items: list });
    });
    return () => {
      active = false;
      controller.abort();
    };
  }, [activeSpaceSlug, detailTab]);

  const filteredProjects = useMemo(() => {
    const q = projectSearch.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) => p.name.toLowerCase().includes(q) || p.slug.toLowerCase().includes(q),
    );
  }, [projectSearch, projects]);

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
        if (active) setOrgUsers(list);
      })
      .catch(() => {});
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
      api.listProjectMemories(selectedId),
      apiData.listProjectMembers(selectedId).catch(() => []),
    ])
      .then(([detail, linkList, memList, memberList]) => {
        if (!active) return;
        setDetailError(null);
        if (detail) {
          setBriefDraft(detail.brief_md ?? "");
          setBriefMode(detail.brief_md?.trim() ? "preview" : "edit");
          setProjects((prev) => prev.map((p) => (p.id === detail.id ? { ...p, ...detail } : p)));
        }
        setLinks(linkList);
        setMemories(memList);
        setMembers(memberList);
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setDetailError(err instanceof Error ? err.message : tRef.current("projects.loadFailed"));
      })
      .finally(() => {
        if (active) setLoadedDetailId(key);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [selectedId, detailTick]);

  const [pendingLeaveAction, setPendingLeaveAction] = useState<
    { kind: "switch"; project: ProjectItem } | { kind: "openHub" } | null
  >(null);

  function commitSelectProject(proj: ProjectItem) {
    setSelectedId(proj.id);
    setBriefDraft(proj.brief_md ?? "");
    setBriefMode(proj.brief_md?.trim() ? "preview" : "edit");
    setPackResult(null);
  }

  function handleSelectProject(proj: ProjectItem) {
    if (proj.id === selectedId) return;
    if (selectedProject && briefDraft !== (selectedProject.brief_md ?? "")) {
      setPendingLeaveAction({ kind: "switch", project: proj });
      return;
    }
    commitSelectProject(proj);
  }

  const memoryById = useMemo(() => {
    const map = new Map<string, ProjectMemory>();
    for (const m of memories) map.set(m.id, m);
    return map;
  }, [memories]);

  const filteredMemories = useMemo(() => {
    if (memoryFilter === "all") return memories;
    if (memoryFilter === "stale") return memories.filter((m) => m.stale);
    return memories.filter((m) => m.status === memoryFilter);
  }, [memories, memoryFilter]);

  const staleCount = useMemo(() => memories.filter((m) => m.stale).length, [memories]);
  const proposedCount = useMemo(
    () => memories.filter((m) => m.status === "proposed").length,
    [memories],
  );

  const detailTabItems = useMemo<ReadonlyArray<ToneTabItem<ProjectDetailTab>>>(
    () => [
      { value: "overview", label: td("projects.ext.tabOverview") },
      {
        value: "sources",
        label: td("projects.ext.tabSources"),
        badge: links.length > 0 ? links.length : undefined,
      },
      {
        value: "memory",
        label: td("projects.ext.tabMemory"),
        badge: memories.length > 0 ? memories.length : undefined,
      },
    ],
    [links.length, memories.length, td],
  );

  const filteredSourceCandidates = useMemo(() => {
    const existingUris = new Set(links.map((l) => l.target_uri));
    const q = sourcePickerQuery.trim().toLowerCase();
    const available = sourceCandidates.filter((c) => !existingUris.has(c.uri));
    if (!q) return available.slice(0, 6);
    return available
      .filter((c) => c.title.toLowerCase().includes(q) || c.uri.toLowerCase().includes(q))
      .slice(0, 8);
  }, [links, sourceCandidates, sourcePickerQuery]);

  async function handleCreateProject() {
    const slug = newSlug.trim();
    const name = newName.trim();
    if (!slug || !name) {
      setCreateError(t("projects.dialog.requiredError"));
      return;
    }
    setCreatingProject(true);
    setCreateError(null);
    try {
      const created = await api.createProject(activeSpaceSlug, {
        slug,
        name,
        visibility: newVisibility,
        brief_md: newBrief.trim(),
      });
      setProjects((prev) => [created, ...prev]);
      setSelectedId(created.id);
      setBriefDraft(created.brief_md ?? "");
      setCreateOpen(false);
      setNewSlug("");
      setNewName("");
      setNewBrief("");
      setNewVisibility("space");
      toneToast.success(t("projects.dialog.createdToast", { name: created.name }));
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : t("projects.loadFailed"));
    } finally {
      setCreatingProject(false);
    }
  }

  async function handleDeleteProject() {
    if (!pendingDeleteProject || deletingProject) return;
    const target = pendingDeleteProject;
    setDeletingProject(true);
    setError(null);
    try {
      await apiData.deleteProject(target.id);
      setProjects((prev) => {
        const next = prev.filter((p) => p.id !== target.id);
        if (selectedId === target.id) {
          setSelectedId(next[0]?.id ?? null);
        }
        return next;
      });
      setPendingDeleteProject(null);
      toneToast.success(td("projects.ext.projectDeletedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("projects.loadFailed"));
    } finally {
      setDeletingProject(false);
    }
  }

  async function handleAddMember() {
    if (!selectedProject || !newMemberUserId || addingMember) return;
    setAddingMember(true);
    setError(null);
    try {
      const added = await apiData.addProjectMember(selectedProject.id, {
        user_id: newMemberUserId,
        role: newMemberRole,
      });
      setMembers((prev) => {
        const filtered = prev.filter((m) => m.user_id !== added.user_id);
        return [...filtered, added];
      });
      setNewMemberUserId("");
      toneToast.success(td("projects.ext.memberAddedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("projects.loadFailed"));
    } finally {
      setAddingMember(false);
    }
  }

  async function handleRemoveMember(member: ProjectMemberItem) {
    if (!selectedProject || removingMemberId) return;
    const projectId = selectedProject.id;
    setRemovingMemberId(member.user_id);
    setError(null);
    try {
      await apiData.removeProjectMember(projectId, member.user_id);
      setMembers((prev) => prev.filter((m) => m.user_id !== member.user_id));
      toneToast.success(td("projects.ext.memberRemovedToast"), {
        action: {
          label: t("common.undo"),
          onClick: () => {
            void apiData
              .addProjectMember(projectId, { user_id: member.user_id, role: member.role })
              .then((restored) => {
                setMembers((prev) => [
                  ...prev.filter((m) => m.user_id !== restored.user_id),
                  restored,
                ]);
              })
              .catch((err: unknown) => {
                setError(err instanceof Error ? err.message : t("projects.loadFailed"));
              });
          },
        },
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : t("projects.loadFailed"));
    } finally {
      setRemovingMemberId(null);
    }
  }

  async function handleRenameProject(nextName: string) {
    if (!selectedProject) return;
    const trimmed = nextName.trim();
    if (!trimmed || trimmed === selectedProject.name) return;
    const updated = await api.updateProject(selectedProject.id, { name: trimmed });
    setProjects((prev) =>
      prev.map((p) =>
        p.id === updated.id ? { ...p, ...updated, name: updated.name || trimmed } : p,
      ),
    );
    toneToast.success(t("projects.renamedToast"));
  }

  function handleOpenCitationUrl(url?: string) {
    if (!url) return;
    if (url.startsWith("fdb://") && onNavigateUri) {
      onNavigateUri(url);
    } else if (/^https?:\/\//i.test(url)) {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  }

  const briefDirty = Boolean(selectedProject && briefDraft !== (selectedProject.brief_md ?? ""));

  const handleSaveBrief = useCallback(async () => {
    if (!selectedProject || savingBrief) return;
    setSavingBrief(true);
    setError(null);
    try {
      const updated = await api.updateProject(selectedProject.id, {
        brief_md: briefDraft,
      });
      setProjects((prev) => prev.map((p) => (p.id === updated.id ? { ...p, ...updated } : p)));
      setBriefMode("preview");
      toneToast.success(t("projects.briefSaved"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("projects.briefSaveFailed"));
    } finally {
      setSavingBrief(false);
    }
  }, [briefDraft, savingBrief, selectedProject, t]);

  useEffect(() => {
    if (detailTab !== "overview" || briefMode !== "edit") return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (briefDirty && !savingBrief) {
          void handleSaveBrief();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [briefDirty, briefMode, detailTab, handleSaveBrief, savingBrief]);

  async function handleAddLink(overrideUri?: string) {
    if (!selectedProject || addingLink) return;
    const uri = (overrideUri ?? newLinkUri).trim() || sourcePickerQuery.trim();
    if (
      !uri ||
      (!uri.startsWith("fdb://") && !uri.startsWith("https://") && !uri.startsWith("http://"))
    ) {
      setError(t("projects.linkRequiredError"));
      return;
    }
    setAddingLink(true);
    setError(null);
    try {
      const created = await api.addProjectLink(selectedProject.id, {
        target_uri: uri,
        relation: "reference",
        pinned: newLinkPinned,
        note: newLinkNote.trim() || undefined,
      });
      setLinks((prev) => [...prev, created]);
      setNewLinkUri("");
      setSourcePickerQuery("");
      setNewLinkNote("");
      setNewLinkPinned(false);
      toneToast.success(t("projects.linkAddedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("projects.linkRequiredError"));
    } finally {
      setAddingLink(false);
    }
  }

  async function handleRemoveLink(link: ProjectLink) {
    if (!selectedProject || removingLinkId) return;
    const projectId = selectedProject.id;
    setRemovingLinkId(link.id);
    setError(null);
    try {
      await api.deleteProjectLink(projectId, link.id);
      setLinks((prev) => prev.filter((l) => l.id !== link.id));
      toneToast.success(t("projects.linkRemovedToast"), {
        action: {
          label: t("common.undo"),
          onClick: () => {
            void api
              .addProjectLink(projectId, {
                target_uri: link.target_uri,
                relation: link.relation || "reference",
                pinned: Boolean(link.pinned),
                note: link.note || undefined,
              })
              .then((restored) => {
                setLinks((prev) => [...prev, restored]);
              })
              .catch((err: unknown) => {
                setError(err instanceof Error ? err.message : t("projects.loadFailed"));
              });
          },
        },
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : t("projects.loadFailed"));
    } finally {
      setRemovingLinkId(null);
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
    const sourceLinks = memSourceLinks
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);

    setProposingMemory(true);
    setProposeError(null);
    try {
      const created = await api.proposeProjectMemory(selectedProject.id, {
        kind: memKind,
        title,
        content_md: content,
        authority: "human",
        source_links: sourceLinks,
      });
      setMemories((prev) => [created, ...prev]);
      setProposeOpen(false);
      setMemTitle("");
      setMemContent("");
      setMemSourceLinks("");
      toneToast.success(t("projects.memoryProposedToast"));
    } catch (err) {
      setProposeError(err instanceof Error ? err.message : t("projects.loadFailed"));
    } finally {
      setProposingMemory(false);
    }
  }

  async function handleApproveMemory(memoryId: string) {
    if (!selectedProject || actingMemoryId) return;
    setActingMemoryId(memoryId);
    setError(null);
    try {
      const updated = await api.approveProjectMemory(selectedProject.id, memoryId);
      setMemories((prev) =>
        prev.map((m) =>
          m.id === memoryId ? { ...m, ...updated, status: updated.status || "active" } : m,
        ),
      );
      setProjects((prev) =>
        prev.map((p) =>
          p.id === selectedProject.id ? { ...p, memory_version: (p.memory_version ?? 0) + 1 } : p,
        ),
      );
      toneToast.success(t("projects.memoryApprovedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("projects.loadFailed"));
    } finally {
      setActingMemoryId(null);
    }
  }

  async function handleRejectMemory(memoryId: string) {
    if (!selectedProject || actingMemoryId) return;
    setActingMemoryId(memoryId);
    setError(null);
    try {
      const updated = await api.rejectProjectMemory(selectedProject.id, memoryId);
      setMemories((prev) =>
        prev.map((m) =>
          m.id === memoryId ? { ...m, ...updated, status: updated.status || "rejected" } : m,
        ),
      );
      toneToast.success(t("projects.memoryRejectedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("projects.loadFailed"));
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
      setPackError(err instanceof Error ? err.message : t("projects.loadFailed"));
    } finally {
      setPacking(false);
    }
  }

  function openPackDrawer() {
    setPackOpen(true);
    setPackError(null);
    void handleRunContextPack();
  }

  function commitOpenInHub() {
    if (!selectedProject || !onNavigateUri) return;
    const hubUri = `fdb://${encodeURIComponent(activeSpaceSlug)}/conversation?project=${encodeURIComponent(selectedProject.id)}`;
    onNavigateUri(hubUri);
  }

  function handleOpenInHub() {
    if (!selectedProject || !onNavigateUri) return;
    if (briefDirty) {
      setPendingLeaveAction({ kind: "openHub" });
      return;
    }
    commitOpenInHub();
  }

  const orderedPackSections = useMemo(() => {
    if (!packResult) return [];
    const byName = new Map(packResult.sections.map((s) => [s.name, s]));
    const ordered = CANONICAL_PACK_SECTIONS.map(
      (name) =>
        byName.get(name) ?? {
          name,
          items: [],
          used_tokens: 0,
          budget_tokens: 0,
        },
    );
    for (const extra of packResult.sections) {
      if (
        !CANONICAL_PACK_SECTIONS.includes(extra.name as (typeof CANONICAL_PACK_SECTIONS)[number])
      ) {
        ordered.push(extra);
      }
    }
    return ordered;
  }, [packResult]);

  const budgetPercent = useMemo(() => {
    if (!packResult || !packResult.manifest.budget_tokens) return 0;
    return Math.min(
      100,
      Math.round((packResult.manifest.used_tokens / packResult.manifest.budget_tokens) * 100),
    );
  }, [packResult]);

  const linkCitationSources = useMemo<ReadonlyArray<ToneCitationSource>>(
    () =>
      links.map((link, idx) => {
        const isFdb = link.target_uri.startsWith("fdb://");
        return {
          id: link.id,
          index: idx + 1,
          title: isFdb ? formatFdbUriLabel(link.target_uri) : link.target_uri,
          domain: link.pinned ? t("projects.linkPinned") : link.relation || "reference",
          url: link.target_uri,
          excerpt: link.note || link.target_uri,
        };
      }),
    [links, t],
  );

  const effectiveSourceUri =
    newLinkUri.trim() ||
    (sourcePickerQuery.trim().startsWith("fdb://") ||
    sourcePickerQuery.trim().startsWith("http://") ||
    sourcePickerQuery.trim().startsWith("https://")
      ? sourcePickerQuery.trim()
      : "");

  const projectListPane = (
    <div
      className={
        isDesktopLg
          ? "tone-scrollbar h-full overflow-y-auto"
          : "tone-scrollbar max-h-[320px] overflow-y-auto"
      }
    >
      {loadingList && projects.length === 0 ? (
        <div className="p-4">
          <ToneSkeleton variant="text" lines={5} />
        </div>
      ) : filteredProjects.length === 0 ? (
        <div className="p-4">
          {projectSearch.trim() ? (
            <ToneEmptyState
              compact
              illustration="search"
              title={t("projects.searchEmptyTitle")}
              description={t("projects.searchEmptyDesc")}
              action={
                <ToneButton variant="secondary" size="sm" onClick={() => setProjectSearch("")}>
                  {t("common.clearSearch")}
                </ToneButton>
              }
            />
          ) : (
            <ToneEmptyState
              compact
              illustration="empty"
              title={t("projects.emptyTitle")}
              description={t("projects.emptyDesc")}
              action={
                <ToneButton
                  variant="primary"
                  size="sm"
                  onClick={() => {
                    setCreateError(null);
                    setCreateOpen(true);
                  }}
                >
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
                  proj.visibility === "private" ? (
                    <Lock
                      className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  ) : undefined
                }
                showChevron={false}
                onClick={() => handleSelectProject(proj)}
                className={selected ? "bg-[var(--tone-bg-selected)]" : undefined}
              />
            );
          })}
        </ToneListGroup>
      )}
    </div>
  );

  const projectWorkspacePane = !selectedProject ? (
    <div className="flex min-h-[360px] items-center justify-center p-6">
      <ToneEmptyState compact illustration="inbox" title={t("projects.selectHint")} />
    </div>
  ) : (
    <div className="flex h-full flex-col">
      {/* Workspace Header */}
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2.5 border-b border-[var(--tone-border)] px-5 py-4">
        <div className="min-w-[220px] flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <ToneInlineEdit
              key={selectedProject.id}
              value={selectedProject.name}
              onSave={handleRenameProject}
              allowEmpty={false}
              size="lg"
              locale={toneLocale}
              aria-label={t("projects.dialog.name")}
              displayClassName="-ml-2 whitespace-nowrap"
            />
            {staleCount > 0 && (
              <ToneBadge tone="destructive" className="shrink-0 whitespace-nowrap tone-tabular">
                {t("projects.memoryStaleBadge")} ({staleCount})
              </ToneBadge>
            )}
          </div>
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
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          {onNavigateUri && (
            <ToneButton
              variant={detailTab === "overview" && briefMode === "edit" ? "secondary" : "primary"}
              size="xs"
              onClick={handleOpenInHub}
            >
              <MessageSquarePlus
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {td("projects.ext.openInHub")}
            </ToneButton>
          )}
          <ToneButton variant="secondary" size="xs" onClick={openPackDrawer}>
            <Eye className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("projects.previewPackBtn")}
          </ToneButton>
          <ToneButton
            variant="ghost"
            size="icon-sm"
            aria-label={td("projects.ext.deleteProject")}
            onClick={() => setPendingDeleteProject(selectedProject)}
            className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-danger-soft)] hover:text-[var(--tone-danger-ink)]"
          >
            <Trash2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </ToneButton>
        </div>
      </div>

      {/* Sub-tab Strip */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] px-5 py-2.5">
        <ToneTabs
          aria-label={selectedProject.name}
          size="sm"
          items={detailTabItems}
          value={detailTab}
          onChange={setDetailTab}
          locale={toneLocale}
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
              onChange={setBriefMode}
            />
            {briefMode === "edit" && (
              <ToneButton
                variant="primary"
                size="sm"
                loading={savingBrief}
                disabled={briefDraft === (selectedProject.brief_md ?? "")}
                onClick={() => void handleSaveBrief()}
              >
                <Save className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {t("common.save")}
              </ToneButton>
            )}
          </div>
        )}

        {detailTab === "memory" && (
          <ToneButton
            variant="secondary"
            size="sm"
            onClick={() => {
              setProposeError(null);
              setProposeOpen(true);
            }}
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("projects.memoryProposeBtn")}
          </ToneButton>
        )}
      </div>

      {/* Tab Body */}
      <div className="flex-1 p-5">
        {detailError && (
          <div className="mb-4">
            <ToneAlert
              tone="destructive"
              dismissible
              onDismiss={() => setDetailError(null)}
              action={
                <ToneButton variant="secondary" size="xs" onClick={loadProjectDetail}>
                  {t("common.refresh")}
                </ToneButton>
              }
            >
              {detailError}
            </ToneAlert>
          </div>
        )}
        {detailTab === "overview" ? (
          <div className="space-y-6">
            {briefMode === "edit" ? (
              <ToneTextarea
                value={briefDraft}
                onChange={(e) => setBriefDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                    e.preventDefault();
                    if (briefDirty && !savingBrief) void handleSaveBrief();
                  }
                }}
                rows={10}
                aria-label={t("projects.briefTitle")}
                placeholder={t("projects.briefPlaceholder")}
                className="tn-prose-cjk"
              />
            ) : briefDraft.trim() ? (
              <SafeMarkdown content={briefDraft} onNavigateUri={onNavigateUri} />
            ) : (
              <div className="py-6 text-center">
                <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                  {t("projects.briefPlaceholder")}
                </p>
                <ToneButton
                  variant="secondary"
                  size="sm"
                  className="mt-3"
                  onClick={() => setBriefMode("edit")}
                >
                  {td("projects.ext.editBrief")}
                </ToneButton>
              </div>
            )}

            <ToneSeparator />

            {/* Compact Project Members */}
            <section className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                  <Users
                    className="h-4 w-4 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {td("projects.ext.membersTitle")}
                </span>
                <span className="font-sans tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  {members.length}
                </span>
              </div>

              {orgUsers.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  <div className="min-w-[180px] flex-1">
                    <ToneSelect
                      size="sm"
                      value={newMemberUserId}
                      onValueChange={setNewMemberUserId}
                      placeholder={td("projects.ext.selectUserPlaceholder")}
                      aria-label={td("projects.ext.selectUserPlaceholder")}
                      options={orgUsers
                        .filter((u) => !members.some((m) => m.user_id === u.id))
                        .map((u) => ({
                          value: u.id,
                          label: u.display_name || u.username,
                          description: u.username,
                        }))}
                    />
                  </div>
                  <div className="w-28">
                    <ToneSelect
                      size="sm"
                      value={newMemberRole}
                      onValueChange={setNewMemberRole}
                      aria-label={td("projects.ext.membersTitle")}
                      options={[
                        { value: "owner", label: td("projects.ext.roleOwner") },
                        { value: "editor", label: td("projects.ext.roleEditor") },
                        { value: "viewer", label: td("projects.ext.roleViewer") },
                      ]}
                    />
                  </div>
                  <ToneButton
                    variant="secondary"
                    size="sm"
                    loading={addingMember}
                    disabled={!newMemberUserId}
                    onClick={() => void handleAddMember()}
                  >
                    <Plus
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {td("projects.ext.addMember")}
                  </ToneButton>
                </div>
              )}

              {members.length === 0 ? (
                <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                  {td("projects.ext.membersEmpty")}
                </p>
              ) : (
                <div className="divide-y divide-[var(--tone-border-subtle)] border-t border-[var(--tone-border-subtle)]">
                  {members.map((member) => {
                    const user = orgUsers.find((u) => u.id === member.user_id);
                    return (
                      <div
                        key={member.user_id}
                        className="flex items-center justify-between gap-2 py-2"
                      >
                        <div className="min-w-0">
                          <span className="text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                            {user?.display_name || user?.username || member.user_id}
                          </span>
                          {user?.username && (
                            <span className="ml-2 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                              @{user.username}
                            </span>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <ToneBadge tone="neutral">{member.role}</ToneBadge>
                          <ToneButton
                            variant="ghost"
                            size="icon-sm"
                            loading={removingMemberId === member.user_id}
                            aria-label={t("projects.removeMemberAria")}
                            onClick={() => void handleRemoveMember(member)}
                            className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                          >
                            <UserMinus
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          </ToneButton>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        ) : detailTab === "sources" ? (
          <div className="space-y-4">
            {/* Searchable Resource Picker */}
            <div className="space-y-2.5 border-b border-[var(--tone-border-subtle)] pb-4">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <ToneInputGroup size="sm" className="min-w-0 flex-1">
                  <ToneInputGroupAddon align="inline-start">
                    <Link2
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  </ToneInputGroupAddon>
                  <ToneInput
                    size="sm"
                    value={newLinkUri || sourcePickerQuery}
                    onChange={(e) => {
                      setNewLinkUri("");
                      setSourcePickerQuery(e.target.value);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                        e.preventDefault();
                        if (effectiveSourceUri) void handleAddLink(effectiveSourceUri);
                      }
                    }}
                    placeholder={td("projects.ext.pickSourcePlaceholder")}
                    aria-label={t("projects.linksTitle")}
                  />
                </ToneInputGroup>
                <ToneInput
                  size="sm"
                  value={newLinkNote}
                  onChange={(e) => setNewLinkNote(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                      e.preventDefault();
                      if (effectiveSourceUri) void handleAddLink(effectiveSourceUri);
                    }
                  }}
                  placeholder={t("projects.linkNotePlaceholder")}
                  aria-label={t("projects.linkNotePlaceholder")}
                  className="sm:w-40"
                />
                <div className="flex shrink-0 items-center gap-2.5">
                  <TonePopover
                    open={sourcePickerOpen}
                    onOpenChange={setSourcePickerOpen}
                    align="end"
                    locale={toneLocale}
                    trigger={
                      <ToneButton
                        variant="secondary"
                        size="icon-sm"
                        aria-label={td("projects.ext.pickSourcePlaceholder")}
                        className="tone-touch-target"
                      >
                        <Search
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      </ToneButton>
                    }
                  >
                    <TonePopoverBody className="w-72 space-y-2">
                      <ToneInput
                        size="sm"
                        value={sourcePickerQuery}
                        onChange={(e) => {
                          setNewLinkUri("");
                          setSourcePickerQuery(e.target.value);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                            e.preventDefault();
                            const first = filteredSourceCandidates[0];
                            if (first) {
                              setNewLinkUri(first.uri);
                              setSourcePickerQuery(first.title);
                              setSourcePickerOpen(false);
                            }
                          }
                        }}
                        placeholder={td("projects.ext.pickSourcePlaceholder")}
                        aria-label={td("projects.ext.pickSourcePlaceholder")}
                      />
                      {filteredSourceCandidates.length === 0 ? (
                        <p className="py-2 text-center text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                          {td("projects.ext.pickSourceEmpty")}
                        </p>
                      ) : (
                        <div className="tone-scrollbar max-h-52 space-y-0.5 overflow-y-auto">
                          {filteredSourceCandidates.map((item) => (
                            <ToneButton
                              key={item.uri}
                              variant="ghost"
                              size="sm"
                              onClick={() => {
                                setNewLinkUri(item.uri);
                                setSourcePickerQuery(item.title);
                                setSourcePickerOpen(false);
                              }}
                              className="w-full justify-between px-2 font-normal"
                            >
                              <span className="flex min-w-0 items-center gap-2">
                                {item.kind === "table" ? (
                                  <Table2
                                    className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                                    strokeWidth={TONE_ICON_STROKE}
                                    absoluteStrokeWidth
                                  />
                                ) : item.kind === "meeting" ? (
                                  <Mic
                                    className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                                    strokeWidth={TONE_ICON_STROKE}
                                    absoluteStrokeWidth
                                  />
                                ) : (
                                  <FileText
                                    className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                                    strokeWidth={TONE_ICON_STROKE}
                                    absoluteStrokeWidth
                                  />
                                )}
                                <span className="truncate font-medium text-[var(--tone-ink)]">
                                  {item.title}
                                </span>
                              </span>
                              <span className="shrink-0 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-faint)]">
                                {item.kind}
                              </span>
                            </ToneButton>
                          ))}
                        </div>
                      )}
                    </TonePopoverBody>
                  </TonePopover>
                  <ToneSwitch
                    checked={newLinkPinned}
                    onCheckedChange={setNewLinkPinned}
                    label={t("projects.linkPinned")}
                  />
                  <ToneButton
                    variant="secondary"
                    size="sm"
                    loading={addingLink}
                    disabled={!effectiveSourceUri}
                    onClick={() => void handleAddLink(effectiveSourceUri)}
                  >
                    <Plus
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {t("projects.linkAdd")}
                  </ToneButton>
                </div>
              </div>
            </div>

            {linkCitationSources.length > 0 && (
              <ToneSourcesBar
                sources={linkCitationSources}
                locale={toneLocale}
                onSelectSource={(src) => handleOpenCitationUrl(src.url)}
                className="border-0 bg-[var(--tone-bg-subtle)]/55"
              />
            )}

            {loadingDetail && links.length === 0 ? (
              <div className="py-4">
                <ToneSkeleton variant="text" lines={3} />
              </div>
            ) : links.length === 0 ? (
              <p className="py-4 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                {t("projects.linksEmpty")}
              </p>
            ) : (
              <div className="divide-y divide-[var(--tone-border-subtle)]">
                {links.map((link) => {
                  const isFdb = link.target_uri.startsWith("fdb://");
                  const label = isFdb ? formatFdbUriLabel(link.target_uri) : link.target_uri;
                  return (
                    <div key={link.id} className="flex items-center justify-between gap-3 py-2.5">
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <div className="flex items-center gap-2">
                          <Link2
                            className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          {isFdb && onNavigateUri ? (
                            <ToneButton
                              variant="link"
                              size="xs"
                              onClick={() => onNavigateUri(link.target_uri)}
                              className="h-auto min-w-0 justify-start truncate px-0 py-0 text-left text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]"
                              title={link.target_uri}
                            >
                              <span className="truncate">{label}</span>
                            </ToneButton>
                          ) : (
                            <span
                              className="truncate font-mono text-[length:var(--tone-text-sm)] text-[var(--tone-ink)]"
                              title={link.target_uri}
                            >
                              {label}
                            </span>
                          )}
                          {link.pinned && (
                            <Pin
                              className="h-3 w-3 shrink-0 text-[var(--tone-info-ink)]"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          )}
                        </div>
                        {link.note && (
                          <p className="pl-5 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                            {link.note}
                          </p>
                        )}
                      </div>
                      <ToneButton
                        variant="ghost"
                        size="icon-sm"
                        loading={removingLinkId === link.id}
                        aria-label={t("projects.removeSourceAria")}
                        onClick={() => void handleRemoveLink(link)}
                        className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                      >
                        <Unlink
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      </ToneButton>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <div className="space-y-4">
            <ToneSegmentedControl
              aria-label={t("projects.memoriesTitle")}
              size="sm"
              options={memoryFilterOptions}
              value={memoryFilter}
              onChange={setMemoryFilter}
            />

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
                    mem.status === "proposed" || mem.status === "rejected" || mem.stale;
                  const memSources: ToneCitationSource[] = mem.source_links.map((uri, sIdx) => ({
                    id: `${mem.id}-src-${sIdx}`,
                    index: sIdx + 1,
                    title: uri.startsWith("fdb://") ? formatFdbUriLabel(uri) : uri,
                    domain: uri.startsWith("fdb://") ? "fdb://" : "link",
                    url: uri,
                    excerpt: uri,
                  }));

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

                        {mem.status === "proposed" && (
                          <div className="flex shrink-0 items-center gap-1.5">
                            <ToneButton
                              variant="ghost"
                              size="xs"
                              disabled={isBusy}
                              onClick={() => void handleRejectMemory(mem.id)}
                            >
                              <X
                                className="h-3.5 w-3.5"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                              {t("projects.memoryReject")}
                            </ToneButton>
                            <ToneButton
                              variant="secondary"
                              size="xs"
                              loading={isBusy}
                              onClick={() => void handleApproveMemory(mem.id)}
                            >
                              <Check
                                className="h-3.5 w-3.5"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                              {t("projects.memoryApprove")}
                            </ToneButton>
                          </div>
                        )}
                      </div>

                      {mem.stale && (
                        <ToneAlert tone="destructive">
                          {t("projects.memoryStaleNotice", {
                            reason: mem.stale_reason || "source revision updated",
                          })}
                        </ToneAlert>
                      )}

                      <SafeMarkdown
                        content={mem.content_md}
                        onNavigateUri={onNavigateUri}
                        compact
                      />

                      {/* Progressive disclosure for memory superseding diff */}
                      {prevMem && (
                        <ToneCollapsible
                          defaultOpen={mem.status === "proposed"}
                          trigger={
                            <span className="font-sans tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                              {td("projects.ext.memoryDiffTitle")} · v{prevMem.version} → v
                              {mem.version}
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
                          onSelectSource={(src) => handleOpenCitationUrl(src.url)}
                          className="border-0 bg-[var(--tone-bg-subtle)]/55"
                        />
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );

  const packAccordionItems = useMemo<ReadonlyArray<ToneAccordionItem>>(
    () =>
      orderedPackSections.map((section) => {
        const labelKey = getSectionLabelKey(section.name);
        const secTitle = section.title || (labelKey ? t(labelKey) : section.name);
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
              <div className="space-y-2.5">
                {section.items.map((item, idx) => (
                  <div
                    key={item.id ?? `${section.name}-${idx}`}
                    className="space-y-1 border-l-2 border-[var(--tone-border)] pl-2"
                  >
                    <div className="flex flex-wrap items-center gap-1.5">
                      {item.title && (
                        <span className="text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                          {item.title}
                        </span>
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
                      {item.freshness && (
                        <ToneBadge tone={freshnessTone(item.freshness)}>
                          {t(
                            item.freshness === "fresh"
                              ? "projects.freshness.fresh"
                              : item.freshness === "stale"
                                ? "projects.freshness.stale"
                                : "projects.freshness.unknown",
                          )}
                        </ToneBadge>
                      )}
                      {typeof item.tokens === "number" && (
                        <span className="ml-auto font-sans tone-tabular text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                          {item.tokens} tok
                        </span>
                      )}
                    </div>
                    <p className="tn-prose-cjk whitespace-pre-wrap text-[length:var(--tone-text-caption)] text-[var(--tone-ink-secondary)]">
                      {item.content}
                    </p>
                    {item.citation &&
                      (item.citation.startsWith("fdb://") && onNavigateUri ? (
                        <ToneButton
                          variant="link"
                          size="xs"
                          onClick={() => {
                            setPackOpen(false);
                            onNavigateUri(item.citation!);
                          }}
                          className="h-auto px-0 py-0 font-mono text-[length:var(--tone-text-xs)]"
                        >
                          {formatFdbUriLabel(item.citation)}
                        </ToneButton>
                      ) : (
                        <span className="font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                          {item.citation}
                        </span>
                      ))}
                  </div>
                ))}
              </div>
            ),
        };
      }),
    [onNavigateUri, orderedPackSections, t],
  );

  return (
    <div className="space-y-4">
      <TonePageHeader
        title={t("nav.projects")}
        status={
          projects.length > 0 ? (
            <ToneBadge tone="neutral" className="tone-tabular">
              {projects.length}
            </ToneBadge>
          ) : undefined
        }
        actions={
          <>
            <div className="w-44 max-w-full lg:hidden">
              <ToneSelect
                size="sm"
                value={activeSpaceSlug}
                onValueChange={onSelectSpace}
                options={spaceOptions}
                aria-label={t("projects.spaceLabel")}
                disabled={spaceOptions.length === 0}
              />
            </div>
            <div className="w-52 max-w-full">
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
                  onChange={(e) => setProjectSearch(e.target.value)}
                  placeholder={td("projects.ext.searchPlaceholder")}
                  aria-label={td("projects.ext.searchPlaceholder")}
                />
                {projectSearch && (
                  <ToneInputGroupAddon align="inline-end" className="bg-transparent px-1">
                    <ToneButton
                      variant="ghost"
                      size="icon-sm"
                      onClick={() => setProjectSearch("")}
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
            </div>
            <ToneButton
              variant={projects.length > 0 && !selectedProject ? "primary" : "secondary"}
              size="sm"
              onClick={() => {
                setCreateError(null);
                setCreateOpen(true);
              }}
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("projects.newProject")}
            </ToneButton>
            <ToneButton
              variant="ghost"
              size="icon-sm"
              loading={loadingList}
              onClick={() => void loadProjects()}
              aria-label={t("common.refresh")}
              className="tone-touch-target"
            >
              <RefreshCw
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            </ToneButton>
          </>
        }
      />

      {error && (
        <ToneAlert
          tone="destructive"
          dismissible
          onDismiss={() => setError(null)}
          action={
            <ToneButton
              variant="secondary"
              size="xs"
              onClick={() => {
                loadProjects();
                if (selectedId) loadProjectDetail();
              }}
            >
              {t("common.refresh")}
            </ToneButton>
          }
        >
          {error}
        </ToneAlert>
      )}

      {/* Split Layout: Desktop Draggable Split Pane / Mobile Vertical Stack */}
      {isDesktopLg ? (
        <ToneSplitPane
          className="h-[calc(100dvh-11rem)] min-h-[420px]"
          defaultRatio={0.32}
          minFirstPx={240}
          minSecondPx={420}
          stackBelow={768}
          storageKey="fdbase-projects-split"
          collapsible="first"
          firstLabel={t("nav.projects")}
          secondLabel={selectedProject?.name}
          locale={toneLocale}
          firstClassName="overflow-hidden"
          first={projectListPane}
          second={projectWorkspacePane}
        />
      ) : (
        <div className="space-y-4">
          <div className="overflow-hidden rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
            {projectListPane}
          </div>
          <div className="min-h-[380px] rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
            {projectWorkspacePane}
          </div>
        </div>
      )}

      {/* Context Pack Preview Drawer */}
      <ToneSheet
        open={packOpen}
        onClose={() => setPackOpen(false)}
        side="right"
        title={t("projects.pack.title")}
        locale={toneLocale}
      >
        <div className="space-y-4">
          <div className="space-y-3 border-b border-[var(--tone-border)] pb-4">
            <div className="space-y-1.5">
              <ToneLabel htmlFor="pack-query">{t("projects.pack.queryLabel")}</ToneLabel>
              <div className="flex flex-wrap items-center gap-2">
                <ToneInputGroup size="sm" className="min-w-0 flex-1">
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
                    onChange={(e) => setPackQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                        e.preventDefault();
                        void handleRunContextPack();
                      }
                    }}
                    placeholder={t("projects.pack.queryPlaceholder")}
                  />
                  {packQuery && (
                    <ToneInputGroupAddon align="inline-end" className="bg-transparent px-1">
                      <ToneButton
                        variant="ghost"
                        size="icon-sm"
                        onClick={() => setPackQuery("")}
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
                  variant="primary"
                  size="sm"
                  loading={packing}
                  onClick={() => void handleRunContextPack()}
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
                <span className="flex items-center justify-between gap-2 text-[var(--tone-ink-secondary)]">
                  <span>{t("setup.provider.advanced")}</span>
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
                  onChange={(e) => setPackBudget(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                      e.preventDefault();
                      void handleRunContextPack();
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
              action={
                <ToneButton
                  variant="secondary"
                  size="xs"
                  loading={packing}
                  onClick={() => void handleRunContextPack()}
                >
                  {t("projects.pack.runBtn")}
                </ToneButton>
              }
            >
              {packError}
            </ToneAlert>
          )}

          {packResult && (
            <div className="space-y-4">
              <div className="flex items-center gap-3.5">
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
                    columns={packResult.manifest.pack_hash ? 2 : 1}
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
                        ...(packResult.manifest.pack_hash
                          ? [
                              {
                                id: "hash",
                                label: "Hash",
                                value: packResult.manifest.pack_hash.slice(0, 10),
                                mono: true,
                              },
                            ]
                          : []),
                      ] satisfies ToneDescriptionItem[]
                    }
                  />
                </div>
              </div>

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

      {/* Delete Project Confirmation */}
      <ToneConfirmDialog
        open={pendingDeleteProject !== null}
        onClose={() => {
          if (!deletingProject) setPendingDeleteProject(null);
        }}
        onConfirm={() => void handleDeleteProject()}
        title={td("projects.ext.deleteProject")}
        message={
          pendingDeleteProject
            ? td("projects.ext.deleteProjectConfirm", { name: pendingDeleteProject.name })
            : undefined
        }
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        loading={deletingProject}
        locale={toneLocale}
      />

      {/* Create Project Dialog */}
      <ToneDialog
        open={createOpen}
        onClose={() => {
          if (!creatingProject) setCreateOpen(false);
        }}
        closeDisabled={creatingProject}
        title={t("projects.dialog.createTitle")}
        maxWidth="md"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={creatingProject}
              onClick={() => setCreateOpen(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={creatingProject}
              onClick={() => void handleCreateProject()}
            >
              {t("common.create")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {createError && <ToneAlert tone="destructive">{createError}</ToneAlert>}

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <ToneLabel htmlFor="proj-slug" required>
                {t("projects.dialog.slug")}
              </ToneLabel>
              <ToneInput
                id="proj-slug"
                value={newSlug}
                onChange={(e) => {
                  setNewSlug(e.target.value);
                  if (createError) setCreateError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                    e.preventDefault();
                    void handleCreateProject();
                  }
                }}
                placeholder={t("projects.dialog.slugPlaceholder")}
                className="font-mono"
              />
            </div>

            <div className="space-y-1.5">
              <ToneLabel htmlFor="proj-name" required>
                {t("projects.dialog.name")}
              </ToneLabel>
              <ToneInput
                id="proj-name"
                value={newName}
                onChange={(e) => {
                  setNewName(e.target.value);
                  if (createError) setCreateError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                    e.preventDefault();
                    void handleCreateProject();
                  }
                }}
                placeholder={t("projects.dialog.namePlaceholder")}
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <ToneLabel>{t("projects.dialog.visibility")}</ToneLabel>
            <ToneSegmentedControl
              aria-label={t("projects.dialog.visibility")}
              size="sm"
              options={visibilityOptions}
              value={newVisibility}
              onChange={setNewVisibility}
            />
          </div>

          <ToneSeparator />

          <div className="space-y-1.5">
            <ToneLabel htmlFor="proj-brief" optionalLabel={t("common.optional")}>
              {t("projects.dialog.brief")}
            </ToneLabel>
            <ToneTextarea
              id="proj-brief"
              rows={4}
              value={newBrief}
              onChange={(e) => setNewBrief(e.target.value)}
              placeholder={t("projects.briefPlaceholder")}
            />
          </div>
        </div>
      </ToneDialog>

      {/* Propose Memory Dialog */}
      <ToneDialog
        open={proposeOpen}
        onClose={() => {
          if (!proposingMemory) setProposeOpen(false);
        }}
        closeDisabled={proposingMemory}
        title={t("projects.memoryDialog.title")}
        maxWidth="md"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={proposingMemory}
              onClick={() => setProposeOpen(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={proposingMemory}
              onClick={() => void handleProposeMemory()}
            >
              {t("projects.memoryDialog.submit")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {proposeError && <ToneAlert tone="destructive">{proposeError}</ToneAlert>}

          <div className="space-y-1.5">
            <ToneLabel htmlFor="mem-kind">{t("projects.memoryDialog.kind")}</ToneLabel>
            <ToneSelect
              id="mem-kind"
              value={memKind}
              onValueChange={(v) => setMemKind(v as ProjectMemoryKind)}
              options={memoryKindOptions}
              aria-label={t("projects.memoryDialog.kind")}
            />
          </div>

          <div className="space-y-1.5">
            <ToneLabel htmlFor="mem-title" required>
              {t("projects.memoryDialog.memTitle")}
            </ToneLabel>
            <ToneInput
              id="mem-title"
              value={memTitle}
              onChange={(e) => {
                setMemTitle(e.target.value);
                if (proposeError) setProposeError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !shouldIgnoreEnterForIME(e, false)) {
                  e.preventDefault();
                  if (memTitle.trim() && memContent.trim()) void handleProposeMemory();
                }
              }}
              placeholder={t("projects.memoryDialog.memTitlePlaceholder")}
            />
          </div>

          <div className="space-y-1.5">
            <ToneLabel htmlFor="mem-content" required>
              {t("projects.memoryDialog.content")}
            </ToneLabel>
            <ToneTextarea
              id="mem-content"
              rows={4}
              value={memContent}
              onChange={(e) => {
                setMemContent(e.target.value);
                if (proposeError) setProposeError(null);
              }}
              placeholder={t("projects.memoryDialog.contentPlaceholder")}
            />
          </div>

          <div className="space-y-1.5">
            <ToneLabel htmlFor="mem-sources" optionalLabel={t("common.optional")}>
              {t("projects.memoryDialog.sourceLinks")}
            </ToneLabel>
            <ToneTextarea
              id="mem-sources"
              rows={2}
              value={memSourceLinks}
              onChange={(e) => setMemSourceLinks(e.target.value)}
              placeholder="fdb://org-all/file/sop/quote.md"
              className="font-mono"
            />
          </div>
        </div>
      </ToneDialog>

      {/* Unsaved Brief Confirmation Dialog */}
      <ToneConfirmDialog
        open={pendingLeaveAction !== null}
        onClose={() => setPendingLeaveAction(null)}
        onConfirm={() => {
          const action = pendingLeaveAction;
          setPendingLeaveAction(null);
          if (!action) return;
          if (action.kind === "switch") {
            commitSelectProject(action.project);
          } else {
            commitOpenInHub();
          }
        }}
        title={td("projects.ext.unsavedBriefTitle")}
        message={td("projects.ext.unsavedBriefMessage")}
        confirmLabel={td("meetings.ext.discardAndSwitch")}
        cancelLabel={t("common.cancel")}
        destructive
        locale={toneLocale}
      />
    </div>
  );
}

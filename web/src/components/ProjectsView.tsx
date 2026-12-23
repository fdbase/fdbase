import {
  Archive,
  ArrowLeft,
  Check,
  Edit3,
  ExternalLink,
  Eye,
  FileText,
  FolderGit2,
  GitBranch,
  Layers,
  Link2,
  Lock,
  MessageSquare,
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

import { shellPluginRegistry } from "@/shell/plugin-registry";
import { api, isAbortError } from "@/api";
import { toneCn } from "@/lib/tone-cn";
import { ToneContextTray, type ToneContextItem } from "@/components/tone/context-tray";
import { ToneDiffViewer } from "@/components/tone/diff-viewer";
import { TonePageHeader } from "@/components/tone/page-header";
import { ToneSourcesBar, type ToneCitationSource } from "@/components/tone/sources-bar";
import { ToneSplitPane } from "@/components/tone/split-pane";
import { ToneStreamMarkdown } from "@/components/tone/stream-markdown";
import { ToneTokenMeter } from "@/components/tone/token-meter";
import { ToneAccordion, type ToneAccordionItem } from "@/components/ui/accordion";
import { ToneAlert } from "@/components/ui/alert";
import { ToneApprovalCard } from "@/components/ui/approval-card";
import { ToneBadge, type ToneBadgeTone } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCard } from "@/components/ui/card";
import { ToneCodeBlock } from "@/components/ui/code-block";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDescriptions, type ToneDescriptionItem } from "@/components/ui/descriptions";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInlineEdit } from "@/components/ui/inline-edit";
import { ToneInput } from "@/components/ui/input";
import { ToneInputGroup, ToneInputGroupAddon } from "@/components/ui/input-group";
import { ToneLabel } from "@/components/ui/label";
import { ToneL2Disclosure } from "@/components/ui/l2-disclosure";
import { ToneListCell, ToneListGroup } from "@/components/ui/list-cell";
import { TonePopover, TonePopoverBody } from "@/components/ui/popover";
import { ToneProgressRing } from "@/components/ui/progress-ring";
import { ToneScrollArea } from "@/components/ui/scroll-area";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSeparator } from "@/components/ui/separator";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneSwitch } from "@/components/ui/switch";
import {
  ToneTable,
  ToneTableBody,
  ToneTableCell,
  ToneTableHead,
  ToneTableHeader,
  ToneTableRow,
} from "@/components/ui/table";
import { ToneTabs, type ToneTabItem } from "@/components/ui/tabs";
import { ToneTextarea } from "@/components/ui/textarea";
import { ToneThinkingShimmer } from "@/components/ui/thinking-shimmer";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import { toneToast } from "@/components/ui/toaster";
import {
  ProjectsBlueprintIllustration,
  SearchRadarIllustration,
} from "@/components/visuals/WorkspaceIllustrations";
import { apiData, type OrgUserSummary, useDataT } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { ExtraDataKey } from "@/lib/locales/extra-data";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import { SafeMarkdown } from "@/lib/markdown";
import {
  type FdbNavigateHandler,
  buildFdbUri,
  formatFdbUriLabel,
  parseFdbUri,
} from "@/lib/navigation";
import { isImeComposing } from "@/lib/tone-runtime";
import type {
  ContextAuthority,
  ContextPackResponse,
  FileContent,
  ProjectItem,
  ProjectLink,
  ProjectMember,
  ProjectMemory,
  ProjectMemoryKind,
  ProjectStatus,
  ProjectVisibility,
  SheetPreviewResponse,
  SpaceSummary,
  TableSummary,
} from "@/types";

interface ProjectsViewProps {
  spaces: SpaceSummary[];
  selectedSpaceSlug: string;
  currentUserId?: string;
  onSelectSpace: (slug: string) => void;
  onNavigateUri?: FdbNavigateHandler;
  initialTargetId?: string;
  onInitialTargetHandled?: () => void;
  onSelectedProjectChange?: (projectId: string | null) => void;
}

type ProjectDetailTab = "overview" | "sources" | "memory";
type MemoryFilter = "all" | "proposed" | "active" | "stale" | "rejected";
type StatusFilter = "all" | ProjectStatus;
type LinkRelation = "source" | "deliverable" | "decision" | "reference" | "task" | "stakeholder";

interface PickableSource {
  uri: string;
  title: string;
  kind: "file" | "table" | "meeting";
}

type InlineSourcePreviewState =
  | { kind: "loading"; uri: string; title: string }
  | { kind: "markdown"; uri: string; title: string; file: FileContent }
  | { kind: "text"; uri: string; title: string; file: FileContent }
  | { kind: "sheet"; uri: string; title: string; sheet: SheetPreviewResponse }
  | { kind: "table"; uri: string; title: string; table: TableSummary }
  | { kind: "unsupported"; uri: string; title: string }
  | { kind: "error"; uri: string; title: string; message: string };

const PROJECT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const CANONICAL_PACK_SECTIONS = [
  "brief",
  "decisions",
  "constraints",
  "glossary",
  "sources",
  "sessions",
  "tasks",
] as const;

const LINK_RELATIONS: ReadonlyArray<LinkRelation> = [
  "source",
  "deliverable",
  "decision",
  "reference",
  "task",
  "stakeholder",
];

const MEMORY_KINDS: ReadonlyArray<ProjectMemoryKind> = [
  "decision",
  "constraint",
  "fact",
  "glossary",
  "stakeholder",
  "lesson",
  "open_question",
];

function slugifyNameClient(name: string): string {
  const lower = name.trim().toLowerCase();
  let out = "";
  let lastDash = false;
  for (const ch of lower) {
    if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) {
      out += ch;
      lastDash = false;
    } else if (ch === "-" || ch === "_" || ch === " " || ch === "/" || ch === ".") {
      if (out.length > 0 && !lastDash) {
        out += "-";
        lastDash = true;
      }
    }
    if (out.length >= 48) break;
  }
  return out.replace(/^[-_]+|[-_]+$/g, "");
}

function normalizeProjectTargetUri(raw: string, fallbackSpaceSlug: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (trimmed.toLowerCase().startsWith("https://")) {
    try {
      const u = new URL(trimmed);
      if (u.protocol !== "https:" || !u.host || u.username || u.password) return null;
      return trimmed;
    } catch {
      return null;
    }
  }

  if (trimmed.toLowerCase().startsWith("fdb://")) {
    const parsed = parseFdbUri(trimmed);
    if (!parsed || parsed.kind === "unknown" || !parsed.target) return null;
    const canonical = buildFdbUri({
      spaceSlug: parsed.spaceSlug || fallbackSpaceSlug,
      kind: parsed.kind,
      target: parsed.target,
      subTarget: parsed.subTarget,
      fragment: parsed.fragment,
      provider: parsed.provider,
    });
    const rest = canonical.slice("fdb://".length).split("#")[0] ?? "";
    const parts = rest.split("/").filter(Boolean);
    if (parts.length < 4) return null;
    return canonical;
  }

  return null;
}

async function listSpaceFilesRecursive(
  spaceSlug: string,
  signal?: AbortSignal,
): Promise<Array<{ rel_path: string; name: string }>> {
  const out: Array<{ rel_path: string; name: string }> = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: "", depth: 0 }];
  const visited = new Set<string>([""]);
  const maxDirs = 24;
  const maxDepth = 3;

  while (queue.length > 0 && visited.size <= maxDirs) {
    const current = queue.shift()!;
    const res = await api
      .listSpaceFiles(spaceSlug, current.dir, signal ? { signal } : undefined)
      .catch(() => ({ items: [] }));
    for (const entry of res.items ?? []) {
      if (entry.is_dir) {
        if (current.depth < maxDepth && !visited.has(entry.rel_path) && visited.size < maxDirs) {
          visited.add(entry.rel_path);
          queue.push({ dir: entry.rel_path, depth: current.depth + 1 });
        }
      } else {
        out.push({ rel_path: entry.rel_path, name: entry.name });
      }
    }
  }
  return out;
}

function projectStatusTone(status: string): ToneBadgeTone {
  if (status === "paused") return "warning";
  if (status === "archived") return "neutral";
  return "success";
}

function getProjectStatusKey(status: string): TranslationKey {
  if (status === "paused") return "projects.status.paused";
  if (status === "archived" || status === "completed") return "projects.status.archived";
  return "projects.status.active";
}

function getRelationKey(relation?: string): ExtraDataKey {
  switch (relation) {
    case "source":
      return "projects.ext.relation.source";
    case "deliverable":
      return "projects.ext.relation.deliverable";
    case "decision":
      return "projects.ext.relation.decision";
    case "task":
      return "projects.ext.relation.task";
    case "stakeholder":
      return "projects.ext.relation.stakeholder";
    default:
      return "projects.ext.relation.reference";
  }
}

function getMemberRoleKey(role: string): ExtraDataKey | null {
  if (role === "owner") return "projects.ext.roleOwner";
  if (role === "editor") return "projects.ext.roleEditor";
  if (role === "viewer") return "projects.ext.roleViewer";
  return null;
}

function getSourceKindKey(kind: PickableSource["kind"]): ExtraDataKey {
  if (kind === "table") return "projects.ext.sourceKind.table";
  if (kind === "meeting") return "projects.ext.sourceKind.meeting";
  return "projects.ext.sourceKind.file";
}

function memoryStatusTone(status: string): ToneBadgeTone {
  if (status === "active") return "success";
  if (status === "proposed") return "warning";
  if (status === "rejected") return "destructive";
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
  currentUserId,
  onSelectSpace,
  onNavigateUri,
  initialTargetId,
  onInitialTargetHandled,
  onSelectedProjectChange,
}: ProjectsViewProps) {
  const { toneLocale, t } = useI18n();
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);
  const td = useDataT();
  const activeSpaceSlug = selectedSpaceSlug || spaces[0]?.slug || "org-all";

  const [projects, setProjects] = useState<ProjectItem[]>([]);
  const [projectSearch, setProjectSearch] = useState("");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [loadedSpaceKey, setLoadedSpaceKey] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(initialTargetId ?? null);

  // Selected project detail state
  const [detailTab, setDetailTab] = useState<ProjectDetailTab>("overview");
  const [briefDraft, setBriefDraft] = useState("");
  const [briefMode, setBriefMode] = useState<"preview" | "edit">("preview");
  const [savingBrief, setSavingBrief] = useState(false);
  const [updatingMeta, setUpdatingMeta] = useState(false);
  const [links, setLinks] = useState<ProjectLink[]>([]);
  const [memories, setMemories] = useState<ProjectMemory[]>([]);
  const [members, setMembers] = useState<ProjectMember[]>([]);
  const [orgUsers, setOrgUsers] = useState<OrgUserSummary[]>([]);
  const [orgUsersUnavailable, setOrgUsersUnavailable] = useState(false);
  const [newMemberUserId, setNewMemberUserId] = useState("");
  const [newMemberRole, setNewMemberRole] = useState("editor");
  const [addingMember, setAddingMember] = useState(false);
  const [updatingMemberId, setUpdatingMemberId] = useState<string | null>(null);
  const [removingMemberId, setRemovingMemberId] = useState<string | null>(null);
  const [loadedDetailId, setLoadedDetailId] = useState<string | null>(null);
  const [detailTick, setDetailTick] = useState(0);
  const [detailError, setDetailError] = useState<string | null>(null);

  // Collab drawer for the active project
  // Collab Drawer is hosted globally via ShellResourceDrawerHost

  // Searchable source picker & link editing state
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
  const [sourcePickerOpen, setSourcePickerOpen] = useState(false);
  const [sourcePickerQuery, setSourcePickerQuery] = useState("");
  const [newLinkUri, setNewLinkUri] = useState("");
  const [newLinkRelation, setNewLinkRelation] = useState<LinkRelation>("source");
  const [newLinkNote, setNewLinkNote] = useState("");
  const [newLinkPinned, setNewLinkPinned] = useState(false);
  const [addingLink, setAddingLink] = useState(false);
  const [updatingLinkId, setUpdatingLinkId] = useState<string | null>(null);
  const [removingLinkId, setRemovingLinkId] = useState<string | null>(null);

  // Edit link dialog
  const [editingLink, setEditingLink] = useState<ProjectLink | null>(null);
  const [editLinkRelation, setEditLinkRelation] = useState<LinkRelation>("source");
  const [editLinkNote, setEditLinkNote] = useState("");
  const [editLinkPinned, setEditLinkPinned] = useState(false);
  const [savingLinkEdit, setSavingLinkEdit] = useState(false);

  // Inline source preview sheet
  const [previewState, setPreviewState] = useState<InlineSourcePreviewState | null>(null);

  // Memory review & filtering state
  const [memoryFilter, setMemoryFilter] = useState<MemoryFilter>("all");
  const [memoryKindFilter, setMemoryKindFilter] = useState<string>("all");
  const [memorySearch, setMemorySearch] = useState("");
  const [actingMemoryId, setActingMemoryId] = useState<string | null>(null);

  // Delete project confirmation
  const [pendingDeleteProject, setPendingDeleteProject] = useState<ProjectItem | null>(null);
  const [deletingProject, setDeletingProject] = useState(false);

  // Create project dialog state
  const [createOpen, setCreateOpen] = useState(false);
  const [creatingProject, setCreatingProject] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [newName, setNewName] = useState("");
  const [newSlug, setNewSlug] = useState("");
  const [slugTouched, setSlugTouched] = useState(false);
  const [newVisibility, setNewVisibility] = useState<ProjectVisibility>("space");
  const [newBrief, setNewBrief] = useState("");

  // Propose / revise memory dialog state
  const [proposeOpen, setProposeOpen] = useState(false);
  const [proposingMemory, setProposingMemory] = useState(false);
  const [proposeError, setProposeError] = useState<string | null>(null);
  const [memKind, setMemKind] = useState<ProjectMemoryKind>("decision");
  const [memTitle, setMemTitle] = useState("");
  const [memContent, setMemContent] = useState("");
  const [memSourceLinks, setMemSourceLinks] = useState("");
  const [memSupersedesId, setMemSupersedesId] = useState<string | null>(null);

  // Context Pack preview sheet
  const [packOpen, setPackOpen] = useState(false);
  const [packQuery, setPackQuery] = useState("");
  const [packBudget, setPackBudget] = useState("32000");
  const [packing, setPacking] = useState(false);
  const [packError, setPackError] = useState<string | null>(null);
  const [packResult, setPackResult] = useState<ContextPackResponse | null>(null);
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

  const spaceOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () =>
      spaces.map((sp) => ({
        value: sp.slug,
        label: sp.name,
        description: sp.slug,
      })),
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

  // Sync selected project to URL hash cleanly
  useEffect(() => {
    if (!loadedSpaceKey || !loadedSpaceKey.startsWith(`${activeSpaceSlug}:`)) return;
    onSelectedProjectChange?.(selectedId);
  }, [activeSpaceSlug, loadedSpaceKey, onSelectedProjectChange, selectedId]);

  // Load pickable nested vault files, tables, and meetings (reloads on space change or manual refresh)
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
    for (const item of sourceCandidates) {
      map.set(item.uri, item.title);
    }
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

  const [pendingLeaveAction, setPendingLeaveAction] = useState<
    { kind: "switch"; project: ProjectItem } | { kind: "openHub"; prompt?: string } | null
  >(null);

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
    if (!q) return available.slice(0, 8);
    return available
      .filter((c) => c.title.toLowerCase().includes(q) || c.uri.toLowerCase().includes(q))
      .slice(0, 12);
  }, [links, sourceCandidates, sourcePickerQuery]);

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

  async function handleAddMember() {
    if (!selectedProject || !newMemberUserId || addingMember) return;
    setAddingMember(true);
    setDetailError(null);
    try {
      const added = await api.upsertProjectMember(selectedProject.id, {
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

  function handleOpenCitationUrl(url?: string) {
    if (!url) return;
    if (url.startsWith("fdb://") && onNavigateUri) {
      onNavigateUri(url);
    } else if (/^https?:\/\//i.test(url)) {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  }

  async function handlePreviewSource(link: ProjectLink) {
    const uri = link.target_uri;
    const title = resolveUriDisplayLabel(uri, link.resolved_title);
    if (!uri.startsWith("fdb://")) {
      setPreviewState({ kind: "unsupported", uri, title });
      return;
    }
    const parsed = parseFdbUri(uri);
    if (!parsed) {
      setPreviewState({ kind: "unsupported", uri, title });
      return;
    }
    const targetSpace = parsed.spaceSlug || activeSpaceSlug;
    setPreviewState({ kind: "loading", uri, title });
    try {
      if (parsed.kind === "file" && parsed.target) {
        const lower = parsed.target.toLowerCase();
        if (lower.endsWith(".csv") || lower.endsWith(".xlsx") || lower.endsWith(".xls")) {
          const sheet = await api.previewSheet(targetSpace, parsed.target, { limit: 30 });
          setPreviewState({ kind: "sheet", uri, title, sheet });
          return;
        }
        const file = await api.readFile(targetSpace, parsed.target);
        const isMd =
          lower.endsWith(".md") ||
          lower.endsWith(".markdown") ||
          (file.mime_type || "").includes("markdown");
        setPreviewState({
          kind: isMd ? "markdown" : "text",
          uri,
          title: file.name || title,
          file,
        });
        return;
      }
      if (parsed.kind === "table" && parsed.target) {
        const tableList = await api.listTables(targetSpace);
        const found = tableList.find((tb) => tb.id === parsed.target || tb.slug === parsed.target);
        if (found) {
          setPreviewState({ kind: "table", uri, title: found.name, table: found });
          return;
        }
      }
      setPreviewState({ kind: "unsupported", uri, title });
    } catch (err) {
      setPreviewState({
        kind: "error",
        uri,
        title,
        message: formatHumanError(err, t, "projects.loadFailed").message,
      });
    }
  }

  const briefDirty = Boolean(selectedProject && briefDraft !== (selectedProject.brief_md ?? ""));

  const handleSaveBrief = useCallback(async () => {
    if (!selectedProject || savingBrief) return;
    setSavingBrief(true);
    setDetailError(null);
    try {
      const updated = await api.updateProject(selectedProject.id, {
        brief_md: briefDraft,
      });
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
    const raw = (overrideUri ?? newLinkUri).trim() || sourcePickerQuery.trim();
    const normalized = normalizeProjectTargetUri(raw, activeSpaceSlug);
    if (!normalized) {
      const msg = td("projects.ext.uriHttpsOnlyError");
      setDetailError(msg);
      toneToast.error(msg);
      return;
    }
    setAddingLink(true);
    setDetailError(null);
    try {
      const created = await api.addProjectLink(selectedProject.id, {
        target_uri: normalized,
        relation: newLinkRelation,
        pinned: newLinkPinned,
        note: newLinkNote.trim() || undefined,
      });
      setLinks((prev) => [...prev, created]);
      setPackResult(null);
      setNewLinkUri("");
      setSourcePickerQuery("");
      setNewLinkNote("");
      setNewLinkPinned(false);
      toneToast.success(t("projects.linkAddedToast"));
    } catch (err) {
      const msg = formatHumanError(err, t, "projects.loadFailed").message;
      setDetailError(msg);
      toneToast.error(msg);
    } finally {
      setAddingLink(false);
    }
  }

  async function handleToggleLinkPinned(link: ProjectLink) {
    if (!selectedProject || updatingLinkId) return;
    setUpdatingLinkId(link.id);
    setDetailError(null);
    try {
      const updated = await api.updateProjectLink(selectedProject.id, link.id, {
        pinned: !link.pinned,
      });
      setLinks((prev) => prev.map((l) => (l.id === link.id ? { ...l, ...updated } : l)));
      setPackResult(null);
      toneToast.success(td("projects.ext.linkUpdatedToast"));
    } catch (err) {
      const msg = formatHumanError(err, t, "projects.loadFailed").message;
      setDetailError(msg);
      toneToast.error(msg);
    } finally {
      setUpdatingLinkId(null);
    }
  }

  function openEditLinkDialog(link: ProjectLink) {
    setEditingLink(link);
    setEditLinkRelation((link.relation as LinkRelation) || "reference");
    setEditLinkNote(link.note ?? "");
    setEditLinkPinned(Boolean(link.pinned));
  }

  async function handleSaveLinkEdit() {
    if (!selectedProject || !editingLink || savingLinkEdit) return;
    setSavingLinkEdit(true);
    setDetailError(null);
    try {
      const updated = await api.updateProjectLink(selectedProject.id, editingLink.id, {
        relation: editLinkRelation,
        pinned: editLinkPinned,
        note: editLinkNote.trim(),
      });
      setLinks((prev) => prev.map((l) => (l.id === editingLink.id ? { ...l, ...updated } : l)));
      setPackResult(null);
      setEditingLink(null);
      toneToast.success(td("projects.ext.linkUpdatedToast"));
    } catch (err) {
      const msg = formatHumanError(err, t, "projects.loadFailed").message;
      setDetailError(msg);
      toneToast.error(msg);
    } finally {
      setSavingLinkEdit(false);
    }
  }

  async function handleRemoveLink(link: ProjectLink) {
    if (!selectedProject || removingLinkId) return;
    const projectId = selectedProject.id;
    setRemovingLinkId(link.id);
    setDetailError(null);
    try {
      await api.deleteProjectLink(projectId, link.id);
      setLinks((prev) => prev.filter((l) => l.id !== link.id));
      setPackResult(null);
      toneToast.success(t("projects.linkRemovedToast"), {
        action: {
          label: t("common.undo"),
          onClick: () => {
            void api
              .addProjectLink(projectId, {
                target_uri: link.target_uri,
                relation: link.relation || "source",
                pinned: Boolean(link.pinned),
                note: link.note || undefined,
              })
              .then((restored) => {
                setLinks((prev) => [...prev, restored]);
                setPackResult(null);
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
      setRemovingLinkId(null);
    }
  }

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
        const label = resolveUriDisplayLabel(link.target_uri, link.resolved_title);
        const relLabel = td(getRelationKey(link.relation));
        return {
          id: link.id,
          index: idx + 1,
          title: label,
          domain: label,
          url: link.target_uri,
          excerpt: link.note ? `${relLabel} · ${link.note}` : `${relLabel} · ${link.target_uri}`,
        };
      }),
    [links, resolveUriDisplayLabel, td],
  );

  const effectiveSourceRaw = newLinkUri.trim() || sourcePickerQuery.trim();
  const hasCandidateSourceInput = Boolean(
    newLinkUri.trim() ||
    effectiveSourceRaw.toLowerCase().startsWith("fdb://") ||
    effectiveSourceRaw.toLowerCase().startsWith("https://") ||
    effectiveSourceRaw.toLowerCase().startsWith("http://"),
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

  const projectListPane = (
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
                <ToneButton
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setProjectSearch("");
                    setStatusFilter("all");
                  }}
                >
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
                <ToneButton variant="primary" size="sm" onClick={openCreateDialog}>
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
                onClick={() => handleSelectProject(proj)}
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

  const projectWorkspacePane = !selectedProject ? (
    <div className="flex min-h-[360px] items-center justify-center p-6">
      <ToneEmptyState
        compact
        illustration={<ProjectsBlueprintIllustration size="md" animated />}
        title={t("projects.selectHint")}
      />
    </div>
  ) : (
    <div className="flex h-full min-h-0 min-w-0 max-w-full flex-col">
      {!isDesktopMd && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--tone-border)] px-3 py-2">
          <ToneButton
            variant="ghost"
            size="sm"
            className="tone-touch-target -ml-1 min-h-11 shrink-0 gap-1.5 px-2"
            onClick={() => setMobileDetailOpen(false)}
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
                onSave={handleRenameProject}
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
                onClick={() => handleOpenInHub()}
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
              aria-label={td("projects.ext.collabBtn")}
              onClick={() => {
                if (!selectedProject) return;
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
              onClick={() => setPendingDeleteProject(selectedProject)}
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
                onValueChange={(v) => void handleChangeProjectStatus(v as ProjectStatus)}
                options={projectStatusOptions}
                disabled={updatingMeta}
                aria-label={t(getProjectStatusKey(selectedProject.status))}
              />
            </div>
            <div className="w-28">
              <ToneSelect
                size="sm"
                value={selectedProject.visibility}
                onValueChange={(v) => void handleChangeProjectVisibility(v as ProjectVisibility)}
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
          onChange={setDetailTab}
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
          <ToneButton variant="secondary" size="sm" onClick={() => openProposeMemoryDialog()}>
            <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("projects.memoryProposeBtn")}
          </ToneButton>
        )}
      </div>

      {/* Tab Body */}
      <ToneScrollArea className="min-h-0 min-w-0 flex-1" viewportClassName="min-w-0 p-3.5 sm:p-5">
        {detailError && (
          <div className="mb-4">
            <ToneAlert
              tone="destructive"
              title={toneLocale === "zh" ? "项目详情加载失败" : "Could not load project details"}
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
        <ToneTransitionPanel activeKey={detailTab}>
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
                <div className="min-w-0 max-w-full [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto">
                  <SafeMarkdown content={briefDraft} onNavigateUri={onNavigateUri} />
                </div>
              ) : (
                <ToneEmptyState
                  compact
                  illustration="empty"
                  title={t("projects.briefPlaceholder")}
                  action={
                    <ToneButton variant="secondary" size="sm" onClick={() => setBriefMode("edit")}>
                      {td("projects.ext.editBrief")}
                    </ToneButton>
                  }
                />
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

                {orgUsers.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="min-w-0 flex-1 basis-[160px]">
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
                        options={memberRoleOptions}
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
                ) : (
                  orgUsersUnavailable && (
                    <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                      {td("projects.ext.membersDirectoryUnavailable")}
                    </p>
                  )
                )}

                {members.length === 0 ? (
                  <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                    {td("projects.ext.membersEmpty")}
                  </p>
                ) : (
                  <div className="divide-y divide-[var(--tone-border-subtle)] border-t border-[var(--tone-border-subtle)]">
                    {members.map((member) => {
                      const user = orgUsers.find((u) => u.id === member.user_id);
                      const displayName =
                        member.display_name ||
                        user?.display_name ||
                        member.username ||
                        user?.username ||
                        member.user_id;
                      const username = member.username || user?.username;
                      const roleKey = getMemberRoleKey(member.role);
                      return (
                        <div
                          key={member.user_id}
                          className="flex items-center justify-between gap-2 py-2"
                        >
                          <div className="min-w-0 truncate">
                            <span className="text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                              {displayName}
                            </span>
                            {username && (
                              <span className="ml-2 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                                @{username}
                              </span>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-2">
                            <div className="w-24">
                              <ToneSelect
                                size="sm"
                                value={member.role}
                                disabled={updatingMemberId === member.user_id}
                                onValueChange={(nextRole) =>
                                  void handleChangeMemberRole(member, nextRole)
                                }
                                aria-label={roleKey ? td(roleKey) : member.role}
                                options={memberRoleOptions}
                              />
                            </div>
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
              {/* Searchable Resource Picker (Desktop horizontal / Mobile stacked without height squash) */}
              <div className="space-y-2.5 border-b border-[var(--tone-border-subtle)] pb-4">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                  <ToneInputGroup size="sm" className="min-w-0 sm:flex-1">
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
                        if (e.key === "Enter" && !isImeComposing(e)) {
                          e.preventDefault();
                          if (hasCandidateSourceInput) void handleAddLink(effectiveSourceRaw);
                        }
                      }}
                      placeholder={td("projects.ext.pickSourcePlaceholder")}
                      aria-label={t("projects.linksTitle")}
                    />
                  </ToneInputGroup>
                  <div className="w-full sm:w-28 sm:shrink-0">
                    <ToneSelect
                      size="sm"
                      value={newLinkRelation}
                      onValueChange={(v) => setNewLinkRelation(v as LinkRelation)}
                      options={relationOptions}
                      aria-label={t("collab.relationLabel")}
                    />
                  </div>
                  <ToneInput
                    size="sm"
                    value={newLinkNote}
                    onChange={(e) => setNewLinkNote(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !isImeComposing(e)) {
                        e.preventDefault();
                        if (hasCandidateSourceInput) void handleAddLink(effectiveSourceRaw);
                      }
                    }}
                    placeholder={t("projects.linkNotePlaceholder")}
                    aria-label={t("projects.linkNotePlaceholder")}
                    wrapperClassName="sm:w-36 sm:shrink-0"
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2.5">
                    <TonePopover
                      open={sourcePickerOpen}
                      onOpenChange={setSourcePickerOpen}
                      align="start"
                      locale={toneLocale}
                      trigger={
                        <ToneButton
                          variant="secondary"
                          size="sm"
                          aria-label={td("projects.ext.pickSourcePlaceholder")}
                        >
                          <Search
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          {td("projects.ext.pickSourcePlaceholder").replace(/\.\.\.$/, "")}
                        </ToneButton>
                      }
                    >
                      <TonePopoverBody className="w-72 max-w-[calc(100vw-2rem)] space-y-2">
                        <ToneInput
                          size="sm"
                          value={sourcePickerQuery}
                          onChange={(e) => {
                            setNewLinkUri("");
                            setSourcePickerQuery(e.target.value);
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" && !isImeComposing(e)) {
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
                          <ToneScrollArea maxHeight="14rem" viewportClassName="space-y-0.5">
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
                                <span className="shrink-0 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-faint)]">
                                  {td(getSourceKindKey(item.kind))}
                                </span>
                              </ToneButton>
                            ))}
                          </ToneScrollArea>
                        )}
                      </TonePopoverBody>
                    </TonePopover>
                    <ToneSwitch
                      checked={newLinkPinned}
                      onCheckedChange={setNewLinkPinned}
                      label={t("projects.linkPinned")}
                    />
                  </div>
                  <ToneButton
                    variant="secondary"
                    size="sm"
                    loading={addingLink}
                    disabled={!hasCandidateSourceInput}
                    onClick={() => void handleAddLink(effectiveSourceRaw)}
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
                    const label = resolveUriDisplayLabel(link.target_uri, link.resolved_title);
                    return (
                      <div key={link.id} className="flex items-center justify-between gap-3 py-2.5">
                        <div className="min-w-0 flex-1 space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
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
                              <a
                                href={link.target_uri}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)] underline-offset-2 hover:underline"
                                title={link.target_uri}
                              >
                                {label}
                              </a>
                            )}
                            <ToneBadge tone="neutral">
                              {td(getRelationKey(link.relation))}
                            </ToneBadge>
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
                        <div className="flex shrink-0 items-center gap-0.5">
                          {isFdb && (
                            <ToneButton
                              variant="ghost"
                              size="icon-sm"
                              aria-label={td("projects.ext.previewSource")}
                              onClick={() => void handlePreviewSource(link)}
                              className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                            >
                              <Eye
                                className="h-3.5 w-3.5"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                            </ToneButton>
                          )}
                          <ToneButton
                            variant="ghost"
                            size="icon-sm"
                            loading={updatingLinkId === link.id}
                            aria-label={t("projects.linkPinned")}
                            onClick={() => void handleToggleLinkPinned(link)}
                            className={
                              link.pinned
                                ? "tone-touch-target text-[var(--tone-info-ink)] hover:bg-[var(--tone-bg-hover)]"
                                : "tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                            }
                          >
                            <Pin
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          </ToneButton>
                          <ToneButton
                            variant="ghost"
                            size="icon-sm"
                            aria-label={td("projects.ext.editLink")}
                            onClick={() => openEditLinkDialog(link)}
                            className="tone-touch-target text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                          >
                            <Edit3
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          </ToneButton>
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
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-4">
              <div className="flex flex-col gap-2.5">
                <div className="tone-no-scrollbar max-w-full overflow-x-auto pb-0.5">
                  <ToneSegmentedControl
                    aria-label={t("projects.memoriesTitle")}
                    size="sm"
                    options={memoryFilterOptions}
                    value={memoryFilter}
                    onChange={setMemoryFilter}
                  />
                </div>
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                  <ToneInputGroup size="sm" className="min-w-0 sm:flex-1">
                    <ToneInputGroupAddon align="inline-start">
                      <Search
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneInputGroupAddon>
                    <ToneInput
                      size="sm"
                      value={memorySearch}
                      onChange={(e) => setMemorySearch(e.target.value)}
                      placeholder={td("projects.ext.memorySearchPlaceholder")}
                      aria-label={td("projects.ext.memorySearchPlaceholder")}
                    />
                    {memorySearch && (
                      <ToneInputGroupAddon align="inline-end" className="bg-transparent px-1">
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          onClick={() => setMemorySearch("")}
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
                  <div className="w-full sm:w-36 sm:shrink-0">
                    <ToneSelect
                      size="sm"
                      value={memoryKindFilter}
                      onValueChange={setMemoryKindFilter}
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
                    const prevMem = mem.supersedes_id
                      ? memoryById.get(mem.supersedes_id)
                      : undefined;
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
                                    onClick={() => openProposeMemoryDialog(mem)}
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
                                    onClick={() => void handleArchiveMemory(mem.id)}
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
                            onApprove={() => void handleApproveMemory(mem.id)}
                            onReject={() => void handleRejectMemory(mem.id)}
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
                                onClick={() => openProposeMemoryDialog(mem)}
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
        </ToneTransitionPanel>
      </ToneScrollArea>
    </div>
  );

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
                            setPackOpen(false);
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
    [onNavigateUri, orderedPackSections, resolveUriDisplayLabel, t, td],
  );

  return (
    <div className="min-w-0 max-w-full space-y-4">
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
                onValueChange={(v) => setStatusFilter(v as StatusFilter)}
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
            {(projects.length > 0 || loadingList) && (
              <ToneButton
                variant={projects.length > 0 && !selectedProject ? "primary" : "secondary"}
                size="sm"
                className="tone-touch-target"
                onClick={openCreateDialog}
              >
                <Plus className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                {t("projects.newProject")}
              </ToneButton>
            )}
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
          </div>
        }
      />

      {error && (
        <ToneAlert
          tone="destructive"
          title={toneLocale === "zh" ? "项目操作失败" : "Project action failed"}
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

      {/* Split Layout: Tablet/Desktop Draggable Split Pane (>= md) / Mobile Drill-Down (< md) */}
      {isDesktopMd ? (
        <ToneSplitPane
          className="h-[calc(100dvh-11rem)] min-h-[420px]"
          defaultRatio={0.32}
          minFirstPx={220}
          minSecondPx={340}
          stackBelow={768}
          storageKey="fdbase-projects-split"
          collapsible="first"
          firstLabel={t("nav.projects")}
          secondLabel={selectedProject?.name}
          locale={toneLocale}
          firstClassName="overflow-hidden"
          secondClassName="overflow-hidden"
          first={projectListPane}
          second={projectWorkspacePane}
        />
      ) : mobileDetailOpen && selectedProject ? (
        <ToneCard radius="lg" className="min-h-[420px] min-w-0 max-w-full overflow-hidden">
          {projectWorkspacePane}
        </ToneCard>
      ) : (
        <ToneCard radius="lg" className="min-w-0 max-w-full overflow-hidden">
          {projectListPane}
        </ToneCard>
      )}

      {/* Inline Source Preview Drawer */}
      <ToneSheet
        open={previewState !== null}
        onClose={() => setPreviewState(null)}
        side="right"
        title={previewState?.title ?? td("projects.ext.previewSource")}
        locale={toneLocale}
        className="w-full max-w-full sm:max-w-xl"
        footer={
          previewState && onNavigateUri ? (
            <ToneButton
              variant="secondary"
              size="sm"
              onClick={() => {
                const uri = previewState.uri;
                setPreviewState(null);
                handleOpenCitationUrl(uri);
              }}
            >
              <ExternalLink
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {td("projects.ext.openOriginal")}
            </ToneButton>
          ) : undefined
        }
      >
        {previewState && (
          <div className="min-w-0 space-y-4">
            <div className="break-all font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              {previewState.uri}
            </div>
            {previewState.kind === "loading" ? (
              <ToneSkeleton variant="text" lines={6} />
            ) : previewState.kind === "error" ? (
              <ToneAlert
                tone="destructive"
                title={toneLocale === "zh" ? "无法预览来源" : "Source preview unavailable"}
              >
                {previewState.message}
              </ToneAlert>
            ) : previewState.kind === "markdown" ? (
              <div className="min-w-0 max-w-full [&_table]:block [&_table]:max-w-full [&_table]:overflow-x-auto">
                <SafeMarkdown
                  content={previewState.file.content}
                  onNavigateUri={onNavigateUri}
                  compact
                />
              </div>
            ) : previewState.kind === "text" ? (
              <ToneCodeBlock
                code={previewState.file.content}
                title={previewState.title}
                showLineNumbers
                maxHeight="65dvh"
                locale={toneLocale}
              />
            ) : previewState.kind === "sheet" ? (
              <ToneTable density="compact" stickyHeader wrapperClassName="max-h-[65dvh]">
                <ToneTableHeader>
                  <ToneTableRow>
                    {previewState.sheet.headers.map((h, i) => (
                      <ToneTableHead key={i} className="text-[length:var(--tone-text-xs)]">
                        {h}
                      </ToneTableHead>
                    ))}
                  </ToneTableRow>
                </ToneTableHeader>
                <ToneTableBody>
                  {previewState.sheet.rows.slice(0, 30).map((row, rIdx) => (
                    <ToneTableRow key={rIdx}>
                      {row.map((cell, cIdx) => (
                        <ToneTableCell key={cIdx} className="text-[length:var(--tone-text-xs)]">
                          {cell === null || cell === undefined ? "" : String(cell)}
                        </ToneTableCell>
                      ))}
                    </ToneTableRow>
                  ))}
                </ToneTableBody>
              </ToneTable>
            ) : previewState.kind === "table" ? (
              <ToneCard variant="subtle" radius="md" className="space-y-2 p-3.5">
                <p className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                  {previewState.table.name}
                </p>
                {previewState.table.description && (
                  <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-secondary)]">
                    {previewState.table.description}
                  </p>
                )}
                <div className="font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  {previewState.table.slug}
                </div>
              </ToneCard>
            ) : (
              <ToneEmptyState
                compact
                illustration="empty"
                title={td("projects.ext.previewUnsupported")}
              />
            )}
          </div>
        )}
      </ToneSheet>

      {/* Context Pack Preview Drawer */}
      <ToneSheet
        open={packOpen}
        onClose={() => setPackOpen(false)}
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
                setPackOpen(false);
                handleOpenInHub(packQuery.trim() || undefined);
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
                    onChange={(e) => setPackQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !isImeComposing(e)) {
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
                  variant="secondary"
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
                  onChange={(e) => setPackBudget(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !isImeComposing(e)) {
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
              title={toneLocale === "zh" ? "上下文打包失败" : "Context pack failed"}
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

      {/* Edit Link Dialog */}
      <ToneDialog
        open={editingLink !== null}
        onClose={() => {
          if (!savingLinkEdit) setEditingLink(null);
        }}
        closeDisabled={savingLinkEdit}
        title={td("projects.ext.editLink")}
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={savingLinkEdit}
              onClick={() => setEditingLink(null)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={savingLinkEdit}
              onClick={() => void handleSaveLinkEdit()}
            >
              {t("common.save")}
            </ToneButton>
          </>
        }
      >
        {editingLink && (
          <div className="space-y-4">
            <div className="break-all rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2 font-mono text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
              {editingLink.target_uri}
            </div>
            <div className="space-y-1.5">
              <ToneLabel htmlFor="edit-link-relation">{t("collab.relationLabel")}</ToneLabel>
              <ToneSelect
                id="edit-link-relation"
                value={editLinkRelation}
                onValueChange={(v) => setEditLinkRelation(v as LinkRelation)}
                options={relationOptions}
                aria-label={t("collab.relationLabel")}
              />
            </div>
            <div className="space-y-1.5">
              <ToneLabel htmlFor="edit-link-note" optionalLabel={t("common.optional")}>
                {t("projects.linkNotePlaceholder")}
              </ToneLabel>
              <ToneInput
                id="edit-link-note"
                value={editLinkNote}
                onChange={(e) => setEditLinkNote(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !isImeComposing(e)) {
                    e.preventDefault();
                    void handleSaveLinkEdit();
                  }
                }}
                placeholder={t("projects.linkNotePlaceholder")}
              />
            </div>
            <ToneSwitch
              checked={editLinkPinned}
              onCheckedChange={setEditLinkPinned}
              label={t("projects.linkPinned")}
            />
          </div>
        )}
      </ToneDialog>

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
          {createError && (
            <ToneAlert
              tone="destructive"
              title={toneLocale === "zh" ? "创建项目失败" : "Could not create project"}
              dismissible
              onDismiss={() => setCreateError(null)}
            >
              {createError}
            </ToneAlert>
          )}

          <div className="space-y-3">
            <ToneField
              htmlFor="proj-name"
              label={t("projects.dialog.name")}
              required
              invalid={Boolean(createError && !newName.trim())}
            >
              <ToneInput
                id="proj-name"
                value={newName}
                onChange={(e) => {
                  const val = e.target.value;
                  setNewName(val);
                  if (!slugTouched) {
                    setNewSlug(slugifyNameClient(val));
                  }
                  if (createError) setCreateError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !isImeComposing(e)) {
                    e.preventDefault();
                    void handleCreateProject();
                  }
                }}
                placeholder={t("projects.dialog.namePlaceholder")}
                error={Boolean(createError && !newName.trim())}
              />
            </ToneField>

            <ToneL2Disclosure
              label={t("l2.advancedIdentifier")}
              count={slugTouched && newSlug.trim() ? 1 : undefined}
              open={Boolean(newSlug.trim() && !PROJECT_SLUG_RE.test(newSlug.trim())) || undefined}
              locale={toneLocale}
            >
              <ToneField
                htmlFor="proj-slug"
                label={t("projects.dialog.slug")}
                optionalLabel={t("common.optional")}
                description={td("projects.ext.slugAutoHint")}
                invalid={Boolean(newSlug.trim() && !PROJECT_SLUG_RE.test(newSlug.trim()))}
              >
                <ToneInput
                  id="proj-slug"
                  value={newSlug}
                  onChange={(e) => {
                    setSlugTouched(true);
                    setNewSlug(e.target.value);
                    if (createError) setCreateError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !isImeComposing(e)) {
                      e.preventDefault();
                      void handleCreateProject();
                    }
                  }}
                  placeholder={t("projects.dialog.slugPlaceholder")}
                  className="font-mono"
                  error={Boolean(newSlug.trim() && !PROJECT_SLUG_RE.test(newSlug.trim()))}
                />
              </ToneField>
            </ToneL2Disclosure>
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

      {/* Propose / Revise Memory Dialog */}
      <ToneDialog
        open={proposeOpen}
        onClose={() => {
          if (!proposingMemory) setProposeOpen(false);
        }}
        closeDisabled={proposingMemory}
        title={
          memSupersedesId ? td("projects.ext.memoryReviseTitle") : t("projects.memoryDialog.title")
        }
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
          {proposeError && (
            <ToneAlert
              tone="destructive"
              title={toneLocale === "zh" ? "提交记忆失败" : "Could not submit memory"}
              dismissible
              onDismiss={() => setProposeError(null)}
            >
              {proposeError}
            </ToneAlert>
          )}

          {memSupersedesId && (
            <ToneCallout
              tone="info"
              icon={
                <GitBranch
                  className="h-3.5 w-3.5 shrink-0"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              }
            >
              {t("projects.memorySupersedes", { id: memSupersedesId.slice(0, 8) })}
            </ToneCallout>
          )}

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
                if (e.key === "Enter" && !isImeComposing(e)) {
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

          <div className="space-y-2">
            <ToneLabel htmlFor="mem-sources" optionalLabel={t("common.optional")}>
              {t("projects.memoryDialog.sourceLinks")}
            </ToneLabel>
            {links.length > 0 && (
              <div className="space-y-1">
                <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                  {td("projects.ext.memoryPickMounted")}
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {links.map((link) => {
                    const selected = selectedMemLinksSet.has(link.target_uri);
                    const label = resolveUriDisplayLabel(link.target_uri, link.resolved_title);
                    return (
                      <ToneButton
                        key={link.id}
                        variant="secondary"
                        size="xs"
                        aria-pressed={selected}
                        onClick={() => toggleMountedSourceInMemory(link.target_uri)}
                        className={
                          selected
                            ? "border-[var(--tone-accent)] bg-[var(--tone-accent-soft)] text-[var(--tone-ink)]"
                            : undefined
                        }
                      >
                        {selected ? (
                          <Check
                            className="h-3 w-3 shrink-0 text-[var(--tone-accent)]"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        ) : (
                          <Link2
                            className="h-3 w-3 shrink-0"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        )}
                        <span className="max-w-[180px] truncate">{label}</span>
                      </ToneButton>
                    );
                  })}
                </div>
              </div>
            )}
            <ToneTextarea
              id="mem-sources"
              rows={2}
              value={memSourceLinks}
              onChange={(e) => setMemSourceLinks(e.target.value)}
              placeholder="fdb://org-all/vfs/file/sop/quote.md"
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
            commitOpenInHub(action.prompt);
          }
        }}
        title={td("projects.ext.unsavedBriefTitle")}
        message={
          pendingLeaveAction?.kind === "openHub"
            ? td("projects.ext.unsavedBriefHubMessage")
            : td("projects.ext.unsavedBriefMessage")
        }
        confirmLabel={td("projects.ext.discardAndContinue")}
        cancelLabel={t("common.cancel")}
        destructive
        locale={toneLocale}
      />
    </div>
  );
}

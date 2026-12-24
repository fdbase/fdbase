import { api } from "../../api.ts";
import { buildFdbUri, parseFdbUri, type FdbNavigateHandler } from "../../lib/navigation.ts";
import type { ToneBadgeTone } from "@/components/ui/badge";
import type { ExtraDataKey } from "@/lib/locales/extra-data";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import type {
  ContextAuthority,
  ContextPackResponse,
  ContextPackSection,
  FileContent,
  ProjectItem,
  ProjectMemoryKind,
  ProjectStatus,
  SheetPreviewResponse,
  SpaceSummary,
  TableSummary,
} from "@/types";

export interface ProjectsViewProps {
  spaces: SpaceSummary[];
  selectedSpaceSlug: string;
  currentUserId?: string;
  onSelectSpace: (slug: string) => void;
  onNavigateUri?: FdbNavigateHandler;
  initialTargetId?: string;
  onInitialTargetHandled?: () => void;
  onSelectedProjectChange?: (projectId: string | null) => void;
}

export type ProjectDetailTab = "overview" | "sources" | "memory";
export type MemoryFilter = "all" | "proposed" | "active" | "stale" | "rejected";
export type StatusFilter = "all" | ProjectStatus;
export type LinkRelation =
  | "source"
  | "deliverable"
  | "decision"
  | "reference"
  | "task"
  | "stakeholder";

export interface PickableSource {
  uri: string;
  title: string;
  kind: "file" | "table" | "meeting";
}

export type InlineSourcePreviewState =
  | { kind: "loading"; uri: string; title: string }
  | { kind: "markdown"; uri: string; title: string; file: FileContent }
  | { kind: "text"; uri: string; title: string; file: FileContent }
  | { kind: "sheet"; uri: string; title: string; sheet: SheetPreviewResponse }
  | { kind: "table"; uri: string; title: string; table: TableSummary }
  | { kind: "unsupported"; uri: string; title: string }
  | { kind: "error"; uri: string; title: string; message: string };

export type PendingProjectLeaveAction =
  | { kind: "switch"; project: ProjectItem }
  | { kind: "openHub"; prompt?: string };

export const PROJECT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export const CANONICAL_PACK_SECTIONS = [
  "brief",
  "decisions",
  "constraints",
  "glossary",
  "sources",
  "sessions",
  "tasks",
] as const;

const CANONICAL_PACK_SECTION_SET: ReadonlySet<string> = new Set(CANONICAL_PACK_SECTIONS);
const HTTPS_PREFIX_RE = /^https:\/\//i;
const FDB_PREFIX_RE = /^fdb:\/\//i;

export const LINK_RELATIONS: ReadonlyArray<LinkRelation> = [
  "source",
  "deliverable",
  "decision",
  "reference",
  "task",
  "stakeholder",
];

export const MEMORY_KINDS: ReadonlyArray<ProjectMemoryKind> = [
  "decision",
  "constraint",
  "fact",
  "glossary",
  "stakeholder",
  "lesson",
  "open_question",
];

export function slugifyNameClient(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "";
  let out = "";
  let lastDash = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    let code = trimmed.charCodeAt(i);
    if (code >= 65 && code <= 90) code += 32; // ASCII A-Z -> a-z
    if ((code >= 97 && code <= 122) || (code >= 48 && code <= 57)) {
      out += String.fromCharCode(code);
      lastDash = false;
    } else if (code === 45 || code === 95 || code === 32 || code === 47 || code === 46) {
      if (out.length > 0 && !lastDash) {
        out += "-";
        lastDash = true;
      }
    }
    if (out.length >= 48) break;
  }
  return lastDash ? out.slice(0, -1) : out;
}

export function normalizeProjectTargetUri(raw: string, fallbackSpaceSlug: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  if (HTTPS_PREFIX_RE.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      if (u.protocol !== "https:" || !u.host || u.username || u.password) return null;
      return trimmed;
    } catch {
      return null;
    }
  }

  if (FDB_PREFIX_RE.test(trimmed)) {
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
    const hashIdx = canonical.indexOf("#", 6);
    const end = hashIdx === -1 ? canonical.length : hashIdx;
    let segments = 0;
    let inSeg = false;
    for (let i = 6; i < end; i += 1) {
      if (canonical.charCodeAt(i) === 47) {
        inSeg = false;
      } else if (!inSeg) {
        inSeg = true;
        segments += 1;
        if (segments >= 4) return canonical;
      }
    }
    return null;
  }

  return null;
}

export async function listSpaceFilesRecursive(
  spaceSlug: string,
  signal?: AbortSignal,
): Promise<Array<{ rel_path: string; name: string }>> {
  const out: Array<{ rel_path: string; name: string }> = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: "", depth: 0 }];
  let head = 0;
  const visited = new Set<string>([""]);
  const maxDirs = 24;
  const maxDepth = 3;
  const maxConcurrency = 6;
  const reqOpts = signal ? { signal } : undefined;

  while (head < queue.length && !signal?.aborted) {
    const batchEnd = Math.min(queue.length, head + maxConcurrency);
    const batch = queue.slice(head, batchEnd);
    head = batchEnd;

    const results = await Promise.all(
      batch.map((current) =>
        api.listSpaceFiles(spaceSlug, current.dir, reqOpts).catch(() => ({ items: [] })),
      ),
    );
    if (signal?.aborted) break;

    for (let b = 0; b < batch.length; b += 1) {
      const current = batch[b]!;
      const items = results[b]?.items;
      if (!items) continue;
      for (let i = 0; i < items.length; i += 1) {
        const entry = items[i]!;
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
  }
  return out;
}

export function projectStatusTone(status: string): ToneBadgeTone {
  if (status === "paused") return "warning";
  if (status === "archived") return "neutral";
  return "success";
}

export function getProjectStatusKey(status: string): TranslationKey {
  if (status === "paused") return "projects.status.paused";
  if (status === "archived" || status === "completed") return "projects.status.archived";
  return "projects.status.active";
}

export function getRelationKey(relation?: string): ExtraDataKey {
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

export function getMemberRoleKey(role: string): ExtraDataKey | null {
  if (role === "owner") return "projects.ext.roleOwner";
  if (role === "editor") return "projects.ext.roleEditor";
  if (role === "viewer") return "projects.ext.roleViewer";
  return null;
}

export function getSourceKindKey(kind: PickableSource["kind"]): ExtraDataKey {
  if (kind === "table") return "projects.ext.sourceKind.table";
  if (kind === "meeting") return "projects.ext.sourceKind.meeting";
  return "projects.ext.sourceKind.file";
}

export function memoryStatusTone(status: string): ToneBadgeTone {
  if (status === "active") return "success";
  if (status === "proposed") return "warning";
  if (status === "rejected") return "destructive";
  return "neutral";
}

export function authorityTone(authority?: ContextAuthority): ToneBadgeTone {
  if (authority === "human") return "info";
  if (authority === "agent") return "ai";
  return "neutral";
}

export function getMemoryKindKey(kind: string): TranslationKey | null {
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

export function getMemoryStatusKey(status: string): TranslationKey | null {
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

export function getSectionLabelKey(name: string): TranslationKey | null {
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

export function buildOrderedPackSections(
  packResult: ContextPackResponse | null,
): ContextPackSection[] {
  if (!packResult) return [];
  const sections = packResult.sections;
  const byName = new Map<string, ContextPackSection>();
  const extras: ContextPackSection[] = [];
  for (let i = 0; i < sections.length; i += 1) {
    const s = sections[i]!;
    if (CANONICAL_PACK_SECTION_SET.has(s.name)) {
      byName.set(s.name, s);
    } else {
      extras.push(s);
    }
  }
  const ordered: ContextPackSection[] = [];
  for (let i = 0; i < CANONICAL_PACK_SECTIONS.length; i += 1) {
    const name = CANONICAL_PACK_SECTIONS[i]!;
    ordered.push(
      byName.get(name) ?? {
        name,
        items: [],
        used_tokens: 0,
        budget_tokens: 0,
      },
    );
  }
  for (let i = 0; i < extras.length; i += 1) {
    ordered.push(extras[i]!);
  }
  return ordered;
}

export function computePackBudgetPercent(packResult: ContextPackResponse | null): number {
  if (!packResult || !packResult.manifest.budget_tokens) return 0;
  return Math.min(
    100,
    Math.round((packResult.manifest.used_tokens / packResult.manifest.budget_tokens) * 100),
  );
}

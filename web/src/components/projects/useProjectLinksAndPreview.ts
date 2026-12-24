import { useMemo, useState, type Dispatch, type SetStateAction } from "react";

import { api } from "@/api";
import type { ToneCitationSource } from "@/components/tone/sources-bar";
import { toneToast } from "@/components/ui/toaster";
import type { useDataT } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import type { useI18n } from "@/lib/i18n";
import { parseFdbUri, type FdbNavigateHandler } from "@/lib/navigation";
import type { ContextPackResponse, ProjectItem, ProjectLink } from "@/types";

import {
  getRelationKey,
  normalizeProjectTargetUri,
  type InlineSourcePreviewState,
  type LinkRelation,
  type PickableSource,
} from "./project-utils";

interface UseProjectLinksAndPreviewArgs {
  activeSpaceSlug: string;
  selectedProject: ProjectItem | null;
  links: ProjectLink[];
  setLinks: Dispatch<SetStateAction<ProjectLink[]>>;
  setDetailError: Dispatch<SetStateAction<string | null>>;
  setPackResult: Dispatch<SetStateAction<ContextPackResponse | null>>;
  setPreviewState: Dispatch<SetStateAction<InlineSourcePreviewState | null>>;
  editingLink: ProjectLink | null;
  setEditingLink: Dispatch<SetStateAction<ProjectLink | null>>;
  sourceCandidates: PickableSource[];
  resolveUriDisplayLabel: (uri: string, resolvedTitle?: string) => string;
  onNavigateUri?: FdbNavigateHandler;
  t: ReturnType<typeof useI18n>["t"];
  td: ReturnType<typeof useDataT>;
}

export function useProjectLinksAndPreview({
  activeSpaceSlug,
  selectedProject,
  links,
  setLinks,
  setDetailError,
  setPackResult,
  setPreviewState,
  editingLink,
  setEditingLink,
  sourceCandidates,
  resolveUriDisplayLabel,
  onNavigateUri,
  t,
  td,
}: UseProjectLinksAndPreviewArgs) {
  const [sourcePickerOpen, setSourcePickerOpen] = useState(false);
  const [sourcePickerQuery, setSourcePickerQuery] = useState("");
  const [newLinkUri, setNewLinkUri] = useState("");
  const [newLinkRelation, setNewLinkRelation] = useState<LinkRelation>("source");
  const [newLinkNote, setNewLinkNote] = useState("");
  const [newLinkPinned, setNewLinkPinned] = useState(false);
  const [addingLink, setAddingLink] = useState(false);
  const [updatingLinkId, setUpdatingLinkId] = useState<string | null>(null);
  const [removingLinkId, setRemovingLinkId] = useState<string | null>(null);

  const [editLinkRelation, setEditLinkRelation] = useState<LinkRelation>("source");
  const [editLinkNote, setEditLinkNote] = useState("");
  const [editLinkPinned, setEditLinkPinned] = useState(false);
  const [savingLinkEdit, setSavingLinkEdit] = useState(false);

  const filteredSourceCandidates = useMemo(() => {
    const existingUris = new Set(links.map((l) => l.target_uri));
    const q = sourcePickerQuery.trim().toLowerCase();
    const available = sourceCandidates.filter((c) => !existingUris.has(c.uri));
    if (!q) return available.slice(0, 8);
    return available
      .filter((c) => c.title.toLowerCase().includes(q) || c.uri.toLowerCase().includes(q))
      .slice(0, 12);
  }, [links, sourceCandidates, sourcePickerQuery]);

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

  return {
    sourcePickerOpen,
    setSourcePickerOpen,
    sourcePickerQuery,
    setSourcePickerQuery,
    newLinkUri,
    setNewLinkUri,
    newLinkRelation,
    setNewLinkRelation,
    newLinkNote,
    setNewLinkNote,
    newLinkPinned,
    setNewLinkPinned,
    addingLink,
    updatingLinkId,
    removingLinkId,
    filteredSourceCandidates,
    effectiveSourceRaw,
    hasCandidateSourceInput,
    linkCitationSources,
    handleAddLink,
    handleToggleLinkPinned,
    openEditLinkDialog,
    editLinkRelation,
    setEditLinkRelation,
    editLinkNote,
    setEditLinkNote,
    editLinkPinned,
    setEditLinkPinned,
    savingLinkEdit,
    handleSaveLinkEdit,
    handleRemoveLink,
    handlePreviewSource,
    handleOpenCitationUrl,
  };
}

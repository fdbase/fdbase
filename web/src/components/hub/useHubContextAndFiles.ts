import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import type { ToneModelOption } from "@/components/ui/model-switcher";
import type { ToneMentionChip, TonePromptAttachment } from "@/components/ui/prompt-composer";
import { toneToast } from "@/components/ui/toaster";
import { formatHumanError } from "@/lib/human-error";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import { buildFdbUri, formatFdbUriLabel, parseFdbUri } from "@/lib/navigation";
import type { AgentProfile, FileEntry } from "@/types";

import type { ActiveChat } from "./hub-types";
import { buildHubContextTrayItems, computeHubTokenTelemetry, formatByteSize } from "./hub-utils";

export interface UseHubContextAndFilesOptions {
  selectedSpaceSlug: string;
  selectedSpaceName: string;
  activeChat: ActiveChat | null;
  activeProjectId: string | null;
  activeProjectName: string | null;
  activeEmployeeLabel: string;
  modelOptions: ReadonlyArray<ToneModelOption>;
  activeModelValue: string;
  agentProfiles: ReadonlyArray<AgentProfile>;
  toneLocale: "zh" | "en";
  onCompactContext: () => Promise<void>;
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string;
}

export function useHubContextAndFiles({
  selectedSpaceSlug,
  selectedSpaceName,
  activeChat,
  activeProjectId,
  activeProjectName,
  activeEmployeeLabel,
  modelOptions,
  activeModelValue,
  agentProfiles,
  toneLocale,
  onCompactContext,
  t,
}: UseHubContextAndFilesOptions) {
  const filesReqSeqRef = useRef(0);
  const filesAbortRef = useRef<AbortController | null>(null);
  const attachmentInputRef = useRef<HTMLInputElement | null>(null);

  const [contextPickerOpen, setContextPickerOpen] = useState(false);
  const [contextSearch, setContextSearch] = useState("");
  const [contextSearchState, setContextSearchState] = useState<{
    key: string;
    hits: Array<{ uri: string; label: string; kind: string }>;
  }>({ key: "", hits: [] });
  const [rawSpaceFiles, setRawSpaceFiles] = useState<FileEntry[]>([]);
  const [filesLoadedForSpace, setFilesLoadedForSpace] = useState<string | null>(null);
  const [loadingFilesForSpace, setLoadingFilesForSpace] = useState<string | null>(null);
  const [selectedMentions, setSelectedMentions] = useState<
    Array<ToneMentionChip & { uri: string }>
  >([]);
  const [composerAttachments, setComposerAttachments] = useState<
    Array<TonePromptAttachment & { uri: string }>
  >([]);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  const [contextTrayOpen, setContextTrayOpen] = useState(false);
  const [disabledContextIds, setDisabledContextIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const spaceFiles = useMemo(
    () => (filesLoadedForSpace === selectedSpaceSlug ? rawSpaceFiles : []),
    [filesLoadedForSpace, rawSpaceFiles, selectedSpaceSlug],
  );
  const loadingFiles = loadingFilesForSpace === selectedSpaceSlug;

  useEffect(() => {
    filesReqSeqRef.current += 1;
    filesAbortRef.current?.abort();
    filesAbortRef.current = null;
    return () => {
      filesAbortRef.current?.abort();
    };
  }, [selectedSpaceSlug]);

  const fetchSpaceFiles = useCallback(
    (force = false) => {
      const targetSlug = selectedSpaceSlug;
      if (!targetSlug) return;
      if (!force && filesLoadedForSpace === targetSlug) return;
      filesAbortRef.current?.abort();
      const controller = new AbortController();
      filesAbortRef.current = controller;
      const reqSeq = ++filesReqSeqRef.current;
      setLoadingFilesForSpace(targetSlug);
      api
        .listSpaceFiles(targetSlug, "", { signal: controller.signal })
        .then((res) => {
          if (reqSeq !== filesReqSeqRef.current) return;
          setRawSpaceFiles((res.items ?? []).filter((f) => !f.is_dir));
          setFilesLoadedForSpace(targetSlug);
        })
        .catch((err: unknown) => {
          if (reqSeq !== filesReqSeqRef.current || isAbortError(err)) return;
          setRawSpaceFiles([]);
        })
        .finally(() => {
          if (reqSeq === filesReqSeqRef.current) {
            setLoadingFilesForSpace((prev) => (prev === targetSlug ? null : prev));
          }
        });
    },
    [filesLoadedForSpace, selectedSpaceSlug],
  );

  const mentionCandidates = useMemo<ReadonlyArray<ToneMentionChip>>(
    () => [
      ...agentProfiles.map((prof) => ({
        id: `agent:${prof.id}`,
        label: prof.name,
        kind: "agent" as const,
      })),
      ...spaceFiles.slice(0, 30).map((f) => ({
        id: f.rel_path,
        label: f.rel_path,
        kind: "file" as const,
      })),
    ],
    [agentProfiles, spaceFiles],
  );

  const handleContextPickerOpenChange = useCallback(
    (next: boolean) => {
      setContextPickerOpen(next);
      if (next) {
        fetchSpaceFiles(true);
      } else {
        setContextSearch("");
        setContextSearchState({ key: "", hits: [] });
      }
    },
    [fetchSpaceFiles],
  );

  const contextSearchTrimmed = contextSearch.trim();
  const contextSearchKey = contextSearchTrimmed
    ? `${selectedSpaceSlug}:${contextSearchTrimmed}`
    : "";
  const contextSearchHits =
    contextSearchKey && contextSearchState.key === contextSearchKey ? contextSearchState.hits : [];
  const searchingContext =
    contextPickerOpen && Boolean(contextSearchKey) && contextSearchState.key !== contextSearchKey;

  useEffect(() => {
    if (!contextPickerOpen || !contextSearchKey) return;
    let active = true;
    const controller = new AbortController();
    const q = contextSearchTrimmed;
    const reqKey = contextSearchKey;
    const timer = window.setTimeout(() => {
      api
        .globalSearch(q, {
          types: ["file", "table", "meeting"],
          limit: 20,
          signal: controller.signal,
        })
        .then((res) => {
          if (!active) return;
          const hits = (res.items ?? [])
            .filter((hit) => {
              if (!hit.uri) return false;
              const parsed = parseFdbUri(hit.uri);
              if (hit.space_slug && hit.space_slug !== selectedSpaceSlug) return false;
              if (parsed?.spaceSlug && parsed.spaceSlug !== selectedSpaceSlug) return false;
              return true;
            })
            .map((hit) => ({
              uri: hit.uri,
              label: hit.title || formatFdbUriLabel(hit.uri),
              kind: hit.type || "file",
            }));
          setContextSearchState({ key: reqKey, hits });
        })
        .catch(() => {
          if (active) setContextSearchState({ key: reqKey, hits: [] });
        });
    }, 180);
    return () => {
      active = false;
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [contextPickerOpen, contextSearchKey, contextSearchTrimmed, selectedSpaceSlug]);

  const insertResourceMention = useCallback((uri: string, label: string) => {
    setSelectedMentions((prev) => {
      if (prev.some((item) => item.uri === uri || item.id === uri)) return prev;
      return [...prev, { id: uri, label, kind: "file", uri }];
    });
    setContextPickerOpen(false);
    setContextSearch("");
  }, []);

  const insertFileReferenceByPath = useCallback(
    (relPath: string) => {
      const uri = buildFdbUri({ spaceSlug: selectedSpaceSlug, kind: "file", target: relPath });
      setSelectedMentions((prev) => {
        if (prev.some((item) => item.id === relPath || item.uri === uri)) return prev;
        return [...prev, { id: relPath, label: relPath, kind: "file", uri }];
      });
      setContextPickerOpen(false);
      setContextSearch("");
    },
    [selectedSpaceSlug],
  );

  const handleUploadAttachmentFiles = useCallback(
    async (files: FileList | File[] | null) => {
      const list = files ? Array.from(files) : [];
      if (list.length === 0 || uploadingAttachment) return;
      setUploadingAttachment(true);
      try {
        for (const file of list) {
          const safeName = file.name.replace(/[\\/]+/g, "_");
          const targetPath = `uploads/${Date.now()}-${safeName}`;
          const init = await api.initUpload(selectedSpaceSlug, {
            path: targetPath,
            size_bytes: file.size,
            mime_type: file.type || "application/octet-stream",
          });
          const partSize = init.part_size > 0 ? init.part_size : 4 * 1024 * 1024;
          const totalParts = Math.max(1, Math.ceil(file.size / partSize));
          for (let part = 1; part <= totalParts; part += 1) {
            const start = (part - 1) * partSize;
            const end = Math.min(file.size, part * partSize);
            await api.uploadPart(selectedSpaceSlug, init.upload_id, part, file.slice(start, end));
          }
          const completed = await api.completeUpload(selectedSpaceSlug, init.upload_id);
          const relPath = completed.file?.rel_path || completed.rel_path || targetPath;
          const uri = buildFdbUri({ spaceSlug: selectedSpaceSlug, kind: "file", target: relPath });
          const kind: TonePromptAttachment["kind"] = file.type.startsWith("image/")
            ? "image"
            : file.type.startsWith("audio/")
              ? "audio"
              : "file";
          setComposerAttachments((prev) => [
            ...prev,
            { id: relPath, name: file.name, kind, size: formatByteSize(file.size), uri },
          ]);
          toneToast.success(t("hub.attachmentReadyToast", { name: file.name }));
        }
        setFilesLoadedForSpace(null);
      } catch (err) {
        toneToast.error(formatHumanError(err, t, "hub.sendFailed").message);
      } finally {
        setUploadingAttachment(false);
        if (attachmentInputRef.current) attachmentInputRef.current.value = "";
      }
    },
    [selectedSpaceSlug, t, uploadingAttachment],
  );

  const handlePickAttachmentFiles = useCallback(() => {
    if (typeof document === "undefined") return;
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = true;
    attachmentInputRef.current = input;
    input.onchange = () => void handleUploadAttachmentFiles(input.files);
    input.click();
  }, [handleUploadAttachmentFiles]);

  const tokenTelemetry = useMemo(
    () =>
      computeHubTokenTelemetry({
        activeChat,
        modelOptions,
        activeModelValue,
        activeProjectId,
        selectedMentions,
        composerAttachments,
        disabledContextIds,
      }),
    [
      activeChat,
      activeModelValue,
      activeProjectId,
      composerAttachments,
      disabledContextIds,
      modelOptions,
      selectedMentions,
    ],
  );

  const contextTrayItems = useMemo(
    () =>
      buildHubContextTrayItems({
        activeChat,
        selectedSpaceName,
        activeEmployeeLabel,
        activeProjectId,
        activeProjectName,
        selectedMentions,
        composerAttachments,
        disabledContextIds,
        historyAndOutputTokens: tokenTelemetry.breakdown.history + tokenTelemetry.breakdown.output,
        toneLocale,
      }),
    [
      activeChat,
      activeEmployeeLabel,
      activeProjectId,
      activeProjectName,
      composerAttachments,
      disabledContextIds,
      selectedMentions,
      selectedSpaceName,
      tokenTelemetry.breakdown.history,
      tokenTelemetry.breakdown.output,
      toneLocale,
    ],
  );

  const handleToggleContextItem = useCallback((id: string, enabled: boolean) => {
    setDisabledContextIds((prev) => {
      const next = new Set(prev);
      if (enabled) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const handleRemoveContextItem = useCallback((id: string) => {
    if (id.startsWith("mention:")) {
      const rawId = id.slice("mention:".length);
      setSelectedMentions((prev) => prev.filter((m) => m.id !== rawId));
    } else if (id.startsWith("att:")) {
      const rawId = id.slice("att:".length);
      setComposerAttachments((prev) => prev.filter((a) => a.id !== rawId));
    }
    setDisabledContextIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }, []);

  const handlePruneContext = useCallback(() => {
    setSelectedMentions((prev) => prev.filter((m) => !disabledContextIds.has(`mention:${m.id}`)));
    setComposerAttachments((prev) => prev.filter((a) => !disabledContextIds.has(`att:${a.id}`)));
    setDisabledContextIds(new Set());
    if (activeChat && activeChat.backend === "conversations" && activeChat.messages.length >= 4) {
      void onCompactContext();
    }
  }, [activeChat, disabledContextIds, onCompactContext]);

  return {
    contextPickerOpen,
    setContextPickerOpen,
    contextSearch,
    setContextSearch,
    contextSearchHits,
    searchingContext,
    spaceFiles,
    filesLoadedForSpace,
    loadingFiles,
    fetchSpaceFiles,
    mentionCandidates,
    handleContextPickerOpenChange,
    insertResourceMention,
    insertFileReferenceByPath,
    selectedMentions,
    setSelectedMentions,
    composerAttachments,
    setComposerAttachments,
    uploadingAttachment,
    handleUploadAttachmentFiles,
    handlePickAttachmentFiles,
    contextTrayOpen,
    setContextTrayOpen,
    disabledContextIds,
    setDisabledContextIds,
    tokenTelemetry,
    contextTrayItems,
    handleToggleContextItem,
    handleRemoveContextItem,
    handlePruneContext,
  };
}

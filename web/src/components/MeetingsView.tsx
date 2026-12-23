import {
  ArrowLeft,
  AudioLines,
  Bot,
  Copy,
  Download,
  Flame,
  Link2,
  Mic,
  MoreHorizontal,
  PenLine,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
  Upload,
} from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import { MeetingAnalysisTabs } from "@/components/meetings/MeetingAnalysisTabs";
import { MeetingStageBanner } from "@/components/meetings/MeetingStageBanner";
import { MeetingTranscriptPane } from "@/components/meetings/MeetingTranscriptPane";
import {
  buildExportMarkdown,
  buildExportSrt,
  buildExportVtt,
  computeSilenceRanges,
  findClosestSegmentIndex,
  normalizeTranscriptSegments,
  parseTimestampToMs,
  triggerBlobDownload,
} from "@/components/meetings/meeting-utils";
import { TonePageHeader } from "@/components/tone/page-header";
import { ToneAlert } from "@/components/ui/alert";
import {
  ToneAudioPlayer,
  type ToneAudioChapterMarker,
  type ToneAudioPlayerHandle,
} from "@/components/ui/audio-player";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDropdownMenu, type ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneListCell, ToneListGroup } from "@/components/ui/list-cell";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { toneToast } from "@/components/ui/toaster";
import { ToneToolbar, ToneToolbarButton } from "@/components/ui/toolbar";
import { ToneTooltip } from "@/components/ui/tooltip";
import {
  MeetingsWaveIllustration,
  SearchRadarIllustration,
} from "@/components/visuals/WorkspaceIllustrations";
import { useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";
import type {
  CreateMeetingActionItemRequest,
  MeetingActionItem,
  MeetingASRStatus,
  MeetingItem,
  MeetingKeyword,
  MeetingRule,
  ProjectItem,
  SpaceSummary,
  TableSummary,
} from "@/types";

const LazyMeetingLiveRecorderDialog = lazy(() =>
  import("@/components/meetings/MeetingLiveRecorderDialog").then((m) => ({
    default: m.MeetingLiveRecorderDialog,
  })),
);

const LazyMeetingModals = lazy(() =>
  import("@/components/meetings/MeetingModals").then((m) => ({
    default: m.MeetingModals,
  })),
);

const LazyCollabDrawer = lazy(() =>
  import("@/components/CollabDrawer").then((m) => ({
    default: m.CollabDrawer,
  })),
);

interface MeetingsViewProps {
  spaces: SpaceSummary[];
  selectedSpaceSlug: string;
  currentUserId?: string;
  onSelectSpace: (slug: string) => void;
  onNavigateUri?: FdbNavigateHandler;
  initialTargetId?: string;
  initialTimestamp?: string;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROCESSING_STATUSES = new Set(["uploaded", "transcribing", "analyzing"]);

function getSourceTranslationKey(source: string): TranslationKey | null {
  switch (source) {
    case "upload":
      return "meetings.source.upload";
    case "im_import":
      return "meetings.source.im_import";
    case "audio_ingest":
      return "meetings.source.audio_ingest";
    case "desktop_dual_track":
      return "meetings.source.desktop_dual_track";
    default:
      return null;
  }
}

function extractAudioPath(meeting: MeetingItem | null): string | null {
  if (!meeting?.summary_json) return null;
  const raw =
    meeting.summary_json.audio_rel_path ??
    meeting.summary_json.media_path ??
    meeting.summary_json.audio_path;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

function extractRelPathFromRouteHint(routeHint?: string): string | null {
  if (!routeHint) return null;
  const qIdx = routeHint.indexOf("?");
  if (qIdx < 0) return null;
  const queryPart = routeHint.slice(qIdx + 1).split("#")[0];
  const fileParam = new URLSearchParams(queryPart).get("file");
  return fileParam && fileParam.trim() ? fileParam.trim() : null;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest("[contenteditable='true'], [role='dialog'], [role='textbox']"));
}

function safeFileSlug(title: string): string {
  return title.replace(/[^\w\u4e00-\u9fa5-]+/g, "-") || "meeting";
}

export function MeetingsView({
  spaces,
  selectedSpaceSlug,
  currentUserId,
  onSelectSpace,
  onNavigateUri,
  initialTargetId,
  initialTimestamp,
}: MeetingsViewProps) {
  const { toneLocale, t } = useI18n();
  const td = useDataT();
  const activeSpaceSlug = selectedSpaceSlug || spaces[0]?.slug || "org-all";

  const [meetings, setMeetings] = useState<MeetingItem[]>([]);
  const [meetingSearch, setMeetingSearch] = useState("");
  const [rules, setRules] = useState<MeetingRule[]>([]);
  const [spaceTables, setSpaceTables] = useState<TableSummary[]>([]);
  const [spaceProjects, setSpaceProjects] = useState<ProjectItem[]>([]);
  const [asrStatus, setAsrStatus] = useState<MeetingASRStatus | null>(null);
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [retryAction, setRetryAction] = useState<(() => void) | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(initialTargetId ?? null);

  // Mobile navigation & pane toggle
  const [mobileDetailOpen, setMobileDetailOpen] = useState(Boolean(initialTargetId));
  const [mobilePane, setMobilePane] = useState<"transcript" | "analysis">("transcript");

  // Co-writing & AI analysis state
  const [notesDraft, setNotesDraft] = useState("");
  const [savingNotes, setSavingNotes] = useState(false);
  const [selectedTemplateValue, setSelectedTemplateValue] = useState<string>("preset:general");
  const [includeAttachments, setIncludeAttachments] = useState(true);
  const [enhancing, setEnhancing] = useState(false);
  const [retryingTranscribe, setRetryingTranscribe] = useState(false);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  const [updatingActionKey, setUpdatingActionKey] = useState<string | null>(null);

  // Audio-text sync state
  const audioPlayerRef = useRef<ToneAudioPlayerHandle | null>(null);
  const [audioTimeSec, setAudioTimeSec] = useState(0);
  const [audioPlaying, setAudioPlaying] = useState(false);
  const [skipSilence, setSkipSilence] = useState(false);
  const [pinnedSegmentId, setPinnedSegmentId] = useState<string | null>(null);
  const [activeKeyword, setActiveKeyword] = useState<MeetingKeyword | null>(null);
  const [resolvedAudioPaths, setResolvedAudioPaths] = useState<Record<string, string>>({});

  // Lazy modals & drawers
  const [recorderOpen, setRecorderOpen] = useState(false);
  const [recorderMounted, setRecorderMounted] = useState(false);
  const [modalsMounted, setModalsMounted] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [transcribeOpen, setTranscribeOpen] = useState(false);
  const [rulesOpen, setRulesOpen] = useState(false);
  const [recipeOpen, setRecipeOpen] = useState(false);
  const [renameOpen, setRenameOpen] = useState(false);
  const [pushActionTarget, setPushActionTarget] = useState<MeetingActionItem | null>(null);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [deletingMeeting, setDeletingMeeting] = useState(false);
  const [collabOpen, setCollabOpen] = useState(false);
  const [collabMounted, setCollabMounted] = useState(false);
  const [pendingSwitchMeeting, setPendingSwitchMeeting] = useState<MeetingItem | null>(null);

  const loading = loadedKey !== `${activeSpaceSlug}:${refreshTick}`;
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  const selectedIdRef = useRef<string | null>(selectedId);
  useEffect(() => {
    selectedIdRef.current = selectedId;
  }, [selectedId]);

  const notesDraftRef = useRef(notesDraft);
  useEffect(() => {
    notesDraftRef.current = notesDraft;
  }, [notesDraft]);

  const savedNotesByIdRef = useRef<Record<string, string>>({});
  const appliedInitialTargetRef = useRef<string | undefined>(undefined);

  const loadWorkspaceData = useCallback(() => {
    setError(null);
    setRetryAction(null);
    setRefreshTick((tick) => tick + 1);
  }, []);

  // Load workspace meetings, rules, tables, projects, and ASR status
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const key = `${activeSpaceSlug}:${refreshTick}`;

    Promise.all([
      api.listMeetings(activeSpaceSlug, { signal: controller.signal }),
      api.listMeetingRules(activeSpaceSlug, { signal: controller.signal }).catch(() => []),
      api.listTables(activeSpaceSlug, { signal: controller.signal }).catch(() => []),
      api.listProjects(activeSpaceSlug, { signal: controller.signal }).catch(() => []),
      api.getMeetingASRStatus({ signal: controller.signal }).catch(() => null),
    ])
      .then(([meetingList, ruleList, tableList, projectList, asr]) => {
        if (!active) return;
        setMeetings((prev) => {
          const prevById = new Map(prev.map((m) => [m.id, m]));
          return meetingList.map((item) => {
            const existing = prevById.get(item.id);
            if (!existing) return item;
            return {
              ...item,
              attachments:
                item.attachments && item.attachments.length > 0
                  ? item.attachments
                  : (existing.attachments ?? []),
              segments:
                item.segments && item.segments.length > 0
                  ? item.segments
                  : (existing.segments ?? []),
              chapters:
                item.chapters && item.chapters.length > 0
                  ? item.chapters
                  : (existing.chapters ?? []),
              keywords:
                item.keywords && item.keywords.length > 0
                  ? item.keywords
                  : (existing.keywords ?? []),
              transcript_md: item.transcript_md || existing.transcript_md,
            };
          });
        });
        setRules(ruleList);
        setSpaceTables(tableList);
        setSpaceProjects(projectList);
        setAsrStatus(asr);
        setError(null);
        setRetryAction(null);

        const prevSelected = selectedIdRef.current;
        let nextSelected: MeetingItem | null = null;
        if (
          initialTargetId &&
          appliedInitialTargetRef.current !== initialTargetId &&
          meetingList.some((m) => m.id === initialTargetId)
        ) {
          appliedInitialTargetRef.current = initialTargetId;
          nextSelected = meetingList.find((m) => m.id === initialTargetId) ?? null;
          setMobileDetailOpen(true);
        } else if (prevSelected && meetingList.some((m) => m.id === prevSelected)) {
          nextSelected = meetingList.find((m) => m.id === prevSelected) ?? null;
        } else {
          nextSelected = meetingList[0] ?? null;
        }

        const nextId = nextSelected?.id ?? null;
        setSelectedId(nextId);
        if (nextSelected && nextId !== prevSelected) {
          const initialNotes = nextSelected.user_notes_md ?? "";
          savedNotesByIdRef.current[nextSelected.id] = initialNotes;
          setNotesDraft(initialNotes);
          if (nextSelected.template_key) {
            setSelectedTemplateValue(`preset:${nextSelected.template_key}`);
          }
        }
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setError(err instanceof Error ? err.message : tRef.current("meetings.loadFailed"));
        setRetryAction(() => loadWorkspaceData);
        setMeetings([]);
      })
      .finally(() => {
        if (active) setLoadedKey(key);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [activeSpaceSlug, initialTargetId, loadWorkspaceData, refreshTick]);

  const filteredMeetings = useMemo(() => {
    const q = meetingSearch.trim().toLowerCase();
    if (!q) return meetings;
    return meetings.filter(
      (m) =>
        m.title.toLowerCase().includes(q) ||
        (m.user_notes_md ?? "").toLowerCase().includes(q) ||
        (m.enhanced_md ?? "").toLowerCase().includes(q) ||
        (m.transcript_md ?? "").toLowerCase().includes(q),
    );
  }, [meetingSearch, meetings]);

  const selectedMeeting = useMemo(
    () => meetings.find((m) => m.id === selectedId) ?? null,
    [meetings, selectedId],
  );

  const upsertMeeting = useCallback((updated: MeetingItem) => {
    setMeetings((prev) => {
      const exists = prev.some((m) => m.id === updated.id);
      if (!exists) return [updated, ...prev];
      return prev.map((m) => (m.id === updated.id ? { ...m, ...updated } : m));
    });
  }, []);

  // Fetch full meeting detail + attachments on selection
  useEffect(() => {
    if (!selectedId) return;
    let active = true;
    const controller = new AbortController();
    Promise.all([
      api.getMeeting(selectedId, { signal: controller.signal }),
      api.listMeetingAttachments(selectedId, { signal: controller.signal }).catch(() => null),
    ])
      .then(([detail, attList]) => {
        if (!active) return;
        const merged: MeetingItem = {
          ...detail,
          attachments: attList !== null ? attList : (detail.attachments ?? []),
        };
        const serverNotes = merged.user_notes_md ?? "";
        const prevSaved = savedNotesByIdRef.current[merged.id];
        const isDirty = prevSaved !== undefined && notesDraftRef.current !== prevSaved;
        savedNotesByIdRef.current[merged.id] = serverNotes;
        if (!isDirty) {
          setNotesDraft(serverNotes);
        }
        if (merged.template_key) {
          setSelectedTemplateValue(`preset:${merged.template_key}`);
        }
        upsertMeeting(merged);
      })
      .catch(() => {});
    return () => {
      active = false;
      controller.abort();
    };
  }, [selectedId, upsertMeeting]);

  // Poll meeting detail while async transcription/analysis is in flight
  const selectedStatus = selectedMeeting?.status ?? "ready";
  useEffect(() => {
    if (!selectedId || !PROCESSING_STATUSES.has(selectedStatus)) return;
    let active = true;
    const timer = window.setInterval(() => {
      api
        .getMeeting(selectedId)
        .then((detail) => {
          if (!active) return;
          upsertMeeting(detail);
        })
        .catch(() => {});
    }, 2500);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [selectedId, selectedStatus, upsertMeeting]);

  const meetingSpaceSlug = selectedMeeting?.space_slug || activeSpaceSlug;
  const selectedAudioFileId = selectedMeeting?.audio_file_id?.trim() || "";
  const audioCacheKey = selectedAudioFileId ? `${meetingSpaceSlug}:${selectedAudioFileId}` : "";
  const summaryAudioPath = extractAudioPath(selectedMeeting);

  // Fallback resolve legacy VFS UUID if dedicated audio_url isn't present
  useEffect(() => {
    if (!selectedAudioFileId || selectedMeeting?.audio_url || summaryAudioPath) return;
    if (!UUID_PATTERN.test(selectedAudioFileId)) return;
    if (resolvedAudioPaths[audioCacheKey]) return;

    let active = true;
    const uri = `fdb://${encodeURIComponent(meetingSpaceSlug)}/vfs/file/${encodeURIComponent(selectedAudioFileId)}`;
    api
      .resolveResourceUri(uri)
      .then((res) => {
        if (!active || !res?.found) return;
        const metaRel =
          typeof res.metadata?.rel_path === "string" ? res.metadata.rel_path.trim() : "";
        const rel = metaRel || extractRelPathFromRouteHint(res.route_hint) || "";
        if (rel) {
          setResolvedAudioPaths((prev) =>
            prev[audioCacheKey] === rel ? prev : { ...prev, [audioCacheKey]: rel },
          );
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [
    audioCacheKey,
    meetingSpaceSlug,
    resolvedAudioPaths,
    selectedAudioFileId,
    selectedMeeting?.audio_url,
    summaryAudioPath,
  ]);

  const audioUrl = useMemo(() => {
    if (!selectedMeeting || selectedMeeting.raw_purged_at) return null;
    if (selectedMeeting.audio_url) return selectedMeeting.audio_url;
    if (selectedAudioFileId) {
      return api.getMeetingAudioUrl(selectedMeeting.id);
    }
    if (summaryAudioPath) {
      return api.getDownloadUrl(meetingSpaceSlug, summaryAudioPath);
    }
    const resolvedRel = resolvedAudioPaths[audioCacheKey];
    return resolvedRel ? api.getDownloadUrl(meetingSpaceSlug, resolvedRel) : null;
  }, [
    audioCacheKey,
    meetingSpaceSlug,
    resolvedAudioPaths,
    selectedAudioFileId,
    selectedMeeting,
    summaryAudioPath,
  ]);

  const normalizedSegments = useMemo(
    () => normalizeTranscriptSegments(selectedMeeting?.segments, selectedMeeting?.transcript_md),
    [selectedMeeting?.segments, selectedMeeting?.transcript_md],
  );

  const silenceRanges = useMemo(
    () => computeSilenceRanges(normalizedSegments, 1500),
    [normalizedSegments],
  );

  const chapterMarkers = useMemo<ReadonlyArray<ToneAudioChapterMarker>>(
    () =>
      (selectedMeeting?.chapters ?? []).map((ch) => ({
        id: ch.id,
        title: ch.title,
        seconds: Math.max(0, ch.start_ms / 1000),
      })),
    [selectedMeeting?.chapters],
  );

  const initialSeekSeconds = useMemo(() => {
    if (!initialTimestamp) return null;
    const ms = parseTimestampToMs(initialTimestamp);
    return ms !== null ? ms / 1000 : null;
  }, [initialTimestamp]);

  const resolvedPinnedSegmentId = useMemo(() => {
    if (pinnedSegmentId) return pinnedSegmentId;
    if (!initialTimestamp || normalizedSegments.length === 0) return null;
    const ms = parseTimestampToMs(initialTimestamp);
    if (ms === null) return null;
    const idx = findClosestSegmentIndex(normalizedSegments, ms);
    return idx >= 0 ? normalizedSegments[idx].id : null;
  }, [initialTimestamp, normalizedSegments, pinnedSegmentId]);

  // Workspace-level keyboard shortcuts for audio review (Space play/pause, Left/Right ±5s)
  useEffect(() => {
    if (
      !audioUrl ||
      recorderOpen ||
      importOpen ||
      transcribeOpen ||
      rulesOpen ||
      recipeOpen ||
      renameOpen
    ) {
      return;
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (isImeComposing(e) || e.metaKey || e.ctrlKey || e.altKey) return;
      if (isEditableElement(e.target)) return;
      const handle = audioPlayerRef.current;
      if (!handle) return;

      if (e.key === " ") {
        e.preventDefault();
        if (audioPlaying) handle.pause();
        else handle.play();
      } else if (e.key === "ArrowLeft") {
        e.preventDefault();
        handle.seekTo(handle.getCurrentTime() - 5);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        handle.seekTo(handle.getCurrentTime() + 5);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    audioPlaying,
    audioUrl,
    importOpen,
    recipeOpen,
    recorderOpen,
    renameOpen,
    rulesOpen,
    transcribeOpen,
  ]);

  function commitSelectMeeting(meeting: MeetingItem) {
    setSelectedId(meeting.id);
    setMobileDetailOpen(true);
    const notes = meeting.user_notes_md ?? "";
    savedNotesByIdRef.current[meeting.id] = notes;
    setNotesDraft(notes);
    setAudioTimeSec(0);
    setAudioPlaying(false);
    setPinnedSegmentId(null);
    setActiveKeyword(null);
    if (meeting.template_key) {
      setSelectedTemplateValue(`preset:${meeting.template_key}`);
    } else {
      setSelectedTemplateValue("preset:general");
    }
  }

  function handleSelectMeeting(meeting: MeetingItem) {
    if (meeting.id === selectedId) {
      setMobileDetailOpen(true);
      return;
    }
    if (selectedMeeting && notesDraft !== (selectedMeeting.user_notes_md ?? "")) {
      setPendingSwitchMeeting(meeting);
      return;
    }
    commitSelectMeeting(meeting);
  }

  const handleSeekToMs = useCallback(
    (ms: number, opts?: { play?: boolean; segmentId?: string }) => {
      const safeMs = Math.max(0, ms);
      if (opts?.segmentId) {
        setPinnedSegmentId(opts.segmentId);
      } else {
        const idx = findClosestSegmentIndex(normalizedSegments, safeMs);
        if (idx >= 0) setPinnedSegmentId(normalizedSegments[idx].id);
      }
      setMobilePane("transcript");
      audioPlayerRef.current?.seekTo(safeMs / 1000, { play: opts?.play });
      setAudioTimeSec(safeMs / 1000);
    },
    [normalizedSegments],
  );

  async function handleSaveNotes() {
    if (!selectedMeeting || savingNotes) return;
    setSavingNotes(true);
    setError(null);
    setRetryAction(null);
    try {
      const updated = await api.updateMeetingNotes(selectedMeeting.id, notesDraft);
      savedNotesByIdRef.current[updated.id] = updated.user_notes_md ?? notesDraft;
      upsertMeeting(updated);
      toneToast.success(t("meetings.notesSavedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("meetings.loadFailed"));
      setRetryAction(() => () => void handleSaveNotes());
    } finally {
      setSavingNotes(false);
    }
  }

  async function handleEnhanceMeeting() {
    if (!selectedMeeting || enhancing) return;
    setEnhancing(true);
    setError(null);
    setRetryAction(null);
    try {
      if (notesDraft !== (selectedMeeting.user_notes_md ?? "")) {
        await api.updateMeetingNotes(selectedMeeting.id, notesDraft);
      }
      const isCustomRule = selectedTemplateValue.startsWith("rule:");
      const opts = isCustomRule
        ? {
            rule_id: selectedTemplateValue.slice(5),
            template_id: selectedTemplateValue.slice(5),
            include_attachments: includeAttachments,
          }
        : {
            template_key: selectedTemplateValue.replace(/^preset:/, "") || "general",
            include_attachments: includeAttachments,
          };
      const updated = await api.enhanceMeeting(selectedMeeting.id, opts);
      const nextNotes = updated.user_notes_md ?? notesDraft;
      savedNotesByIdRef.current[updated.id] = nextNotes;
      upsertMeeting(updated);
      setNotesDraft(nextNotes);
      toneToast.success(t("meetings.enhancedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("meetings.loadFailed"));
      setRetryAction(() => () => void handleEnhanceMeeting());
    } finally {
      setEnhancing(false);
    }
  }

  async function handleRetryTranscribe() {
    if (!selectedMeeting || retryingTranscribe) return;
    setRetryingTranscribe(true);
    setError(null);
    try {
      const updated = await api.retryMeetingTranscribe(selectedMeeting.id, {
        async: true,
        auto_enhance: true,
      });
      upsertMeeting(updated);
      toneToast.success(td("meetings.ext.retryStartedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("meetings.loadFailed"));
    } finally {
      setRetryingTranscribe(false);
    }
  }

  async function handleRenameSpeaker(input: { from: string; to: string; segmentIds?: string[] }) {
    if (!selectedMeeting) return;
    try {
      const updated = await api.renameMeetingSpeaker(selectedMeeting.id, {
        from: input.from,
        to: input.to,
        segment_ids: input.segmentIds,
      });
      upsertMeeting(updated);
      toneToast.success(td("meetings.ext.speakerRenamedToast", { name: input.to }));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("meetings.loadFailed"));
    }
  }

  async function handleEditSegmentText(segmentId: string, nextText: string) {
    if (!selectedMeeting) return;
    try {
      const updated = await api.updateMeetingSegment(selectedMeeting.id, segmentId, {
        text: nextText,
      });
      upsertMeeting(updated);
      toneToast.success(td("meetings.ext.segmentSavedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("meetings.loadFailed"));
      throw err;
    }
  }

  async function handleToggleActionItem(item: MeetingActionItem, checked: boolean) {
    if (!selectedMeeting || !item.id) return;
    setUpdatingActionKey(item.id);
    setError(null);
    try {
      const updated = await api.updateMeetingActionItem(selectedMeeting.id, item.id, {
        status: checked ? "done" : "open",
      });
      upsertMeeting(updated);
      toneToast.success(td("meetings.ext.actionUpdatedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("meetings.loadFailed"));
    } finally {
      setUpdatingActionKey(null);
    }
  }

  async function handleCreateActionItem(input: CreateMeetingActionItemRequest) {
    if (!selectedMeeting) return;
    try {
      const updated = await api.createMeetingActionItem(selectedMeeting.id, input);
      upsertMeeting(updated);
      toneToast.success(td("meetings.ext.actionAddedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("meetings.loadFailed"));
      throw err;
    }
  }

  async function handleUpdateActionItem(
    itemId: string,
    patch: { title?: string; owner?: string; due_date?: string; priority?: string },
  ) {
    if (!selectedMeeting) return;
    try {
      const updated = await api.updateMeetingActionItem(selectedMeeting.id, itemId, patch);
      upsertMeeting(updated);
      toneToast.success(td("meetings.ext.actionUpdatedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("meetings.loadFailed"));
      throw err;
    }
  }

  async function handleDeleteActionItem(itemId: string) {
    if (!selectedMeeting) return;
    try {
      const updated = await api.deleteMeetingActionItem(selectedMeeting.id, itemId);
      upsertMeeting(updated);
      toneToast.success(td("meetings.ext.actionDeletedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("meetings.loadFailed"));
    }
  }

  async function handleUploadAttachment(file: File, importAsTranscript: boolean) {
    if (!selectedMeeting || uploadingAttachment) return;
    setUploadingAttachment(true);
    setError(null);
    try {
      const form = new FormData();
      form.append("file", file, file.name);
      if (importAsTranscript) form.append("import_as_transcript", "true");
      const res = await api.uploadMeetingAttachment(selectedMeeting.id, form);
      if (res.meeting) {
        const refreshedAtts = await api
          .listMeetingAttachments(selectedMeeting.id)
          .catch(() => null);
        upsertMeeting({
          ...res.meeting,
          attachments: refreshedAtts ?? res.meeting.attachments ?? [res.attachment],
        });
      } else {
        const [refreshed, refreshedAtts] = await Promise.all([
          api.getMeeting(selectedMeeting.id),
          api.listMeetingAttachments(selectedMeeting.id).catch(() => null),
        ]);
        upsertMeeting({
          ...refreshed,
          attachments: refreshedAtts ?? refreshed.attachments ?? [res.attachment],
        });
      }
      toneToast.success(td("meetings.ext.attachmentUploadedToast", { name: file.name }));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("meetings.loadFailed"));
    } finally {
      setUploadingAttachment(false);
    }
  }

  async function handleDeleteAttachment(attId: string) {
    if (!selectedMeeting) return;
    try {
      await api.deleteMeetingAttachment(selectedMeeting.id, attId);
      setMeetings((prev) =>
        prev.map((m) =>
          m.id === selectedMeeting.id
            ? { ...m, attachments: (m.attachments ?? []).filter((a) => a.id !== attId) }
            : m,
        ),
      );
      toneToast.success(td("meetings.ext.attachmentDeletedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("meetings.loadFailed"));
    }
  }

  async function handleDeleteMeeting() {
    if (!selectedMeeting || deletingMeeting) return;
    setDeletingMeeting(true);
    setError(null);
    try {
      const deletedId = selectedMeeting.id;
      await api.deleteMeeting(deletedId);
      const remaining = meetings.filter((m) => m.id !== deletedId);
      setMeetings(remaining);
      const next = remaining[0] ?? null;
      setSelectedId(next?.id ?? null);
      setNotesDraft(next?.user_notes_md ?? "");
      setMobileDetailOpen(false);
      setDeleteConfirmOpen(false);
      toneToast.success(td("meetings.ext.deletedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("meetings.loadFailed"));
    } finally {
      setDeletingMeeting(false);
    }
  }

  async function handleExportFormat(format: "md" | "srt" | "vtt") {
    if (!selectedMeeting) return;
    const baseName = safeFileSlug(selectedMeeting.title);
    try {
      const res = await fetch(api.getMeetingExportUrl(selectedMeeting.id, format), {
        credentials: "include",
      });
      if (res.ok) {
        const text = await res.text();
        const mime =
          format === "md"
            ? "text/markdown;charset=utf-8"
            : format === "vtt"
              ? "text/vtt;charset=utf-8"
              : "application/x-subrip;charset=utf-8";
        triggerBlobDownload(text, `${baseName}.${format}`, mime);
        return;
      }
    } catch {
      // Fallback to client-side export generator below
    }

    if (format === "srt") {
      triggerBlobDownload(
        buildExportSrt(normalizedSegments),
        `${baseName}.srt`,
        "application/x-subrip;charset=utf-8",
      );
    } else if (format === "vtt") {
      triggerBlobDownload(
        buildExportVtt(normalizedSegments),
        `${baseName}.vtt`,
        "text/vtt;charset=utf-8",
      );
    } else {
      const md = buildExportMarkdown({
        title: selectedMeeting.title,
        chapters: selectedMeeting.chapters,
        enhancedMd: selectedMeeting.enhanced_md,
        actionItems: selectedMeeting.action_items,
        notesMd: notesDraft,
        segments: normalizedSegments,
      });
      triggerBlobDownload(md, `${baseName}.md`, "text/markdown;charset=utf-8");
    }
  }

  async function handleCopyMarkdown() {
    if (!selectedMeeting) return;
    const md = buildExportMarkdown({
      title: selectedMeeting.title,
      chapters: selectedMeeting.chapters,
      enhancedMd: selectedMeeting.enhanced_md,
      actionItems: selectedMeeting.action_items,
      notesMd: notesDraft,
      segments: normalizedSegments,
    });
    try {
      await navigator.clipboard.writeText(md);
      toneToast.success(td("meetings.ext.copiedMarkdown"));
    } catch {
      // Ignore clipboard permission errors
    }
  }

  const exportMenuItems = useMemo<ReadonlyArray<ToneDropdownMenuItem>>(
    () => [
      {
        id: "copy-md",
        label: td("meetings.ext.copyMarkdown"),
        icon: <Copy className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        onSelect: () => void handleCopyMarkdown(),
      },
      { type: "separator", id: "sep-exp" },
      {
        id: "exp-md",
        label: td("meetings.ext.exportMarkdown"),
        icon: (
          <Download className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        onSelect: () => void handleExportFormat("md"),
      },
      {
        id: "exp-srt",
        label: td("meetings.ext.exportSrt"),
        icon: (
          <Download className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        onSelect: () => void handleExportFormat("srt"),
      },
      {
        id: "exp-vtt",
        label: td("meetings.ext.exportVtt"),
        icon: (
          <Download className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        onSelect: () => void handleExportFormat("vtt"),
      },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedMeeting, notesDraft, normalizedSegments, td],
  );

  const moreMenuItems = useMemo<ReadonlyArray<ToneDropdownMenuItem>>(
    () => [
      {
        id: "rename",
        label: td("meetings.ext.renameMeeting"),
        icon: (
          <PenLine className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        onSelect: () => {
          setModalsMounted(true);
          setRenameOpen(true);
        },
      },
      { type: "separator", id: "sep-more" },
      {
        id: "delete",
        label: td("meetings.ext.deleteMeeting"),
        destructive: true,
        icon: <Trash2 className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        onSelect: () => setDeleteConfirmOpen(true),
      },
    ],
    [td],
  );

  const spaceOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () =>
      spaces.map((sp) => ({
        value: sp.slug,
        label: sp.name,
        description: sp.slug,
      })),
    [spaces],
  );

  const mobilePaneOptions = useMemo<ReadonlyArray<ToneSegmentedOption<"transcript" | "analysis">>>(
    () => [
      { value: "transcript", label: td("meetings.ext.mobileWorkspaceTab.transcript") },
      { value: "analysis", label: td("meetings.ext.mobileWorkspaceTab.analysis") },
    ],
    [td],
  );

  const keywordSegmentIdSet = useMemo(() => {
    if (!activeKeyword?.segment_ids || activeKeyword.segment_ids.length === 0) return null;
    return new Set(activeKeyword.segment_ids);
  }, [activeKeyword]);

  const recipeRules = useMemo(
    () => rules.filter((r) => r.kind === "recipe" && r.enabled !== false),
    [rules],
  );

  const notesDirty = Boolean(
    selectedMeeting && notesDraft !== (selectedMeeting.user_notes_md ?? ""),
  );
  const hasSearchFilter = meetingSearch.trim().length > 0;
  const showLoadErrorEmpty = Boolean(!loading && error && meetings.length === 0);
  const getStatusLabel = useCallback(
    (status: string): string => {
      switch (status) {
        case "uploaded":
          return td("meetings.ext.status.uploaded");
        case "transcribing":
          return td("meetings.ext.status.transcribing");
        case "analyzing":
          return td("meetings.ext.status.analyzing");
        case "audio_only":
          return td("meetings.ext.status.audio_only");
        case "failed":
          return td("meetings.ext.status.failed");
        default:
          return td("meetings.ext.status.ready");
      }
    },
    [td],
  );

  const selectedMeetingUri = selectedMeeting
    ? `fdb://${encodeURIComponent(meetingSpaceSlug)}/meetings/meeting/${encodeURIComponent(selectedMeeting.id)}`
    : "";

  return (
    <div className="min-w-0 max-w-full space-y-4">
      <TonePageHeader
        title={t("nav.meetings")}
        status={
          meetings.length > 0 ? (
            <ToneBadge tone="neutral" className="tone-tabular">
              {meetings.length}
            </ToneBadge>
          ) : undefined
        }
        actions={
          <div className="flex max-w-full flex-wrap items-center gap-1.5 sm:gap-2">
            <ToneToolbar
              ariaLabel={t("nav.meetings")}
              locale={toneLocale}
              className="max-w-full flex-wrap"
            >
              <ToneToolbarButton
                onClick={() => {
                  setModalsMounted(true);
                  setRulesOpen(true);
                }}
              >
                <SlidersHorizontal
                  aria-hidden="true"
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("meetings.rulesBtn")}
              </ToneToolbarButton>
              <ToneToolbarButton
                onClick={() => {
                  setModalsMounted(true);
                  setImportOpen(true);
                }}
              >
                <Upload
                  aria-hidden="true"
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("meetings.importBtn")}
              </ToneToolbarButton>
              <ToneToolbarButton
                onClick={() => {
                  setModalsMounted(true);
                  setTranscribeOpen(true);
                }}
              >
                <AudioLines
                  aria-hidden="true"
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {t("meetings.transcribeBtn")}
              </ToneToolbarButton>
            </ToneToolbar>

            {/* Sole Primary Focus CTA (hidden when empty state already presents primary Record CTA) */}
            {(loading || meetings.length > 0) && (
              <ToneButton
                variant="primary"
                size="sm"
                onClick={() => {
                  setRecorderMounted(true);
                  setRecorderOpen(true);
                }}
              >
                <Mic
                  aria-hidden="true"
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {td("meetings.ext.recordBtn")}
              </ToneButton>
            )}

            <ToneTooltip content={t("common.refresh")}>
              <ToneButton
                variant="ghost"
                size="icon-sm"
                loading={loading}
                className="tone-touch-target"
                onClick={() => void loadWorkspaceData()}
                aria-label={t("common.refresh")}
              >
                <RefreshCw
                  aria-hidden="true"
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneButton>
            </ToneTooltip>
          </div>
        }
      />

      {/* Filter Strip */}
      <div
        className={toneCn(
          "flex min-w-0 max-w-full flex-wrap items-center gap-2 sm:gap-2.5",
          mobileDetailOpen && selectedMeeting && "hidden lg:flex",
        )}
      >
        <div className="min-w-0 flex-1 basis-[140px] sm:w-48 sm:flex-none lg:hidden">
          <ToneSelect
            size="sm"
            value={activeSpaceSlug}
            onValueChange={onSelectSpace}
            options={spaceOptions}
            aria-label={t("meetings.spaceLabel")}
            disabled={spaceOptions.length === 0}
          />
        </div>
        <div className="min-w-0 flex-1 basis-[180px] sm:w-60 sm:flex-none">
          <ToneInput
            size="sm"
            clearable
            value={meetingSearch}
            onChange={(e) => setMeetingSearch(e.target.value)}
            onClear={() => setMeetingSearch("")}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if (e.key === "Escape" && meetingSearch) {
                e.preventDefault();
                setMeetingSearch("");
              }
            }}
            placeholder={td("meetings.ext.searchPlaceholder")}
            aria-label={td("meetings.ext.searchPlaceholder")}
          />
        </div>
      </div>

      {error && !showLoadErrorEmpty && (
        <ToneAlert
          tone="destructive"
          title={toneLocale === "zh" ? "会议操作失败" : "Meeting action failed"}
          dismissible
          onDismiss={() => {
            setError(null);
            setRetryAction(null);
          }}
          action={
            <ToneButton
              variant="secondary"
              size="xs"
              onClick={retryAction ?? (() => setRefreshTick((n) => n + 1))}
            >
              {retryAction ? t("common.retry") : t("common.refresh")}
            </ToneButton>
          }
        >
          {error}
        </ToneAlert>
      )}

      {/* Main Split: Sticky Left Meeting Rail + Dual-Column Audio/Transcript/Analysis Workbench */}
      <div className="grid gap-4 lg:grid-cols-12 lg:items-start">
        {/* Left Meeting List Rail */}
        <div
          className={toneCn(
            "lg:sticky lg:top-4 lg:col-span-3",
            mobileDetailOpen && selectedMeeting ? "hidden lg:block" : "block",
          )}
        >
          <ToneListGroup
            variant="inset"
            className="[&>[data-slot=card]]:tone-scrollbar [&>[data-slot=card]]:max-h-[calc(100vh-200px)] [&>[data-slot=card]]:min-h-[260px] [&>[data-slot=card]]:overflow-y-auto"
          >
            {loading && meetings.length === 0 ? (
              <div className="space-y-4 p-4">
                {[0, 1, 2, 3, 4].map((idx) => (
                  <ToneSkeleton key={idx} variant="text" lines={2} />
                ))}
              </div>
            ) : showLoadErrorEmpty ? (
              <div className="p-4">
                <ToneEmptyState
                  compact
                  illustration="error"
                  title={t("meetings.loadFailed")}
                  description={error ?? undefined}
                  action={
                    <ToneButton variant="primary" size="sm" onClick={loadWorkspaceData}>
                      <RefreshCw
                        aria-hidden="true"
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {t("common.retry")}
                    </ToneButton>
                  }
                />
              </div>
            ) : filteredMeetings.length === 0 ? (
              <div className="p-4">
                {hasSearchFilter && meetings.length > 0 ? (
                  <ToneEmptyState
                    compact
                    illustration={<SearchRadarIllustration size="sm" animated />}
                    title={t("meetings.searchEmptyTitle")}
                    description={t("meetings.searchEmptyDesc")}
                    action={
                      <ToneButton
                        variant="secondary"
                        size="sm"
                        onClick={() => setMeetingSearch("")}
                      >
                        {t("common.clearSearch")}
                      </ToneButton>
                    }
                  />
                ) : (
                  <ToneEmptyState
                    compact
                    illustration={<MeetingsWaveIllustration size="sm" animated />}
                    title={t("meetings.emptyTitle")}
                    description={t("meetings.emptyDesc")}
                    action={
                      <ToneButton
                        variant="primary"
                        size="sm"
                        onClick={() => {
                          setRecorderMounted(true);
                          setRecorderOpen(true);
                        }}
                      >
                        <Mic
                          aria-hidden="true"
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {td("meetings.ext.recordBtn")}
                      </ToneButton>
                    }
                  />
                )}
              </div>
            ) : (
              filteredMeetings.map((meeting) => {
                const selected = meeting.id === selectedId;
                const sourceKey = getSourceTranslationKey(meeting.source);
                const sourceLabel = sourceKey ? t(sourceKey) : meeting.source || "";
                const dateLabel = meeting.created_at
                  ? new Date(meeting.created_at).toLocaleDateString(
                      toneLocale === "zh" ? "zh-CN" : "en-US",
                      { month: "short", day: "numeric" },
                    )
                  : null;
                const metaLine = [sourceLabel, dateLabel].filter(Boolean).join(" · ");
                const st = meeting.status || "ready";

                return (
                  <ToneListCell
                    key={meeting.id}
                    title={meeting.title}
                    description={
                      metaLine ? <span className="tone-tabular">{metaLine}</span> : undefined
                    }
                    showChevron={false}
                    trailing={
                      <span className="inline-flex shrink-0 items-center gap-1.5">
                        {st !== "ready" && (
                          <ToneBadge
                            tone={
                              st === "failed"
                                ? "destructive"
                                : st === "audio_only"
                                  ? "warning"
                                  : "info"
                            }
                          >
                            {getStatusLabel(st)}
                          </ToneBadge>
                        )}
                        {meeting.retention_policy !== "keep" && (
                          <ToneTooltip
                            content={t(`meetings.retention.${meeting.retention_policy}`)}
                          >
                            <span className="inline-flex items-center">
                              <Flame
                                aria-hidden="true"
                                className="h-3.5 w-3.5 shrink-0 text-[var(--tone-warning-ink)]"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                            </span>
                          </ToneTooltip>
                        )}
                      </span>
                    }
                    onClick={() => handleSelectMeeting(meeting)}
                    className={toneCn(
                      "min-h-12 md:min-h-0",
                      selected && "bg-[var(--tone-bg-selected)]",
                    )}
                  />
                );
              })
            )}
          </ToneListGroup>
        </div>

        {/* Right Dual-Column Workbench */}
        <ToneCard
          radius="lg"
          className={toneCn(
            "min-h-[520px] min-w-0 max-w-full overflow-hidden lg:col-span-9",
            mobileDetailOpen && selectedMeeting ? "block" : "hidden lg:block",
          )}
        >
          {!selectedMeeting ? (
            <div className="flex min-h-[380px] items-start justify-center p-6 pt-16">
              <ToneEmptyState
                compact
                illustration={<MeetingsWaveIllustration size="md" animated />}
                title={t("meetings.noneSelected")}
                description={t("meetings.selectHint")}
              />
            </div>
          ) : (
            <div className="flex h-full flex-col">
              {/* Sticky Meeting Header + Audio Bar */}
              <div className="sticky top-0 z-10 min-w-0 max-w-full space-y-3 border-b border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3.5 py-3 sm:px-5 sm:py-3.5">
                <div className="flex items-center justify-between gap-2 border-b border-[var(--tone-border-subtle)] pb-2 lg:hidden">
                  <ToneButton
                    variant="ghost"
                    size="sm"
                    className="tone-touch-target -ml-1.5 min-h-11 shrink-0 gap-1.5 px-2"
                    aria-label={td("meetings.ext.backToList")}
                    onClick={() => setMobileDetailOpen(false)}
                  >
                    <ArrowLeft
                      aria-hidden="true"
                      className="h-4 w-4 shrink-0"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    <span>{toneLocale === "zh" ? "返回列表" : td("meetings.ext.backToList")}</span>
                  </ToneButton>
                </div>
                <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between">
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex min-w-0 items-center gap-2">
                      <h2 className="min-w-0 flex-1 truncate text-[length:var(--tone-text-lg)] font-semibold text-[var(--tone-ink)]">
                        {selectedMeeting.title}
                      </h2>
                    </div>

                    {(selectedMeeting.consent_ack_at ||
                      selectedMeeting.retention_policy !== "keep" ||
                      selectedMeeting.raw_purged_at) && (
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {selectedMeeting.consent_ack_at && (
                          <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap text-[var(--tone-success-ink)]">
                            <ShieldCheck
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            {t("meetings.consentVerified")}
                          </span>
                        )}
                        {selectedMeeting.consent_ack_at &&
                          selectedMeeting.retention_policy !== "keep" && (
                            <span aria-hidden="true">·</span>
                          )}
                        {selectedMeeting.retention_policy !== "keep" && (
                          <span className="whitespace-nowrap">
                            {t(`meetings.retention.${selectedMeeting.retention_policy}`)}
                          </span>
                        )}
                        {selectedMeeting.raw_purged_at && (
                          <ToneBadge tone="warning">{t("meetings.rawPurged")}</ToneBadge>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Top-Right Collaboration, Ask AI & Export Bar */}
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    {onNavigateUri && (
                      <ToneButton
                        variant="secondary"
                        size="xs"
                        onClick={() => {
                          const prompt = td("meetings.ext.askAiMeetingPrompt", {
                            meeting: selectedMeeting.title,
                            uri: selectedMeetingUri,
                          });
                          onNavigateUri(
                            `fdb://${encodeURIComponent(meetingSpaceSlug)}/conversation?prompt=${encodeURIComponent(prompt)}`,
                          );
                        }}
                      >
                        <Bot
                          aria-hidden="true"
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {td("meetings.ext.askAiMeeting")}
                      </ToneButton>
                    )}

                    <ToneButton
                      variant="ghost"
                      size="xs"
                      onClick={() => {
                        setCollabMounted(true);
                        setCollabOpen(true);
                      }}
                    >
                      <Link2
                        aria-hidden="true"
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      <span className="hidden sm:inline">{td("meetings.ext.collabBtn")}</span>
                    </ToneButton>

                    <ToneDropdownMenu
                      items={exportMenuItems}
                      locale={toneLocale}
                      mobileTitle={td("meetings.ext.exportBtn")}
                      trigger={
                        <ToneButton variant="ghost" size="xs">
                          <Download
                            aria-hidden="true"
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          <span className="hidden sm:inline">{td("meetings.ext.exportBtn")}</span>
                        </ToneButton>
                      }
                    />

                    <ToneDropdownMenu
                      items={moreMenuItems}
                      locale={toneLocale}
                      mobileTitle={td("meetings.ext.moreActions")}
                      trigger={
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          className="tone-touch-target"
                          aria-label={td("meetings.ext.moreActions")}
                        >
                          <MoreHorizontal
                            aria-hidden="true"
                            className="h-4 w-4"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                      }
                    />
                  </div>
                </div>

                {/* Synchronized Audio Player */}
                {audioUrl && (
                  <div className="min-w-0 max-w-full">
                    <ToneAudioPlayer
                      key={audioUrl}
                      playerRef={audioPlayerRef}
                      src={audioUrl}
                      duration={selectedMeeting.duration_sec || undefined}
                      playbackRates={[0.75, 1, 1.25, 1.5, 2]}
                      size="sm"
                      tone="primary"
                      showSkipControls
                      showDurationInCompact
                      showMute
                      chapterMarkers={chapterMarkers}
                      skipSilence={skipSilence}
                      onSkipSilenceChange={setSkipSilence}
                      silenceRanges={silenceRanges}
                      initialSeekSeconds={initialSeekSeconds}
                      onTimeUpdate={setAudioTimeSec}
                      onPlayChange={setAudioPlaying}
                      locale={toneLocale}
                      aria-label={td("meetings.ext.audioPlayback")}
                      className="max-w-full border-0 bg-[var(--tone-bg-subtle)] shadow-none"
                    />
                  </div>
                )}

                {/* Async Pipeline / Audio-Only / Error Banner */}
                <MeetingStageBanner
                  meeting={selectedMeeting}
                  retrying={retryingTranscribe}
                  toneLocale={toneLocale}
                  onRetryTranscribe={() => void handleRetryTranscribe()}
                  onOpenImportTranscript={() => {
                    setModalsMounted(true);
                    setImportOpen(true);
                  }}
                />

                {/* Mobile & Tablet Pane Switcher (< xl) */}
                <div className="xl:hidden">
                  <ToneSegmentedControl
                    size="sm"
                    options={mobilePaneOptions}
                    value={mobilePane}
                    onChange={setMobilePane}
                    aria-label={td("meetings.ext.transcriptTitle")}
                  />
                </div>
              </div>

              {/* Dual-Column Independent-Scroll Body */}
              <div className="grid min-h-0 flex-1 xl:grid-cols-12">
                <div
                  className={toneCn(
                    "min-w-0 flex-col xl:col-span-6 xl:flex xl:border-r xl:border-[var(--tone-border)]",
                    mobilePane === "transcript" ? "flex" : "hidden",
                  )}
                >
                  <MeetingTranscriptPane
                    key={selectedMeeting.id}
                    meeting={selectedMeeting}
                    segments={normalizedSegments}
                    currentTimeSec={audioTimeSec}
                    playing={audioPlaying}
                    pinnedSegmentId={resolvedPinnedSegmentId}
                    activeKeyword={activeKeyword?.term ?? null}
                    keywordSegmentIds={keywordSegmentIdSet}
                    toneLocale={toneLocale}
                    onClearKeywordFilter={() => setActiveKeyword(null)}
                    onSeekToMs={handleSeekToMs}
                    onRenameSpeaker={handleRenameSpeaker}
                    onEditSegmentText={handleEditSegmentText}
                  />
                </div>

                <div
                  className={toneCn(
                    "min-w-0 flex-col xl:col-span-6 xl:flex",
                    mobilePane === "analysis" ? "flex" : "hidden",
                  )}
                >
                  <MeetingAnalysisTabs
                    meeting={selectedMeeting}
                    spaceSlug={meetingSpaceSlug}
                    rules={rules}
                    selectedTemplateValue={selectedTemplateValue}
                    onSelectTemplateValue={setSelectedTemplateValue}
                    includeAttachments={includeAttachments}
                    onIncludeAttachmentsChange={setIncludeAttachments}
                    enhancing={enhancing}
                    onEnhance={() => void handleEnhanceMeeting()}
                    notesDraft={notesDraft}
                    notesDirty={notesDirty}
                    savingNotes={savingNotes}
                    onNotesDraftChange={setNotesDraft}
                    onSaveNotes={() => void handleSaveNotes()}
                    onOpenRecipe={() => {
                      setModalsMounted(true);
                      setRecipeOpen(true);
                    }}
                    hasRecipes={recipeRules.length > 0}
                    updatingActionKey={updatingActionKey}
                    onToggleAction={(item, checked) => void handleToggleActionItem(item, checked)}
                    onCreateAction={handleCreateActionItem}
                    onUpdateAction={handleUpdateActionItem}
                    onDeleteAction={handleDeleteActionItem}
                    onOpenPushAction={(item) => {
                      setModalsMounted(true);
                      setPushActionTarget(item);
                    }}
                    activeKeyword={activeKeyword?.term ?? null}
                    onSelectKeyword={(kw) => {
                      setActiveKeyword(kw);
                      if (kw) setMobilePane("transcript");
                    }}
                    uploadingAttachment={uploadingAttachment}
                    onUploadAttachment={handleUploadAttachment}
                    onDeleteAttachment={handleDeleteAttachment}
                    onSeekToMs={handleSeekToMs}
                    onNavigateUri={onNavigateUri}
                    toneLocale={toneLocale}
                  />
                </div>
              </div>
            </div>
          )}
        </ToneCard>
      </div>

      {/* Lazy-Loaded Live Recorder Dialog */}
      {recorderMounted && (
        <Suspense fallback={null}>
          <LazyMeetingLiveRecorderDialog
            open={recorderOpen}
            onClose={() => setRecorderOpen(false)}
            spaceSlug={activeSpaceSlug}
            asrStatus={asrStatus}
            toneLocale={toneLocale}
            onCreated={(created) => {
              upsertMeeting(created);
              commitSelectMeeting(created);
            }}
          />
        </Suspense>
      )}

      {/* Lazy-Loaded Modals (Import, Upload Audio, Rules, Recipe, Rename, Push Action) */}
      {modalsMounted && (
        <Suspense fallback={null}>
          <LazyMeetingModals
            spaceSlug={activeSpaceSlug}
            meetings={meetings}
            selectedMeeting={selectedMeeting}
            rules={rules}
            spaceTables={spaceTables}
            spaceProjects={spaceProjects}
            asrStatus={asrStatus}
            toneLocale={toneLocale}
            onNavigateUri={onNavigateUri}
            importOpen={importOpen}
            onCloseImport={() => setImportOpen(false)}
            transcribeOpen={transcribeOpen}
            onCloseTranscribe={() => setTranscribeOpen(false)}
            rulesOpen={rulesOpen}
            onCloseRules={() => setRulesOpen(false)}
            recipeOpen={recipeOpen}
            onCloseRecipe={() => setRecipeOpen(false)}
            renameOpen={renameOpen}
            onCloseRename={() => setRenameOpen(false)}
            pushActionTarget={pushActionTarget}
            onClosePushAction={() => setPushActionTarget(null)}
            onMeetingCreated={(created) => {
              upsertMeeting(created);
              commitSelectMeeting(created);
            }}
            onMeetingUpdated={upsertMeeting}
            onRuleCreated={(created) => setRules((prev) => [created, ...prev])}
          />
        </Suspense>
      )}

      {/* Lazy-Loaded Collaboration Drawer (Backlinks & Comments) */}
      {collabMounted && selectedMeeting && (
        <Suspense fallback={null}>
          <LazyCollabDrawer
            open={collabOpen}
            onClose={() => setCollabOpen(false)}
            spaceSlug={meetingSpaceSlug}
            targetUri={selectedMeetingUri}
            targetTitle={selectedMeeting.title}
            onNavigateUri={onNavigateUri}
            currentUserId={currentUserId}
          />
        </Suspense>
      )}

      {/* Unsaved Handwritten Notes Confirmation */}
      <ToneConfirmDialog
        open={pendingSwitchMeeting !== null}
        onClose={() => setPendingSwitchMeeting(null)}
        onConfirm={() => {
          if (pendingSwitchMeeting) {
            const target = pendingSwitchMeeting;
            setPendingSwitchMeeting(null);
            commitSelectMeeting(target);
          }
        }}
        title={td("meetings.ext.unsavedNotesTitle")}
        message={td("meetings.ext.unsavedNotesMessage")}
        confirmLabel={td("meetings.ext.discardAndSwitch")}
        cancelLabel={t("common.cancel")}
        destructive
        locale={toneLocale}
      />

      {/* Delete Meeting Confirmation */}
      <ToneConfirmDialog
        open={deleteConfirmOpen && selectedMeeting !== null}
        onClose={() => {
          if (!deletingMeeting) setDeleteConfirmOpen(false);
        }}
        onConfirm={() => void handleDeleteMeeting()}
        title={td("meetings.ext.deleteConfirmTitle")}
        message={td("meetings.ext.deleteConfirmMsg", { title: selectedMeeting?.title ?? "" })}
        confirmLabel={t("common.delete")}
        cancelLabel={t("common.cancel")}
        destructive
        locale={toneLocale}
      />
    </div>
  );
}

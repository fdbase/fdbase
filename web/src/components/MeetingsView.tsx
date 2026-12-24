import {
  AudioLines,
  Copy,
  Download,
  Mic,
  PenLine,
  RefreshCw,
  SlidersHorizontal,
  Trash2,
  Upload,
} from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import { MeetingAnalysisTabs } from "@/components/meetings/MeetingAnalysisTabs";
import { MeetingListRail } from "@/components/meetings/MeetingListRail";
import { MeetingTranscriptPane } from "@/components/meetings/MeetingTranscriptPane";
import { MeetingWorkbenchHeader } from "@/components/meetings/MeetingWorkbenchHeader";
import {
  computeSilenceRanges,
  findClosestSegmentIndex,
  normalizeTranscriptSegments,
  parseTimestampToMs,
} from "@/components/meetings/meeting-utils";
import {
  buildMeetingChapterMarkers,
  buildMeetingResourceUri,
  extractMeetingAudioPath,
  extractRelPathFromRouteHint,
  filterMeetingsByQuery,
  isMeetingProcessing,
  MEETING_UUID_PATTERN,
  mergeMeetingListsPreservingDetail,
  resolveMeetingAudioUrl,
  resolveMeetingEnhanceTemplateValue,
  resolveNextSelectedMeeting,
} from "@/components/meetings/meeting-view-helpers";
import { useMeetingMutations } from "@/components/meetings/useMeetingMutations";
import { TonePageHeader } from "@/components/tone/page-header";
import { ToneAlert } from "@/components/ui/alert";
import type { ToneAudioChapterMarker, ToneAudioPlayerHandle } from "@/components/ui/audio-player";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import type { ToneDropdownMenuItem } from "@/components/ui/dropdown-menu";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import type { ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneToolbar, ToneToolbarButton } from "@/components/ui/toolbar";
import { ToneTooltip } from "@/components/ui/tooltip";
import { MeetingsWaveIllustration } from "@/components/visuals/WorkspaceIllustrations";
import { useDataT } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";
import type {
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

interface MeetingsViewProps {
  spaces: SpaceSummary[];
  selectedSpaceSlug: string;
  currentUserId?: string;
  onSelectSpace: (slug: string) => void;
  onNavigateUri?: FdbNavigateHandler;
  initialTargetId?: string;
  initialTimestamp?: string;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName.toLowerCase();
  if (tag === "input" || tag === "textarea" || tag === "select") return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest("[contenteditable='true'], [role='dialog'], [role='textbox']"));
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
  const [selectedTemplateValue, setSelectedTemplateValue] = useState<string>("preset:general");
  const [includeAttachments, setIncludeAttachments] = useState(true);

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
        setMeetings((prev) => mergeMeetingListsPreservingDetail(prev, meetingList));
        setRules(ruleList);
        setSpaceTables(tableList);
        setSpaceProjects(projectList);
        setAsrStatus(asr);
        setError(null);
        setRetryAction(null);

        const prevSelected = selectedIdRef.current;
        const { selected: nextSelected, matchedInitialTarget } = resolveNextSelectedMeeting({
          meetingList,
          prevSelectedId: prevSelected,
          initialTargetId,
          appliedInitialTarget: appliedInitialTargetRef.current,
        });
        if (matchedInitialTarget && initialTargetId) {
          appliedInitialTargetRef.current = initialTargetId;
          setMobileDetailOpen(true);
        }

        const nextId = nextSelected?.id ?? null;
        setSelectedId(nextId);
        if (nextSelected && nextId !== prevSelected) {
          const initialNotes = nextSelected.user_notes_md ?? "";
          savedNotesByIdRef.current[nextSelected.id] = initialNotes;
          setNotesDraft(initialNotes);
          if (nextSelected.template_key) {
            setSelectedTemplateValue(resolveMeetingEnhanceTemplateValue(nextSelected.template_key));
          }
        }
      })
      .catch((err: unknown) => {
        if (!active || isAbortError(err)) return;
        setError(formatHumanError(err, tRef.current, "meetings.loadFailed").message);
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

  const filteredMeetings = useMemo(
    () => filterMeetingsByQuery(meetings, meetingSearch),
    [meetingSearch, meetings],
  );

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
          setSelectedTemplateValue(resolveMeetingEnhanceTemplateValue(merged.template_key));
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
    if (!selectedId || !isMeetingProcessing(selectedStatus)) return;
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
  const summaryAudioPath = extractMeetingAudioPath(selectedMeeting);

  // Fallback resolve legacy VFS UUID if dedicated audio_url isn't present
  useEffect(() => {
    if (!selectedAudioFileId || selectedMeeting?.audio_url || summaryAudioPath) return;
    if (!MEETING_UUID_PATTERN.test(selectedAudioFileId)) return;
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

  const audioUrl = useMemo(
    () =>
      resolveMeetingAudioUrl({
        meeting: selectedMeeting,
        spaceSlug: meetingSpaceSlug,
        resolvedAudioPaths,
        getMeetingAudioUrl: (id) => api.getMeetingAudioUrl(id),
        getDownloadUrl: (slug, relPath) => api.getDownloadUrl(slug, relPath),
      }),
    [meetingSpaceSlug, resolvedAudioPaths, selectedMeeting],
  );

  const normalizedSegments = useMemo(
    () => normalizeTranscriptSegments(selectedMeeting?.segments, selectedMeeting?.transcript_md),
    [selectedMeeting?.segments, selectedMeeting?.transcript_md],
  );

  const silenceRanges = useMemo(
    () => computeSilenceRanges(normalizedSegments, 1500),
    [normalizedSegments],
  );

  const chapterMarkers = useMemo<ReadonlyArray<ToneAudioChapterMarker>>(
    () => buildMeetingChapterMarkers(selectedMeeting?.chapters),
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

  const mutations = useMeetingMutations({
    meetings,
    setMeetings,
    selectedMeeting,
    setSelectedId,
    notesDraft,
    setNotesDraft,
    savedNotesByIdRef,
    selectedTemplateValue,
    includeAttachments,
    normalizedSegments,
    upsertMeeting,
    setError,
    setRetryAction,
    setMobileDetailOpen,
    setDeleteConfirmOpen,
    t,
    td,
  });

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
    setSelectedTemplateValue(resolveMeetingEnhanceTemplateValue(meeting.template_key));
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

  const exportMenuItems = useMemo<ReadonlyArray<ToneDropdownMenuItem>>(
    () => [
      {
        id: "copy-md",
        label: td("meetings.ext.copyMarkdown"),
        icon: <Copy className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
        onSelect: () => void mutations.handleCopyMarkdown(),
      },
      { type: "separator", id: "sep-exp" },
      {
        id: "exp-md",
        label: td("meetings.ext.exportMarkdown"),
        icon: (
          <Download className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        onSelect: () => void mutations.handleExportFormat("md"),
      },
      {
        id: "exp-srt",
        label: td("meetings.ext.exportSrt"),
        icon: (
          <Download className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        onSelect: () => void mutations.handleExportFormat("srt"),
      },
      {
        id: "exp-vtt",
        label: td("meetings.ext.exportVtt"),
        icon: (
          <Download className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
        ),
        onSelect: () => void mutations.handleExportFormat("vtt"),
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
    () => spaces.map((sp) => ({ value: sp.slug, label: sp.name, description: sp.slug })),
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
    ? buildMeetingResourceUri(meetingSpaceSlug, selectedMeeting.id)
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
        <MeetingListRail
          meetings={meetings}
          filteredMeetings={filteredMeetings}
          selectedId={selectedId}
          selectedMeeting={selectedMeeting}
          mobileDetailOpen={mobileDetailOpen}
          loading={loading}
          showLoadErrorEmpty={showLoadErrorEmpty}
          error={error}
          hasSearchFilter={hasSearchFilter}
          toneLocale={toneLocale}
          getStatusLabel={getStatusLabel}
          onRetryLoad={loadWorkspaceData}
          onClearSearch={() => setMeetingSearch("")}
          onOpenRecorder={() => {
            setRecorderMounted(true);
            setRecorderOpen(true);
          }}
          onSelectMeeting={handleSelectMeeting}
        />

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
              <MeetingWorkbenchHeader
                selectedMeeting={selectedMeeting}
                meetingSpaceSlug={meetingSpaceSlug}
                selectedMeetingUri={selectedMeetingUri}
                currentUserId={currentUserId}
                toneLocale={toneLocale}
                audioUrl={audioUrl}
                audioPlayerRef={audioPlayerRef}
                chapterMarkers={chapterMarkers}
                skipSilence={skipSilence}
                onSkipSilenceChange={setSkipSilence}
                silenceRanges={silenceRanges}
                initialSeekSeconds={initialSeekSeconds}
                onAudioTimeUpdate={setAudioTimeSec}
                onAudioPlayChange={setAudioPlaying}
                retryingTranscribe={mutations.retryingTranscribe}
                onRetryTranscribe={() => void mutations.handleRetryTranscribe()}
                onOpenImportTranscript={() => {
                  setModalsMounted(true);
                  setImportOpen(true);
                }}
                exportMenuItems={exportMenuItems}
                moreMenuItems={moreMenuItems}
                mobilePane={mobilePane}
                mobilePaneOptions={mobilePaneOptions}
                onMobilePaneChange={setMobilePane}
                onBackToList={() => setMobileDetailOpen(false)}
                onNavigateUri={onNavigateUri}
              />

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
                    onRenameSpeaker={mutations.handleRenameSpeaker}
                    onEditSegmentText={mutations.handleEditSegmentText}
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
                    enhancing={mutations.enhancing}
                    onEnhance={() => void mutations.handleEnhanceMeeting()}
                    notesDraft={notesDraft}
                    notesDirty={notesDirty}
                    savingNotes={mutations.savingNotes}
                    onNotesDraftChange={setNotesDraft}
                    onSaveNotes={() => void mutations.handleSaveNotes()}
                    onOpenRecipe={() => {
                      setModalsMounted(true);
                      setRecipeOpen(true);
                    }}
                    hasRecipes={recipeRules.length > 0}
                    updatingActionKey={mutations.updatingActionKey}
                    onToggleAction={(item, checked) =>
                      void mutations.handleToggleActionItem(item, checked)
                    }
                    onCreateAction={mutations.handleCreateActionItem}
                    onUpdateAction={mutations.handleUpdateActionItem}
                    onDeleteAction={mutations.handleDeleteActionItem}
                    onOpenPushAction={(item) => {
                      setModalsMounted(true);
                      setPushActionTarget(item);
                    }}
                    activeKeyword={activeKeyword?.term ?? null}
                    onSelectKeyword={(kw) => {
                      setActiveKeyword(kw);
                      if (kw) setMobilePane("transcript");
                    }}
                    uploadingAttachment={mutations.uploadingAttachment}
                    onUploadAttachment={mutations.handleUploadAttachment}
                    onDeleteAttachment={mutations.handleDeleteAttachment}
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
          if (!mutations.deletingMeeting) setDeleteConfirmOpen(false);
        }}
        onConfirm={() => void mutations.handleDeleteMeeting()}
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

import {
  AudioLines,
  Clock,
  Download,
  Flame,
  ListChecks,
  MessageSquarePlus,
  PenLine,
  Play,
  Plus,
  RefreshCw,
  Save,
  ShieldCheck,
  SlidersHorizontal,
  Upload,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, isAbortError } from "@/api";
import { TonePageHeader } from "@/components/tone/page-header";
import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneAccordion, type ToneAccordionItem } from "@/components/ui/accordion";
import { ToneAlert } from "@/components/ui/alert";
import { ToneAudioPlayer } from "@/components/ui/audio-player";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneField } from "@/components/ui/field";
import { ToneFileDropzone, type ToneUploadFile } from "@/components/ui/file-dropzone";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneListCell, ToneListGroup } from "@/components/ui/list-cell";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSeparator } from "@/components/ui/separator";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneTextarea } from "@/components/ui/textarea";
import { ToneThinkingShimmer } from "@/components/ui/thinking-shimmer";
import { toneToast } from "@/components/ui/toaster";
import { ToneToolbar, ToneToolbarButton } from "@/components/ui/toolbar";
import { ToneTooltip } from "@/components/ui/tooltip";
import { apiData, type MeetingRecipeRunResult, useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import { SafeMarkdown } from "@/lib/markdown";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { toneCn } from "@/lib/tone-cn";
import { isImeComposing } from "@/lib/tone-runtime";
import type {
  MeetingItem,
  MeetingRetentionPolicy,
  MeetingRule,
  MeetingRuleKind,
  MeetingSource,
  MeetingTranscriptFormat,
  SpaceSummary,
  TableSummary,
} from "@/types";

interface MeetingsViewProps {
  spaces: SpaceSummary[];
  selectedSpaceSlug: string;
  onSelectSpace: (slug: string) => void;
  onNavigateUri?: FdbNavigateHandler;
  initialTargetId?: string;
  initialTimestamp?: string;
}

interface TranscriptLine {
  index: number;
  text: string;
  timestamp: string | null;
  seconds: number | null;
}

function parseTimeToSeconds(ts: string): number | null {
  const clean = ts.trim().replace(/^t=/i, "");
  const parts = clean.split(":").map((p) => Number.parseInt(p, 10));
  if (parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return null;
}

function extractAnchorsFromMarkdown(md: string): { cleanMd: string; anchors: string[] } {
  const anchors: string[] = [];
  const anchorCommentRe = /<!--\s*anchor:\s*t=([0-9:]+)\s*-->/gi;
  const bracketTimeRe = /\[(\d{1,2}:\d{2}(?::\d{2})?)\]/g;

  const cleanMd = md.replace(anchorCommentRe, (_m, ts: string) => {
    if (!anchors.includes(ts)) anchors.push(ts);
    return "";
  });

  for (const m of cleanMd.matchAll(bracketTimeRe)) {
    const ts = m[1];
    if (ts && !anchors.includes(ts)) anchors.push(ts);
  }
  return { cleanMd: cleanMd.trim(), anchors };
}

function parseTranscriptLines(raw: string): TranscriptLine[] {
  const lines = raw.split(/\r?\n/);
  const timeRe = /\b(\d{1,2}:\d{2}(?::\d{2})?)\b/;
  const out: TranscriptLine[] = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const text = lines[idx];
    if (!text.trim()) continue;
    const match = text.match(timeRe);
    const ts = match ? match[1] : null;
    out.push({
      index: idx,
      text,
      timestamp: ts,
      seconds: ts ? parseTimeToSeconds(ts) : null,
    });
  }
  return out;
}

function findMatchingTranscriptIndex(lines: TranscriptLine[], targetTs: string): number {
  const targetSec = parseTimeToSeconds(targetTs);
  // First try exact substring match
  const exact = lines.findIndex((l) => l.timestamp === targetTs || l.text.includes(targetTs));
  if (exact >= 0) return exact;
  if (targetSec === null) return -1;

  // Find closest timestamp <= targetSec, or closest overall
  let bestIdx = -1;
  let bestDist = Number.POSITIVE_INFINITY;
  for (let i = 0; i < lines.length; i += 1) {
    const sec = lines[i].seconds;
    if (sec === null) continue;
    const dist = Math.abs(sec - targetSec);
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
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

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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

function detectFormatFromFileName(name: string): MeetingTranscriptFormat {
  const lower = name.toLowerCase();
  if (lower.endsWith(".srt")) return "srt";
  if (lower.endsWith(".vtt")) return "vtt";
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "markdown";
  return "plain";
}

function formatByteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

export function MeetingsView({
  spaces,
  selectedSpaceSlug,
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
  const [loadedKey, setLoadedKey] = useState<string | null>(null);
  const [refreshTick, setRefreshTick] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [retryAction, setRetryAction] = useState<(() => void) | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(initialTargetId ?? null);

  // Co-writing editor state
  const [notesDraft, setNotesDraft] = useState("");
  const [savingNotes, setSavingNotes] = useState(false);
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>("__default__");
  const [enhancing, setEnhancing] = useState(false);
  const [showTranscript, setShowTranscript] = useState<boolean | null>(null);
  const [highlightedAnchor, setHighlightedAnchor] = useState<string | null>(null);
  const [highlightedLineIdx, setHighlightedLineIdx] = useState<number | null>(null);
  const transcriptLineRefs = useRef<Map<number, HTMLDivElement>>(new Map());
  const audioPlayerHostRef = useRef<HTMLDivElement | null>(null);
  const [resolvedAudioPaths, setResolvedAudioPaths] = useState<Record<string, string>>({});
  const [pendingSwitchMeeting, setPendingSwitchMeeting] = useState<MeetingItem | null>(null);

  // Interactive action-item completion (persisted via PATCH .../action-items/{item_id})
  const [completedActions, setCompletedActions] = useState<Record<string, boolean>>({});
  const [updatingActionKey, setUpdatingActionKey] = useState<string | null>(null);

  // Run Recipe dialog state (supports multi-meeting selection & displays structured output)
  const [recipeOpen, setRecipeOpen] = useState(false);
  const [recipeRuleId, setRecipeRuleId] = useState("");
  const [recipeMeetingIds, setRecipeMeetingIds] = useState<string[]>([]);
  const [recipeTableId, setRecipeTableId] = useState("");
  const [runningRecipe, setRunningRecipe] = useState(false);
  const [recipeResult, setRecipeResult] = useState<MeetingRecipeRunResult | null>(null);
  const [recipeError, setRecipeError] = useState<string | null>(null);
  const [committingRecipeRows, setCommittingRecipeRows] = useState(false);

  // Import Transcript / SRT dialog
  const [impUploadFiles, setImpUploadFiles] = useState<ToneUploadFile[]>([]);
  const [importOpen, setImportOpen] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [impTitle, setImpTitle] = useState("");
  const [impSource, setImpSource] = useState<MeetingSource>("upload");
  const [impFormat, setImpFormat] = useState<MeetingTranscriptFormat>("srt");
  const [impTranscript, setImpTranscript] = useState("");
  const [impNotes, setImpNotes] = useState("");
  const [impRetention, setImpRetention] = useState<MeetingRetentionPolicy>("keep");
  const [impConsentAck, setImpConsentAck] = useState(false);

  // Rules / Templates dialog
  const [rulesOpen, setRulesOpen] = useState(false);
  const [creatingRule, setCreatingRule] = useState(false);
  const [rulesError, setRulesError] = useState<string | null>(null);
  const [ruleKind, setRuleKind] = useState<MeetingRuleKind>("template");
  const [ruleName, setRuleName] = useState("");
  const [rulePrompt, setRulePrompt] = useState("");

  // Upload Audio / Video for ASR Transcription dialog
  const [transcribeOpen, setTranscribeOpen] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [transcribeError, setTranscribeError] = useState<string | null>(null);
  const [asrTitle, setAsrTitle] = useState("");
  const [asrFile, setAsrFile] = useState<File | null>(null);
  const [asrLanguage, setAsrLanguage] = useState("auto");
  const [asrNotes, setAsrNotes] = useState("");
  const [asrRetention, setAsrRetention] = useState<MeetingRetentionPolicy>("keep");
  const [asrConsentAck, setAsrConsentAck] = useState(false);

  const spaceOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () =>
      spaces.map((sp) => ({
        value: sp.slug,
        label: sp.name,
        description: sp.slug,
      })),
    [spaces],
  );

  const sourceOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "upload", label: t("meetings.source.upload") },
      { value: "im_import", label: t("meetings.source.im_import") },
      { value: "audio_ingest", label: t("meetings.source.audio_ingest") },
      { value: "desktop_dual_track", label: t("meetings.source.desktop_dual_track") },
    ],
    [t],
  );

  const formatOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "srt", label: "SRT (.srt)" },
      { value: "vtt", label: "WebVTT (.vtt)" },
      { value: "markdown", label: "Markdown (.md)" },
      { value: "json", label: "JSON (.json)" },
      { value: "plain", label: "Plain (.txt)" },
    ],
    [],
  );

  const retentionOptions = useMemo<ReadonlyArray<ToneSegmentedOption<MeetingRetentionPolicy>>>(
    () => [
      { value: "keep", label: t("meetings.retention.keep") },
      { value: "burn_24h", label: t("meetings.retention.burn_24h") },
      { value: "burn_7d", label: t("meetings.retention.burn_7d") },
    ],
    [t],
  );

  const ruleKindOptions = useMemo<ReadonlyArray<ToneSegmentedOption<MeetingRuleKind>>>(
    () => [
      { value: "template", label: t("meetings.rulesDialog.kind.template") },
      { value: "recipe", label: t("meetings.rulesDialog.kind.recipe") },
    ],
    [t],
  );

  const asrLanguageOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "auto", label: t("meetings.transcribeDialog.lang.auto") },
      { value: "zh", label: t("meetings.transcribeDialog.lang.zh") },
      { value: "en", label: t("meetings.transcribeDialog.lang.en") },
      { value: "ja", label: t("meetings.transcribeDialog.lang.ja") },
    ],
    [t],
  );

  const templateOptions = useMemo<ReadonlyArray<ToneSelectOption>>(() => {
    const templates = rules.filter((r) => r.kind === "template" && r.enabled !== false);
    return [
      { value: "__default__", label: t("meetings.templateDefault") },
      ...templates.map((tpl) => ({
        value: tpl.id,
        label: tpl.name,
      })),
    ];
  }, [rules, t]);

  const recipeRules = useMemo(
    () => rules.filter((r) => r.kind === "recipe" && r.enabled !== false),
    [rules],
  );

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

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const key = `${activeSpaceSlug}:${refreshTick}`;
    Promise.all([
      api.listMeetings(activeSpaceSlug, { signal: controller.signal }),
      api.listMeetingRules(activeSpaceSlug, { signal: controller.signal }).catch(() => []),
      api.listTables(activeSpaceSlug, { signal: controller.signal }).catch(() => []),
    ])
      .then(([meetingList, ruleList, tableList]) => {
        if (!active) return;
        setMeetings(meetingList);
        setRules(ruleList);
        setSpaceTables(tableList);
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
        (m.enhanced_md ?? "").toLowerCase().includes(q),
    );
  }, [meetingSearch, meetings]);

  const selectedMeeting = useMemo(
    () => meetings.find((m) => m.id === selectedId) ?? null,
    [meetings, selectedId],
  );

  useEffect(() => {
    if (!selectedId) return;
    let active = true;
    const controller = new AbortController();
    api
      .getMeeting(selectedId, { signal: controller.signal })
      .then((detail) => {
        if (!active) return;
        const serverNotes = detail.user_notes_md ?? "";
        const prevSaved = savedNotesByIdRef.current[detail.id];
        const isDirty = prevSaved !== undefined && notesDraftRef.current !== prevSaved;
        savedNotesByIdRef.current[detail.id] = serverNotes;
        if (!isDirty) {
          setNotesDraft(serverNotes);
        }
        setMeetings((prev) => prev.map((m) => (m.id === detail.id ? { ...m, ...detail } : m)));
      })
      .catch(() => {});
    return () => {
      active = false;
      controller.abort();
    };
  }, [selectedId]);

  function commitSelectMeeting(meeting: MeetingItem) {
    setSelectedId(meeting.id);
    const notes = meeting.user_notes_md ?? "";
    savedNotesByIdRef.current[meeting.id] = notes;
    setNotesDraft(notes);
    setShowTranscript(null);
    setHighlightedAnchor(null);
    setHighlightedLineIdx(null);
  }

  function handleSelectMeeting(meeting: MeetingItem) {
    if (meeting.id === selectedId) return;
    if (selectedMeeting && notesDraft !== (selectedMeeting.user_notes_md ?? "")) {
      setPendingSwitchMeeting(meeting);
      return;
    }
    commitSelectMeeting(meeting);
  }

  const parsedEnhanced = useMemo(
    () => extractAnchorsFromMarkdown(selectedMeeting?.enhanced_md ?? ""),
    [selectedMeeting?.enhanced_md],
  );

  const transcriptLines = useMemo(
    () => parseTranscriptLines(selectedMeeting?.transcript_md ?? ""),
    [selectedMeeting?.transcript_md],
  );

  const meetingSpaceSlug = selectedMeeting?.space_slug || activeSpaceSlug;
  const selectedAudioFileId = selectedMeeting?.audio_file_id?.trim() || "";
  const audioCacheKey = selectedAudioFileId ? `${meetingSpaceSlug}:${selectedAudioFileId}` : "";
  const summaryAudioPath = extractAudioPath(selectedMeeting);

  // Resolve meeting.audio_file_id UUID -> space VFS rel_path for streaming playback
  useEffect(() => {
    if (!selectedAudioFileId || summaryAudioPath) return;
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
  }, [audioCacheKey, meetingSpaceSlug, resolvedAudioPaths, selectedAudioFileId, summaryAudioPath]);

  const audioUrl = useMemo(() => {
    if (summaryAudioPath) {
      return api.getDownloadUrl(meetingSpaceSlug, summaryAudioPath);
    }
    if (!selectedAudioFileId) return null;
    if (!UUID_PATTERN.test(selectedAudioFileId)) {
      return api.getDownloadUrl(meetingSpaceSlug, selectedAudioFileId);
    }
    const resolvedRel = resolvedAudioPaths[audioCacheKey];
    return resolvedRel ? api.getDownloadUrl(meetingSpaceSlug, resolvedRel) : null;
  }, [audioCacheKey, meetingSpaceSlug, resolvedAudioPaths, selectedAudioFileId, summaryAudioPath]);

  const resolvedAnchor = highlightedAnchor ?? (initialTimestamp || null);
  const resolvedLineIdx = useMemo(() => {
    if (highlightedLineIdx !== null) return highlightedLineIdx;
    if (initialTimestamp && transcriptLines.length > 0) {
      const idx = findMatchingTranscriptIndex(transcriptLines, initialTimestamp);
      return idx >= 0 ? idx : null;
    }
    return null;
  }, [highlightedLineIdx, initialTimestamp, transcriptLines]);
  const transcriptVisible =
    showTranscript !== null
      ? showTranscript
      : Boolean(initialTimestamp && resolvedLineIdx !== null);

  useEffect(() => {
    if (!transcriptVisible || resolvedLineIdx === null) return;
    const raf = window.requestAnimationFrame(() => {
      const node = transcriptLineRefs.current.get(resolvedLineIdx);
      node?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [transcriptVisible, resolvedLineIdx]);

  function jumpToTimestamp(ts: string) {
    setHighlightedAnchor(ts);
    setShowTranscript(true);
    const matchIdx = findMatchingTranscriptIndex(transcriptLines, ts);
    setHighlightedLineIdx(matchIdx >= 0 ? matchIdx : null);

    const targetSec = parseTimeToSeconds(ts);
    if (targetSec !== null) {
      const audioEl = audioPlayerHostRef.current?.querySelector("audio");
      if (audioEl) {
        try {
          audioEl.currentTime = targetSec;
          audioEl.dispatchEvent(new Event("timeupdate"));
        } catch {
          // Ignore if metadata is not yet loaded
        }
      }
    }
  }

  async function handleToggleActionItem(
    meeting: MeetingItem,
    itemId: string | undefined,
    actionKey: string,
    checked: boolean,
  ) {
    setCompletedActions((prev) => ({ ...prev, [actionKey]: checked }));
    if (!itemId) return;
    setUpdatingActionKey(actionKey);
    setError(null);
    setRetryAction(null);
    try {
      const updated = await apiData.updateMeetingActionItem(meeting.id, itemId, {
        status: checked ? "done" : "open",
      });
      setMeetings((prev) => prev.map((m) => (m.id === updated.id ? { ...m, ...updated } : m)));
      toneToast.success(td("meetings.ext.actionUpdatedToast"));
    } catch (err) {
      setCompletedActions((prev) => ({ ...prev, [actionKey]: !checked }));
      setError(err instanceof Error ? err.message : t("meetings.loadFailed"));
      setRetryAction(() => () => {
        void handleToggleActionItem(meeting, itemId, actionKey, checked);
      });
    } finally {
      setUpdatingActionKey(null);
    }
  }

  function handleExportMarkdown() {
    if (!selectedMeeting) return;
    const parts = [
      `# ${selectedMeeting.title}`,
      "",
      notesDraft.trim() ? `## ${t("meetings.humanNotesTitle")}\n\n${notesDraft.trim()}` : "",
      parsedEnhanced.cleanMd
        ? `## ${t("meetings.aiEnhancedTitle")}\n\n${parsedEnhanced.cleanMd}`
        : "",
    ].filter(Boolean);
    const blob = new Blob([parts.join("\n\n")], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${selectedMeeting.title.replace(/[^\w\u4e00-\u9fa5-]+/g, "-") || "meeting"}.md`;
    a.click();
    URL.revokeObjectURL(url);
  }

  const fullExportText = useMemo(() => {
    if (!selectedMeeting) return "";
    return [`# ${selectedMeeting.title}`, notesDraft.trim(), parsedEnhanced.cleanMd]
      .filter(Boolean)
      .join("\n\n---\n\n");
  }, [notesDraft, parsedEnhanced.cleanMd, selectedMeeting]);

  async function handleRunRecipe() {
    if (!selectedMeeting || !recipeRuleId || runningRecipe) return;
    const meetingIds = recipeMeetingIds.length > 0 ? recipeMeetingIds : [selectedMeeting.id];
    setRunningRecipe(true);
    setRecipeError(null);
    try {
      const res = await apiData.runMeetingRecipe({
        recipe_id: recipeRuleId,
        meeting_ids: meetingIds,
      });
      setRecipeResult(res);
      if (res.target_table_id) setRecipeTableId(res.target_table_id);
      toneToast.success(td("meetings.ext.recipeSuccess"));
    } catch (err) {
      setRecipeError(err instanceof Error ? err.message : t("meetings.loadFailed"));
    } finally {
      setRunningRecipe(false);
    }
  }

  async function handleCommitRecipeRows() {
    if (!recipeResult || committingRecipeRows) return;
    const targetTable = recipeResult.target_table_id || recipeTableId;
    if (!targetTable || recipeResult.proposed_rows.length === 0) return;
    setCommittingRecipeRows(true);
    setRecipeError(null);
    try {
      await Promise.all(
        recipeResult.proposed_rows.map((row) => api.createTableRecord(targetTable, row)),
      );
      toneToast.success(
        td("meetings.ext.recipeCommittedToast", { count: recipeResult.proposed_rows.length }),
      );
      setRecipeOpen(false);
      setRecipeResult(null);
    } catch (err) {
      setRecipeError(err instanceof Error ? err.message : t("meetings.loadFailed"));
    } finally {
      setCommittingRecipeRows(false);
    }
  }

  async function handleSelectTranscriptFiles(files: File[]) {
    const file = files[0];
    if (!file) return;
    try {
      const text = await file.text();
      setImpTranscript(text);
      setImpFormat(detectFormatFromFileName(file.name));
      if (!impTitle.trim()) {
        setImpTitle(file.name.replace(/\.[^.]+$/, ""));
      }
      setImpUploadFiles([
        {
          id: `${file.name}-${file.size}-${file.lastModified}`,
          name: file.name,
          size: formatByteSize(file.size),
          progress: 100,
          status: "done",
        },
      ]);
      setImportError(null);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : t("meetings.loadFailed"));
    }
  }

  async function handleImportMeeting() {
    if (importing) return;
    const title = impTitle.trim();
    const transcriptRaw = impTranscript.trim();
    if (!title || !transcriptRaw) {
      setImportError(t("meetings.importDialog.requiredError"));
      return;
    }
    if (!impConsentAck) {
      setImportError(t("meetings.importDialog.consentError"));
      return;
    }
    setImporting(true);
    setImportError(null);
    try {
      const created = await api.createMeeting(activeSpaceSlug, {
        title,
        source: impSource,
        transcript_raw: transcriptRaw,
        format: impFormat,
        user_notes_md: impNotes.trim() || undefined,
        consent_ack: true,
        retention_policy: impRetention,
      });
      setMeetings((prev) => [created, ...prev]);
      setSelectedId(created.id);
      setNotesDraft(created.user_notes_md ?? "");
      setImportOpen(false);
      setImpTitle("");
      setImpTranscript("");
      setImpNotes("");
      setImpUploadFiles([]);
      setImpRetention("keep");
      setImpConsentAck(false);
      toneToast.success(t("meetings.importDialog.createdToast", { title: created.title }));
    } catch (err) {
      setImportError(err instanceof Error ? err.message : t("meetings.loadFailed"));
    } finally {
      setImporting(false);
    }
  }

  async function handleSaveNotes() {
    if (!selectedMeeting || savingNotes) return;
    setSavingNotes(true);
    setError(null);
    setRetryAction(null);
    try {
      const updated = await api.updateMeetingNotes(selectedMeeting.id, notesDraft);
      savedNotesByIdRef.current[updated.id] = updated.user_notes_md ?? notesDraft;
      setMeetings((prev) => prev.map((m) => (m.id === updated.id ? { ...m, ...updated } : m)));
      toneToast.success(t("meetings.notesSavedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("meetings.loadFailed"));
      setRetryAction(() => () => {
        void handleSaveNotes();
      });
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
      const tplId = selectedTemplateId !== "__default__" ? selectedTemplateId : undefined;
      const updated = await api.enhanceMeeting(selectedMeeting.id, tplId);
      const nextNotes = updated.user_notes_md ?? notesDraft;
      savedNotesByIdRef.current[updated.id] = nextNotes;
      setMeetings((prev) => prev.map((m) => (m.id === updated.id ? { ...m, ...updated } : m)));
      setNotesDraft(nextNotes);
      toneToast.success(t("meetings.enhancedToast"));
    } catch (err) {
      setError(err instanceof Error ? err.message : t("meetings.loadFailed"));
      setRetryAction(() => () => {
        void handleEnhanceMeeting();
      });
    } finally {
      setEnhancing(false);
    }
  }

  async function handleCreateRule() {
    if (creatingRule) return;
    const name = ruleName.trim();
    const prompt = rulePrompt.trim();
    if (!name || !prompt) return;
    setCreatingRule(true);
    setRulesError(null);
    try {
      const created = await api.createMeetingRule(activeSpaceSlug, {
        kind: ruleKind,
        name,
        prompt_template: prompt,
        auto_extract: ruleKind === "recipe",
        enabled: true,
      });
      setRules((prev) => [created, ...prev]);
      setRuleName("");
      setRulePrompt("");
      toneToast.success(t("meetings.rulesDialog.createdToast", { name: created.name }));
    } catch (err) {
      setRulesError(err instanceof Error ? err.message : t("meetings.loadFailed"));
    } finally {
      setCreatingRule(false);
    }
  }

  async function handleTranscribeAudio() {
    if (transcribing) return;
    const title = asrTitle.trim();
    if (!title || !asrFile) {
      setTranscribeError(t("meetings.transcribeDialog.requiredError"));
      return;
    }
    if (!asrConsentAck) {
      setTranscribeError(t("meetings.importDialog.consentError"));
      return;
    }
    setTranscribing(true);
    setTranscribeError(null);
    try {
      const created = await api.transcribeMeetingAudio(activeSpaceSlug, {
        title,
        file: asrFile,
        filename: asrFile.name,
        mime_type: asrFile.type || undefined,
        language: asrLanguage !== "auto" ? asrLanguage : undefined,
        user_notes_md: asrNotes.trim() || undefined,
        consent_ack: true,
        retention_policy: asrRetention,
      });
      setMeetings((prev) => [created, ...prev]);
      setSelectedId(created.id);
      setNotesDraft(created.user_notes_md ?? "");
      setTranscribeOpen(false);
      setAsrTitle("");
      setAsrFile(null);
      setAsrLanguage("auto");
      setAsrNotes("");
      setAsrRetention("keep");
      setAsrConsentAck(false);
      toneToast.success(t("meetings.transcribeDialog.successToast", { title: created.title }));
    } catch (err) {
      setTranscribeError(err instanceof Error ? err.message : t("meetings.loadFailed"));
    } finally {
      setTranscribing(false);
    }
  }

  function handleSelectAudioFiles(files: File[]) {
    const file = files[0];
    if (!file) return;
    setAsrFile(file);
    if (!asrTitle.trim()) {
      setAsrTitle(file.name.replace(/\.[^.]+$/, ""));
    }
    setTranscribeError(null);
  }

  const asrUploadFiles = useMemo<ReadonlyArray<ToneUploadFile>>(() => {
    if (!asrFile) return [];
    return [
      {
        id: `${asrFile.name}-${asrFile.size}-${asrFile.lastModified}`,
        name: asrFile.name,
        size: formatByteSize(asrFile.size),
        progress: transcribing ? 60 : 100,
        status: transcribing ? "uploading" : "done",
      },
    ];
  }, [asrFile, transcribing]);

  const ruleAccordionItems = useMemo<ReadonlyArray<ToneAccordionItem>>(
    () =>
      rules.map((r) => ({
        id: r.id,
        title: r.name,
        meta: (
          <ToneBadge tone={r.kind === "template" ? "info" : "ai"}>
            {toneLocale === "zh"
              ? r.kind === "template"
                ? "模板"
                : "配方"
              : r.kind === "template"
                ? "Template"
                : "Recipe"}
          </ToneBadge>
        ),
        content: (
          <div className="space-y-2">
            <pre className="tn-prose-cjk whitespace-pre-wrap rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-2.5 font-sans text-[length:var(--tone-text-xs)] leading-relaxed text-[var(--tone-ink-secondary)]">
              {r.prompt_template}
            </pre>
            <div className="flex justify-end">
              <ToneCopyButton
                value={r.prompt_template}
                variant="ghost"
                size="xs"
                label={toneLocale === "zh" ? "复制提示词" : "Copy prompt"}
                copiedLabel={toneLocale === "zh" ? "已复制" : "Copied"}
              />
            </div>
          </div>
        ),
      })),
    [rules, toneLocale],
  );

  const notesDirty = Boolean(
    selectedMeeting && notesDraft !== (selectedMeeting.user_notes_md ?? ""),
  );
  const retryLabel = toneLocale === "zh" ? "重试" : "Retry";
  const hasSearchFilter = meetingSearch.trim().length > 0;
  const showLoadErrorEmpty = Boolean(!loading && error && meetings.length === 0);
  const importAdvancedSummary = `${t(`meetings.source.${impSource}` as TranslationKey)} · ${impFormat.toUpperCase()} · ${t(`meetings.retention.${impRetention}` as TranslationKey)}`;
  const asrAdvancedSummary = `${t(`meetings.transcribeDialog.lang.${asrLanguage}` as TranslationKey)} · ${t(`meetings.retention.${asrRetention}` as TranslationKey)}`;

  return (
    <div className="space-y-5">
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
          <>
            <ToneToolbar ariaLabel={t("nav.meetings")} locale={toneLocale}>
              <ToneToolbarButton
                onClick={() => {
                  setRulesError(null);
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
                  setTranscribeError(null);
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

            <ToneButton
              variant={!loading && meetings.length === 0 ? "secondary" : "primary"}
              size="sm"
              onClick={() => {
                setImportError(null);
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
            </ToneButton>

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
          </>
        }
      />

      {/* Flat Filter Strip */}
      <div className="flex flex-wrap items-center gap-2.5">
        <div className="w-48 max-w-full">
          <ToneSelect
            size="sm"
            value={activeSpaceSlug}
            onValueChange={onSelectSpace}
            options={spaceOptions}
            aria-label={t("meetings.spaceLabel")}
            disabled={spaceOptions.length === 0}
          />
        </div>
        <div className="w-56 max-w-full">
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
          dismissible
          onDismiss={() => {
            setError(null);
            setRetryAction(null);
          }}
          action={
            retryAction ? (
              <ToneButton variant="secondary" size="xs" onClick={retryAction}>
                {retryLabel}
              </ToneButton>
            ) : undefined
          }
        >
          {error}
        </ToneAlert>
      )}

      {/* Split Layout: Top-aligned ToneListGroup Meeting List + Unified Granola Dual-Tone Canvas */}
      <div className="grid gap-5 lg:grid-cols-12 lg:items-start">
        <div className="lg:col-span-4">
          <ToneListGroup
            variant="inset"
            className="[&>[data-slot=card]]:tone-scrollbar [&>[data-slot=card]]:max-h-[720px] [&>[data-slot=card]]:min-h-[320px] [&>[data-slot=card]]:overflow-y-auto"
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
                      {retryLabel}
                    </ToneButton>
                  }
                />
              </div>
            ) : filteredMeetings.length === 0 ? (
              <div className="p-4">
                {hasSearchFilter && meetings.length > 0 ? (
                  <ToneEmptyState
                    compact
                    illustration="search"
                    title={toneLocale === "zh" ? "未找到匹配的会议" : "No matching meetings"}
                    description={
                      toneLocale === "zh"
                        ? "尝试更换关键词，或清空搜索查看全部会议。"
                        : "Try a different keyword or clear the search filter."
                    }
                    action={
                      <ToneButton
                        variant="secondary"
                        size="sm"
                        onClick={() => setMeetingSearch("")}
                      >
                        {toneLocale === "zh" ? "清空搜索" : "Clear search"}
                      </ToneButton>
                    }
                  />
                ) : (
                  <ToneEmptyState
                    compact
                    illustration="empty"
                    title={t("meetings.emptyTitle")}
                    description={t("meetings.emptyDesc")}
                    action={
                      <ToneButton
                        variant="primary"
                        size="sm"
                        onClick={() => {
                          setImportError(null);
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
                      </ToneButton>
                    }
                  />
                )}
              </div>
            ) : (
              filteredMeetings.map((meeting) => {
                const selected = meeting.id === selectedId;
                const sourceKey = getSourceTranslationKey(meeting.source);
                const sourceLabel = sourceKey ? t(sourceKey) : meeting.source;
                const dateLabel = meeting.created_at
                  ? new Date(meeting.created_at).toLocaleDateString(
                      toneLocale === "zh" ? "zh-CN" : "en-US",
                      { month: "short", day: "numeric" },
                    )
                  : null;
                return (
                  <ToneListCell
                    key={meeting.id}
                    title={meeting.title}
                    description={
                      <span className="tone-tabular">
                        {dateLabel ? `${sourceLabel} · ${dateLabel}` : sourceLabel}
                      </span>
                    }
                    showChevron={false}
                    trailing={
                      meeting.retention_policy !== "keep" ? (
                        <ToneTooltip content={t(`meetings.retention.${meeting.retention_policy}`)}>
                          <span className="inline-flex items-center">
                            <Flame
                              aria-hidden="true"
                              className="h-3.5 w-3.5 shrink-0 text-[var(--tone-warning-ink)]"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            <span className="sr-only">
                              {t(`meetings.retention.${meeting.retention_policy}`)}
                            </span>
                          </span>
                        </ToneTooltip>
                      ) : undefined
                    }
                    onClick={() => handleSelectMeeting(meeting)}
                    className={toneCn(selected && "bg-[var(--tone-bg-selected)]")}
                  />
                );
              })
            )}
          </ToneListGroup>
        </div>

        {/* Unified Granola Document Canvas */}
        <div className="min-h-[480px] rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] lg:col-span-8">
          {!selectedMeeting ? (
            <div className="flex min-h-[360px] items-start justify-center p-6 pt-16">
              <ToneEmptyState
                compact
                illustration="inbox"
                title={toneLocale === "zh" ? "未选择会议" : "No meeting selected"}
                description={t("meetings.selectHint")}
              />
            </div>
          ) : (
            <div className="flex h-full flex-col">
              {/* Document Header */}
              <div className="space-y-3 border-b border-[var(--tone-border)] px-6 py-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0 space-y-1">
                    <h2 className="text-[length:var(--tone-text-lg)] font-semibold text-[var(--tone-ink)]">
                      {selectedMeeting.title}
                    </h2>
                    <div className="flex flex-wrap items-center gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                      {selectedMeeting.consent_ack_at && (
                        <span className="inline-flex items-center gap-1 text-[var(--tone-success-ink)]">
                          <ShieldCheck
                            aria-hidden="true"
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                          {t("meetings.consentVerified")}
                        </span>
                      )}
                      {selectedMeeting.consent_ack_at && <span aria-hidden="true">·</span>}
                      <span>{t(`meetings.retention.${selectedMeeting.retention_policy}`)}</span>
                      {selectedMeeting.raw_purged_at && (
                        <ToneBadge tone="warning">{t("meetings.rawPurged")}</ToneBadge>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <ToneCopyButton
                      value={fullExportText}
                      label={td("meetings.ext.copyMarkdown")}
                      copiedLabel={td("meetings.ext.copiedMarkdown")}
                      variant="ghost"
                      size="xs"
                    />
                    <ToneButton variant="ghost" size="xs" onClick={handleExportMarkdown}>
                      <Download
                        aria-hidden="true"
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {td("meetings.ext.exportMarkdown")}
                    </ToneButton>
                  </div>
                </div>

                {/* Inline Audio Playback when media exists */}
                {audioUrl && (
                  <div ref={audioPlayerHostRef} className="pt-1">
                    <ToneAudioPlayer
                      key={audioUrl}
                      src={audioUrl}
                      size="sm"
                      tone="primary"
                      locale={toneLocale}
                      aria-label={td("meetings.ext.audioPlayback")}
                      className="border-0 bg-[var(--tone-bg-subtle)] shadow-none"
                    />
                  </div>
                )}

                {/* Compact Enhance Bar (Demoted to secondary so page header keeps sole primary focus) */}
                <div className="flex flex-wrap items-center gap-2 pt-0.5">
                  <div className="w-52 max-w-full">
                    <ToneSelect
                      size="sm"
                      value={selectedTemplateId}
                      onValueChange={setSelectedTemplateId}
                      options={templateOptions}
                      aria-label={t("meetings.templateLabel")}
                    />
                  </div>
                  <ToneButton
                    variant="secondary"
                    size="sm"
                    loading={enhancing}
                    onClick={() => void handleEnhanceMeeting()}
                  >
                    <PenLine
                      aria-hidden="true"
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {enhancing ? t("meetings.enhancing") : t("meetings.enhanceBtn")}
                  </ToneButton>
                  {recipeRules.length > 0 && (
                    <ToneButton
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        setRecipeRuleId(recipeRules[0]?.id ?? "");
                        setRecipeMeetingIds([selectedMeeting.id]);
                        setRecipeTableId(spaceTables[0]?.id ?? "");
                        setRecipeResult(null);
                        setRecipeError(null);
                        setRecipeOpen(true);
                      }}
                    >
                      <Play
                        aria-hidden="true"
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {td("meetings.ext.runRecipe")}
                    </ToneButton>
                  )}
                </div>
              </div>

              {/* Unified Document Body: Black-Ink Notes + Single Hairline + Gray-Ink AI Enhancement */}
              <div className="space-y-6 px-6 py-5">
                {/* Zone 1: Black-Ink Human Notes */}
                <section className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                      {t("meetings.humanNotesTitle")}
                    </h3>
                    {notesDirty && (
                      <ToneButton
                        variant="secondary"
                        size="xs"
                        loading={savingNotes}
                        onClick={() => void handleSaveNotes()}
                      >
                        <Save
                          aria-hidden="true"
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {t("meetings.saveNotes")}
                      </ToneButton>
                    )}
                  </div>
                  <ToneTextarea
                    value={notesDraft}
                    onChange={(e) => setNotesDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (isImeComposing(e)) return;
                      if ((e.metaKey || e.ctrlKey) && (e.key === "s" || e.key === "Enter")) {
                        e.preventDefault();
                        if (notesDirty && !savingNotes) void handleSaveNotes();
                      }
                    }}
                    rows={5}
                    aria-label={t("meetings.humanNotesTitle")}
                    placeholder={t("meetings.humanNotesPlaceholder")}
                    className="tn-prose-cjk font-medium text-[var(--tone-ink)]"
                  />
                </section>

                {/* Single Hairline Rule */}
                <ToneSeparator />

                {/* Zone 2: Gray-Ink AI Enhanced Summary */}
                <section className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <h3 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink-secondary)]">
                        {t("meetings.aiEnhancedTitle")}
                      </h3>
                      {enhancing && <ToneThinkingShimmer text={t("meetings.enhancing")} />}
                    </div>
                    {parsedEnhanced.anchors.length > 0 && (
                      <div className="flex flex-wrap items-center gap-1">
                        {parsedEnhanced.anchors.map((ts) => {
                          const isActive = highlightedAnchor === ts;
                          return (
                            <ToneButton
                              key={ts}
                              variant="secondary"
                              size="xs"
                              aria-pressed={isActive}
                              onClick={() => jumpToTimestamp(ts)}
                              aria-label={td("meetings.ext.jumpToTimestamp", { ts })}
                              className={toneCn(
                                "font-sans tone-tabular tone-touch-target h-6 px-1.5 text-[length:var(--tone-text-xs)]",
                                isActive &&
                                  "border-[var(--tone-accent)] bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]",
                              )}
                            >
                              <Clock
                                aria-hidden="true"
                                className="h-3 w-3"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                              {ts}
                            </ToneButton>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {!parsedEnhanced.cleanMd ? (
                    <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                      {td("meetings.ext.aiEnhancedEmptyAligned")}
                    </p>
                  ) : (
                    <div className="text-[var(--tone-ink-secondary)]">
                      <SafeMarkdown
                        content={parsedEnhanced.cleanMd}
                        onNavigateUri={onNavigateUri}
                      />
                    </div>
                  )}
                </section>

                {/* Interactive Action Items */}
                {selectedMeeting.action_items && selectedMeeting.action_items.length > 0 && (
                  <>
                    <ToneSeparator />
                    <section className="space-y-2.5">
                      <div className="flex items-center gap-1.5 text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                        <ListChecks
                          aria-hidden="true"
                          className="h-4 w-4 text-[var(--tone-ink-secondary)]"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                        {t("meetings.actionItemsTitle")}
                      </div>
                      <div className="divide-y divide-[var(--tone-border-subtle)]">
                        {selectedMeeting.action_items.map((item, idx) => {
                          const actionKey = `${selectedMeeting.id}:${item.id ?? idx}`;
                          const isDone = completedActions[actionKey] ?? item.status === "done";
                          const titleText = item.title || item.task || "—";
                          return (
                            <div
                              key={actionKey}
                              className="flex flex-wrap items-center justify-between gap-2 py-2.5 text-[length:var(--tone-text-sm)]"
                            >
                              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                                <ToneCheckbox
                                  size="sm"
                                  checked={isDone}
                                  disabled={updatingActionKey === actionKey}
                                  onCheckedChange={(checked) =>
                                    void handleToggleActionItem(
                                      selectedMeeting,
                                      item.id,
                                      actionKey,
                                      checked,
                                    )
                                  }
                                  aria-label={titleText}
                                />
                                <span
                                  className={toneCn(
                                    "min-w-0 flex-1",
                                    isDone
                                      ? "text-[var(--tone-ink-muted)] line-through"
                                      : "text-[var(--tone-ink)]",
                                  )}
                                >
                                  {titleText}
                                </span>
                              </div>
                              <div className="flex shrink-0 items-center gap-1.5">
                                {(item.owner || item.assignee) && (
                                  <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                                    {item.owner || item.assignee}
                                  </span>
                                )}
                                {item.timestamp && (
                                  <ToneButton
                                    variant="ghost"
                                    size="xs"
                                    aria-label={td("meetings.ext.jumpToTimestamp", {
                                      ts: item.timestamp,
                                    })}
                                    onClick={() => jumpToTimestamp(item.timestamp!)}
                                    className="font-sans tone-tabular tone-touch-target h-6 px-1.5 text-[length:var(--tone-text-xs)]"
                                  >
                                    {item.timestamp}
                                  </ToneButton>
                                )}
                                {onNavigateUri && (
                                  <ToneButton
                                    variant="ghost"
                                    size="xs"
                                    onClick={() => {
                                      const meetingUri =
                                        selectedMeeting.source_uri ||
                                        `fdb://${encodeURIComponent(meetingSpaceSlug)}/ext:meetings/meeting/${encodeURIComponent(selectedMeeting.id)}`;
                                      const prompt = td("meetings.ext.followUpPrompt", {
                                        title: titleText,
                                        meeting: selectedMeeting.title,
                                        uri: meetingUri,
                                      });
                                      onNavigateUri(
                                        `fdb://${encodeURIComponent(meetingSpaceSlug)}/conversation?prompt=${encodeURIComponent(prompt)}`,
                                      );
                                    }}
                                    aria-label={td("meetings.ext.sendToHub")}
                                  >
                                    <MessageSquarePlus
                                      aria-hidden="true"
                                      className="h-3.5 w-3.5"
                                      strokeWidth={TONE_ICON_STROKE}
                                      absoluteStrokeWidth
                                    />
                                    {td("meetings.ext.sendToHub")}
                                  </ToneButton>
                                )}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  </>
                )}

                {/* Collapsible Interactive Transcript (ToneCollapsible + Borderless Recessed Surface) */}
                <ToneSeparator />
                <ToneCollapsible
                  open={transcriptVisible}
                  onOpenChange={setShowTranscript}
                  trigger={
                    <span className="flex items-center gap-2">
                      <span>{t("meetings.transcriptToggle")}</span>
                      {resolvedAnchor && (
                        <ToneBadge tone="info" className="font-sans tone-tabular">
                          t={resolvedAnchor}
                        </ToneBadge>
                      )}
                    </span>
                  }
                >
                  <div className="space-y-2 pt-1">
                    {resolvedAnchor && (
                      <div className="flex justify-end">
                        <ToneButton
                          variant="ghost"
                          size="xs"
                          onClick={() => {
                            setHighlightedAnchor(null);
                            setHighlightedLineIdx(null);
                          }}
                        >
                          {td("meetings.ext.clearHighlight")}
                        </ToneButton>
                      </div>
                    )}

                    {selectedMeeting.raw_purged_at ? (
                      <ToneAlert tone="warning">{t("meetings.rawPurged")}</ToneAlert>
                    ) : transcriptLines.length === 0 ? (
                      <p className="text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                        —
                      </p>
                    ) : (
                      <div className="tone-scrollbar tone-tabular max-h-[300px] space-y-1 overflow-auto rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3 font-mono text-[length:var(--tone-text-xs)] leading-relaxed">
                        {transcriptLines.map((line, i) => {
                          const isHit = resolvedLineIdx === i;
                          return (
                            <div
                              key={`${line.index}-${i}`}
                              ref={(el) => {
                                if (el) transcriptLineRefs.current.set(i, el);
                                else transcriptLineRefs.current.delete(i);
                              }}
                              className={toneCn(
                                "rounded-[var(--tone-radius-sm)] px-2 py-1 transition-colors duration-[var(--tone-dur-control)] ease-[var(--tone-ease-out)]",
                                isHit
                                  ? "bg-[var(--tone-warning-soft)] font-semibold text-[var(--tone-ink)]"
                                  : "text-[var(--tone-ink-secondary)]",
                              )}
                            >
                              {line.text}
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </ToneCollapsible>
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Run Recipe Dialog (Left Cancel -> Secondary Re-run -> Right Primary Confirm) */}
      <ToneDialog
        open={recipeOpen}
        onClose={() => {
          if (!runningRecipe && !committingRecipeRows) setRecipeOpen(false);
        }}
        closeDisabled={runningRecipe || committingRecipeRows}
        title={td("meetings.ext.runRecipe")}
        maxWidth="lg"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={runningRecipe || committingRecipeRows}
              onClick={() => setRecipeOpen(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            {recipeResult &&
            recipeResult.proposed_rows.length > 0 &&
            (recipeResult.target_table_id || recipeTableId) ? (
              <>
                <ToneButton
                  variant="secondary"
                  size="sm"
                  loading={runningRecipe}
                  disabled={!recipeRuleId || committingRecipeRows}
                  onClick={() => void handleRunRecipe()}
                >
                  {td("meetings.ext.recipeRunBtn")}
                </ToneButton>
                <ToneButton
                  variant="primary"
                  size="sm"
                  loading={committingRecipeRows}
                  disabled={runningRecipe}
                  onClick={() => void handleCommitRecipeRows()}
                >
                  {td("meetings.ext.recipeCommitRows", {
                    count: recipeResult.proposed_rows.length,
                  })}
                </ToneButton>
              </>
            ) : (
              <ToneButton
                variant="primary"
                size="sm"
                loading={runningRecipe}
                disabled={!recipeRuleId}
                onClick={() => void handleRunRecipe()}
              >
                {td("meetings.ext.recipeRunBtn")}
              </ToneButton>
            )}
          </>
        }
      >
        <div className="space-y-4">
          {recipeError && (
            <ToneAlert
              tone="destructive"
              action={
                <ToneButton
                  variant="secondary"
                  size="xs"
                  onClick={() =>
                    void (recipeResult &&
                    recipeResult.proposed_rows.length > 0 &&
                    (recipeResult.target_table_id || recipeTableId)
                      ? handleCommitRecipeRows()
                      : handleRunRecipe())
                  }
                >
                  {retryLabel}
                </ToneButton>
              }
            >
              {recipeError}
            </ToneAlert>
          )}
          {recipeRules.length === 0 ? (
            <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
              {td("meetings.ext.noRecipes")}
            </p>
          ) : (
            <>
              <div className="grid gap-4 sm:grid-cols-2">
                <ToneField htmlFor="recipe-rule" label={td("meetings.ext.recipeSelect")}>
                  <ToneSelect
                    id="recipe-rule"
                    value={recipeRuleId}
                    onValueChange={setRecipeRuleId}
                    options={recipeRules.map((r) => ({ value: r.id, label: r.name }))}
                    aria-label={td("meetings.ext.recipeSelect")}
                  />
                </ToneField>
                {spaceTables.length > 0 && (
                  <ToneField
                    htmlFor="recipe-table"
                    label={td("meetings.ext.recipeTargetTable")}
                    optionalLabel={t("common.optional")}
                  >
                    <ToneSelect
                      id="recipe-table"
                      value={recipeTableId}
                      onValueChange={setRecipeTableId}
                      options={spaceTables.map((tb) => ({ value: tb.id, label: tb.name }))}
                      aria-label={td("meetings.ext.recipeTargetTable")}
                    />
                  </ToneField>
                )}
              </div>

              {meetings.length > 1 && (
                <ToneField label={td("meetings.ext.recipeMeetings")}>
                  <div className="tone-scrollbar max-h-32 space-y-1.5 overflow-y-auto rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-2.5">
                    {meetings.slice(0, 12).map((m) => (
                      <ToneCheckbox
                        key={m.id}
                        size="sm"
                        checked={recipeMeetingIds.includes(m.id)}
                        label={m.title}
                        onCheckedChange={(checked) =>
                          setRecipeMeetingIds((prev) =>
                            checked ? [...prev, m.id] : prev.filter((id) => id !== m.id),
                          )
                        }
                      />
                    ))}
                  </div>
                </ToneField>
              )}

              {recipeResult && (
                <div className="space-y-3 border-t border-[var(--tone-border)] pt-3">
                  {recipeResult.summary_md && (
                    <SafeMarkdown
                      content={recipeResult.summary_md}
                      onNavigateUri={onNavigateUri}
                      compact
                    />
                  )}
                  {recipeResult.action_items.length > 0 && (
                    <div className="space-y-1">
                      <span className="tone-tabular text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-secondary)]">
                        {t("meetings.actionItemsTitle")} ({recipeResult.action_items.length})
                      </span>
                      <ul className="list-disc space-y-0.5 pl-4 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-secondary)]">
                        {recipeResult.action_items.map((ai, i) => (
                          <li key={ai.id ?? i}>{ai.title || ai.task}</li>
                        ))}
                      </ul>
                    </div>
                  )}
                  {recipeResult.proposed_rows.length > 0 && (
                    <div className="space-y-1.5">
                      <span className="tone-tabular text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-secondary)]">
                        {td("meetings.ext.recipeProposedRows", {
                          count: recipeResult.proposed_rows.length,
                        })}
                      </span>
                      <div className="tone-scrollbar tone-tabular max-h-40 divide-y divide-[var(--tone-border-subtle)] overflow-auto rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-2.5 font-mono text-[length:var(--tone-text-xs)]">
                        {recipeResult.proposed_rows.map((row, i) => (
                          <div key={i} className="py-1 text-[var(--tone-ink-secondary)]">
                            {Object.entries(row)
                              .map(([k, v]) => `${k}: ${String(v ?? "")}`)
                              .join(" · ")}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </ToneDialog>

      {/* Import Transcript / SRT Dialog (Essential first, advanced params folded) */}
      <ToneDialog
        open={importOpen}
        onClose={() => {
          if (!importing) setImportOpen(false);
        }}
        closeDisabled={importing}
        title={t("meetings.importDialog.title")}
        maxWidth="lg"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={importing}
              onClick={() => setImportOpen(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={importing}
              onClick={() => void handleImportMeeting()}
            >
              {t("meetings.importDialog.submit")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {importError && <ToneAlert tone="destructive">{importError}</ToneAlert>}

          <ToneField
            htmlFor="meeting-title"
            label={t("meetings.importDialog.meetingTitle")}
            required
          >
            <ToneInput
              id="meeting-title"
              value={impTitle}
              onChange={(e) => {
                setImpTitle(e.target.value);
                if (importError) setImportError(null);
              }}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter" && impTitle.trim() && impTranscript.trim() && impConsentAck) {
                  e.preventDefault();
                  void handleImportMeeting();
                }
              }}
              placeholder={t("meetings.importDialog.meetingTitlePlaceholder")}
            />
          </ToneField>

          <ToneFileDropzone
            files={impUploadFiles}
            multiple={false}
            accept=".srt,.vtt,.txt,.md,.json,text/plain,application/json"
            disabled={importing}
            locale={toneLocale}
            hint="SRT · VTT · TXT · MD · JSON"
            onFilesSelected={(selected) => void handleSelectTranscriptFiles(selected)}
            onRemoveFile={(id) => {
              setImpUploadFiles((prev) => prev.filter((f) => f.id !== id));
            }}
          />

          <ToneField
            htmlFor="meeting-transcript"
            label={t("meetings.importDialog.transcript")}
            required
          >
            <ToneTextarea
              id="meeting-transcript"
              rows={6}
              value={impTranscript}
              onChange={(e) => {
                setImpTranscript(e.target.value);
                if (importError) setImportError(null);
              }}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  void handleImportMeeting();
                }
              }}
              placeholder={t("meetings.importDialog.transcriptPlaceholder")}
              className="font-mono"
            />
          </ToneField>

          <ToneCollapsible
            className="rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]"
            trigger={
              <span className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  {toneLocale === "zh" ? "来源、格式与留存策略" : "Source, format & retention"}
                </span>
                <span className="text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                  {importAdvancedSummary}
                </span>
              </span>
            }
          >
            <div className="space-y-4 pt-1">
              <div className="grid gap-4 sm:grid-cols-2">
                <ToneField htmlFor="meeting-source" label={t("meetings.importDialog.source")}>
                  <ToneSelect
                    id="meeting-source"
                    value={impSource}
                    onValueChange={(v) => setImpSource(v as MeetingSource)}
                    options={sourceOptions}
                    aria-label={t("meetings.importDialog.source")}
                  />
                </ToneField>

                <ToneField htmlFor="meeting-format" label={t("meetings.importDialog.format")}>
                  <ToneSelect
                    id="meeting-format"
                    value={impFormat}
                    onValueChange={(v) => setImpFormat(v as MeetingTranscriptFormat)}
                    options={formatOptions}
                    aria-label={t("meetings.importDialog.format")}
                  />
                </ToneField>
              </div>

              <ToneField
                htmlFor="meeting-init-notes"
                label={t("meetings.importDialog.initialNotes")}
                optionalLabel={t("common.optional")}
              >
                <ToneTextarea
                  id="meeting-init-notes"
                  rows={2}
                  value={impNotes}
                  onChange={(e) => setImpNotes(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                  }}
                  placeholder={t("meetings.humanNotesPlaceholder")}
                />
              </ToneField>

              <ToneField label={t("meetings.importDialog.retention")}>
                <ToneSegmentedControl
                  aria-label={t("meetings.importDialog.retention")}
                  size="sm"
                  options={retentionOptions}
                  value={impRetention}
                  onChange={setImpRetention}
                />
              </ToneField>
            </div>
          </ToneCollapsible>

          <ToneCheckbox
            checked={impConsentAck}
            onCheckedChange={(next) => {
              setImpConsentAck(next);
              if (importError) setImportError(null);
            }}
            label={t("meetings.importDialog.consentLabel")}
          />
        </div>
      </ToneDialog>

      {/* Upload Audio / Video for ASR Transcription Dialog (Essential first, params folded) */}
      <ToneDialog
        open={transcribeOpen}
        onClose={() => {
          if (!transcribing) setTranscribeOpen(false);
        }}
        closeDisabled={transcribing}
        title={t("meetings.transcribeDialog.title")}
        maxWidth="lg"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={transcribing}
              onClick={() => setTranscribeOpen(false)}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={transcribing}
              onClick={() => void handleTranscribeAudio()}
            >
              <AudioLines
                aria-hidden="true"
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {transcribing
                ? t("meetings.transcribeDialog.submitting")
                : t("meetings.transcribeDialog.submit")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {transcribeError && <ToneAlert tone="destructive">{transcribeError}</ToneAlert>}

          <ToneFileDropzone
            files={asrUploadFiles}
            multiple={false}
            accept="audio/*,video/mp4,video/webm,.mp3,.wav,.m4a,.ogg,.flac,.webm,.mp4"
            disabled={transcribing}
            locale={toneLocale}
            hint="MP3 · WAV · M4A · OGG · FLAC · MP4 · WEBM"
            onFilesSelected={handleSelectAudioFiles}
            onRemoveFile={() => {
              setAsrFile(null);
            }}
          />

          {transcribing && (
            <div
              role="status"
              aria-live="polite"
              className="rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2"
            >
              <ToneThinkingShimmer
                text={
                  toneLocale === "zh"
                    ? "正在上传并转写音视频，请稍候…"
                    : "Uploading and transcribing audio…"
                }
              />
            </div>
          )}

          <ToneField
            htmlFor="asr-meeting-title"
            label={t("meetings.importDialog.meetingTitle")}
            required
          >
            <ToneInput
              id="asr-meeting-title"
              value={asrTitle}
              onChange={(e) => {
                setAsrTitle(e.target.value);
                if (transcribeError) setTranscribeError(null);
              }}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter" && asrTitle.trim() && asrFile && asrConsentAck) {
                  e.preventDefault();
                  void handleTranscribeAudio();
                }
              }}
              placeholder={t("meetings.importDialog.meetingTitlePlaceholder")}
            />
          </ToneField>

          <ToneCollapsible
            className="rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]"
            trigger={
              <span className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  {toneLocale === "zh" ? "识别语言与留存选项" : "Language & retention options"}
                </span>
                <span className="text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                  {asrAdvancedSummary}
                </span>
              </span>
            }
          >
            <div className="space-y-4 pt-1">
              <ToneField htmlFor="asr-language" label={t("meetings.transcribeDialog.language")}>
                <ToneSelect
                  id="asr-language"
                  value={asrLanguage}
                  onValueChange={setAsrLanguage}
                  options={asrLanguageOptions}
                  aria-label={t("meetings.transcribeDialog.language")}
                />
              </ToneField>

              <ToneField
                htmlFor="asr-init-notes"
                label={t("meetings.importDialog.initialNotes")}
                optionalLabel={t("common.optional")}
              >
                <ToneTextarea
                  id="asr-init-notes"
                  rows={2}
                  value={asrNotes}
                  onChange={(e) => setAsrNotes(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                  }}
                  placeholder={t("meetings.humanNotesPlaceholder")}
                />
              </ToneField>

              <ToneField label={t("meetings.importDialog.retention")}>
                <ToneSegmentedControl
                  aria-label={t("meetings.importDialog.retention")}
                  size="sm"
                  options={retentionOptions}
                  value={asrRetention}
                  onChange={setAsrRetention}
                />
              </ToneField>
            </div>
          </ToneCollapsible>

          <ToneCheckbox
            checked={asrConsentAck}
            onCheckedChange={(next) => {
              setAsrConsentAck(next);
              if (transcribeError) setTranscribeError(null);
            }}
            label={t("meetings.importDialog.consentLabel")}
          />
        </div>
      </ToneDialog>

      {/* Meeting Rules & Templates Dialog (ToneSettingsSection + ToneListGroup) */}
      <ToneDialog
        open={rulesOpen}
        onClose={() => setRulesOpen(false)}
        title={t("meetings.rulesDialog.title")}
        maxWidth="lg"
        locale={toneLocale}
        footer={
          <ToneButton variant="secondary" size="sm" onClick={() => setRulesOpen(false)}>
            {t("common.close")}
          </ToneButton>
        }
      >
        <div className="space-y-5">
          {rulesError && <ToneAlert tone="destructive">{rulesError}</ToneAlert>}

          <ToneSettingsSection title={t("meetings.rulesDialog.add")} surface={false}>
            <div className="space-y-3">
              <ToneSegmentedControl
                aria-label={t("meetings.rulesDialog.kind")}
                size="sm"
                options={ruleKindOptions}
                value={ruleKind}
                onChange={setRuleKind}
              />
              <ToneField htmlFor="rule-name" label={t("meetings.rulesDialog.name")} required>
                <ToneInput
                  id="rule-name"
                  size="sm"
                  value={ruleName}
                  onChange={(e) => {
                    setRuleName(e.target.value);
                    if (rulesError) setRulesError(null);
                  }}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (
                      e.key === "Enter" &&
                      ruleName.trim() &&
                      rulePrompt.trim() &&
                      !creatingRule
                    ) {
                      e.preventDefault();
                      void handleCreateRule();
                    }
                  }}
                  placeholder={t("meetings.rulesDialog.namePlaceholder")}
                />
              </ToneField>
              <ToneField htmlFor="rule-prompt" label={t("meetings.rulesDialog.prompt")} required>
                <ToneTextarea
                  id="rule-prompt"
                  rows={3}
                  value={rulePrompt}
                  onChange={(e) => {
                    setRulePrompt(e.target.value);
                    if (rulesError) setRulesError(null);
                  }}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (
                      (e.metaKey || e.ctrlKey) &&
                      e.key === "Enter" &&
                      ruleName.trim() &&
                      rulePrompt.trim() &&
                      !creatingRule
                    ) {
                      e.preventDefault();
                      void handleCreateRule();
                    }
                  }}
                  placeholder={t("meetings.rulesDialog.promptPlaceholder")}
                />
              </ToneField>
              <div className="flex justify-end">
                <ToneButton
                  variant="primary"
                  size="sm"
                  loading={creatingRule}
                  disabled={!ruleName.trim() || !rulePrompt.trim()}
                  onClick={() => void handleCreateRule()}
                >
                  <Plus
                    aria-hidden="true"
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {t("meetings.rulesDialog.add")}
                </ToneButton>
              </div>
            </div>
          </ToneSettingsSection>

          <ToneSettingsSection
            title={t("meetings.rulesBtn")}
            status={
              rules.length > 0 ? (
                <ToneBadge tone="neutral" className="tone-tabular">
                  {rules.length}
                </ToneBadge>
              ) : undefined
            }
            surface={false}
            bordered
          >
            {rules.length === 0 ? (
              <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                {t("meetings.rulesDialog.empty")}
              </p>
            ) : (
              <ToneAccordion type="multiple" items={ruleAccordionItems} />
            )}
          </ToneSettingsSection>
        </div>
      </ToneDialog>

      {/* Unsaved Handwritten Notes Confirmation Dialog */}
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
    </div>
  );
}

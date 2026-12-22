import {
  ArrowDown,
  ChevronDown,
  ChevronUp,
  LocateFixed,
  Pencil,
  Search,
  UserRound,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInlineEdit } from "@/components/ui/inline-edit";
import { ToneInput } from "@/components/ui/input";
import { TonePopover, TonePopoverFooter } from "@/components/ui/popover";
import { ToneTooltip } from "@/components/ui/tooltip";
import { useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import type { ToneLocale } from "@/lib/tone-format";
import { isImeComposing } from "@/lib/tone-runtime";
import type { MeetingItem } from "@/types";

import {
  computeSpeakerStats,
  findActiveSegmentIndex,
  findSearchMatchIndices,
  formatDurationHuman,
  formatMsToTimecode,
  getSpeakerSwatch,
  type MeetingSegmentLike,
  splitHighlightParts,
} from "./meeting-utils";

interface MeetingTranscriptPaneProps {
  meeting: MeetingItem;
  segments: ReadonlyArray<MeetingSegmentLike>;
  currentTimeSec: number;
  playing: boolean;
  pinnedSegmentId: string | null;
  activeKeyword: string | null;
  keywordSegmentIds: ReadonlySet<string> | null;
  toneLocale: ToneLocale;
  onClearKeywordFilter: () => void;
  onSeekToMs: (ms: number, opts?: { play?: boolean; segmentId?: string }) => void;
  onRenameSpeaker: (input: { from: string; to: string; segmentIds?: string[] }) => Promise<void>;
  onEditSegmentText: (segmentId: string, nextText: string) => Promise<void>;
}

interface SpeakerRenamePopoverProps {
  speakerName: string;
  turnCount: number;
  segmentId?: string;
  swatchDot: string;
  compactIconOnly?: boolean;
  toneLocale: ToneLocale;
  onRename: (input: { from: string; to: string; segmentIds?: string[] }) => Promise<void>;
}

function SpeakerRenamePopover({
  speakerName,
  turnCount,
  segmentId,
  swatchDot,
  compactIconOnly = false,
  toneLocale,
  onRename,
}: SpeakerRenamePopoverProps) {
  const td = useDataT();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(speakerName);
  const [scopeAll, setScopeAll] = useState(true);
  const [saving, setSaving] = useState(false);

  async function handleSubmit() {
    const trimmed = draft.trim();
    if (!trimmed || trimmed === speakerName || saving) return;
    setSaving(true);
    try {
      await onRename({
        from: speakerName,
        to: trimmed,
        segmentIds: !scopeAll && segmentId ? [segmentId] : undefined,
      });
      setOpen(false);
    } finally {
      setSaving(false);
    }
  }

  return (
    <TonePopover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setDraft(speakerName);
          setScopeAll(true);
        }
      }}
      title={td("meetings.ext.renameSpeakerTitle")}
      locale={toneLocale}
      className="w-72"
      trigger={
        compactIconOnly ? (
          <button
            type="button"
            onClick={(e) => e.stopPropagation()}
            aria-label={`${td("meetings.ext.renameSpeakerTitle")}: ${speakerName}`}
            title={td("meetings.ext.renameSpeakerTitle")}
            className="tone-focus inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
          >
            <Pencil
              aria-hidden="true"
              className="h-3 w-3"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          </button>
        ) : (
          <button
            type="button"
            onClick={(e) => e.stopPropagation()}
            className="tone-focus inline-flex max-w-[160px] cursor-pointer items-center gap-1.5 rounded-[var(--tone-radius-sm)] px-1.5 py-0.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)]"
          >
            <span
              aria-hidden="true"
              className={toneCn("size-2 shrink-0 rounded-full", swatchDot)}
            />
            <span className="truncate">{speakerName}</span>
            <Pencil
              aria-hidden="true"
              className="h-3 w-3 shrink-0 text-[var(--tone-ink-muted)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
          </button>
        )
      }
    >
      <div className="space-y-3">
        <ToneInput
          size="sm"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (isImeComposing(e)) return;
            if (e.key === "Enter") {
              e.preventDefault();
              void handleSubmit();
            }
          }}
          placeholder={td("meetings.ext.renameSpeakerPlaceholder")}
          aria-label={td("meetings.ext.renameSpeakerTitle")}
        />
        {segmentId && turnCount > 1 && (
          <div className="flex flex-col gap-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
            <label className="flex cursor-pointer items-center gap-2">
              <input
                type="radio"
                name={`rename-scope-${segmentId}`}
                checked={scopeAll}
                onChange={() => setScopeAll(true)}
                className="accent-[var(--tone-primary)]"
              />
              <span>{td("meetings.ext.renameScopeAll", { count: turnCount })}</span>
            </label>
            <label className="flex cursor-pointer items-center gap-2">
              <input
                type="radio"
                name={`rename-scope-${segmentId}`}
                checked={!scopeAll}
                onChange={() => setScopeAll(false)}
                className="accent-[var(--tone-primary)]"
              />
              <span>{td("meetings.ext.renameScopeOne")}</span>
            </label>
          </div>
        )}
      </div>
      <TonePopoverFooter>
        <ToneButton variant="ghost" size="xs" disabled={saving} onClick={() => setOpen(false)}>
          {toneLocale === "zh" ? "取消" : "Cancel"}
        </ToneButton>
        <ToneButton
          variant="primary"
          size="xs"
          loading={saving}
          disabled={!draft.trim() || draft.trim() === speakerName}
          onClick={() => void handleSubmit()}
        >
          {td("meetings.ext.renameApply")}
        </ToneButton>
      </TonePopoverFooter>
    </TonePopover>
  );
}

export function MeetingTranscriptPane({
  meeting,
  segments,
  currentTimeSec,
  playing,
  pinnedSegmentId,
  activeKeyword,
  keywordSegmentIds,
  toneLocale,
  onClearKeywordFilter,
  onSeekToMs,
  onRenameSpeaker,
  onEditSegmentText,
}: MeetingTranscriptPaneProps) {
  const { t } = useI18n();
  const td = useDataT();
  const isZh = toneLocale === "zh";

  const [searchQuery, setSearchQuery] = useState("");
  const [matchCursor, setMatchCursor] = useState(0);
  const [selectedSpeaker, setSelectedSpeaker] = useState<string | null>(null);
  const [autoFollow, setAutoFollow] = useState(true);
  const [editingSegId, setEditingSegId] = useState<string | null>(null);

  const listScrollRef = useRef<HTMLDivElement | null>(null);
  const segmentRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const programmaticScrollRef = useRef(false);

  const speakerStats = useMemo(
    () => computeSpeakerStats(segments, meeting.speakers),
    [meeting.speakers, segments],
  );

  const speakerIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    speakerStats.forEach((sp, idx) => map.set(sp.name, idx));
    return map;
  }, [speakerStats]);

  const speakerTurnMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const seg of segments) {
      const name = (seg.speaker_name || seg.speaker_id || "").trim();
      if (!name) continue;
      map.set(name, (map.get(name) ?? 0) + 1);
    }
    return map;
  }, [segments]);

  const visibleSegments = useMemo(() => {
    return segments.filter((seg) => {
      if (selectedSpeaker) {
        const name = (seg.speaker_name || seg.speaker_id || "").trim();
        if (name !== selectedSpeaker) return false;
      }
      if (activeKeyword) {
        const inKeywordIds = keywordSegmentIds && keywordSegmentIds.size > 0;
        if (inKeywordIds) {
          if (!keywordSegmentIds.has(seg.id)) {
            if (!seg.text.toLowerCase().includes(activeKeyword.toLowerCase())) return false;
          }
        } else if (!seg.text.toLowerCase().includes(activeKeyword.toLowerCase())) {
          return false;
        }
      }
      return true;
    });
  }, [activeKeyword, keywordSegmentIds, segments, selectedSpeaker]);

  const effectiveHighlightQuery = searchQuery.trim() || activeKeyword || "";

  const searchMatches = useMemo(
    () => findSearchMatchIndices(visibleSegments, searchQuery),
    [searchQuery, visibleSegments],
  );

  const activeSegmentIdx = useMemo(() => {
    if (visibleSegments.length === 0) return -1;
    if (!playing && currentTimeSec === 0) return -1;
    return findActiveSegmentIndex(visibleSegments, Math.round(currentTimeSec * 1000));
  }, [currentTimeSec, playing, visibleSegments]);

  const activeSegmentId = activeSegmentIdx >= 0 ? visibleSegments[activeSegmentIdx]?.id : null;
  const focusedSearchSegId =
    searchMatches.length > 0
      ? (visibleSegments[searchMatches[matchCursor % searchMatches.length]]?.id ?? null)
      : null;

  function scrollToSegmentId(segId: string) {
    const container = listScrollRef.current;
    const node = segmentRefs.current.get(segId);
    if (!container || !node) return;
    programmaticScrollRef.current = true;
    const containerRect = container.getBoundingClientRect();
    const nodeRect = node.getBoundingClientRect();
    const targetTop =
      container.scrollTop +
      (nodeRect.top - containerRect.top) -
      container.clientHeight / 2 +
      nodeRect.height / 2;
    container.scrollTo({
      top: Math.max(0, targetTop),
      behavior: "smooth",
    });
    window.setTimeout(() => {
      programmaticScrollRef.current = false;
    }, 450);
  }

  // Smooth auto-follow while playing
  useEffect(() => {
    if (!playing || !autoFollow || !activeSegmentId || editingSegId) return;
    scrollToSegmentId(activeSegmentId);
  }, [activeSegmentId, autoFollow, editingSegId, playing]);

  // Scroll when pinned from deep-link / chapter / action item
  useEffect(() => {
    if (!pinnedSegmentId) return;
    const raf = window.requestAnimationFrame(() => scrollToSegmentId(pinnedSegmentId));
    return () => window.cancelAnimationFrame(raf);
  }, [pinnedSegmentId]);

  // Scroll when stepping through search matches
  useEffect(() => {
    if (!focusedSearchSegId) return;
    scrollToSegmentId(focusedSearchSegId);
  }, [focusedSearchSegId, matchCursor]);

  function stepSearchMatch(delta: number) {
    if (searchMatches.length === 0) return;
    setMatchCursor((prev) => (prev + delta + searchMatches.length) % searchMatches.length);
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Speaker Distribution Bar + Filter Chips */}
      {speakerStats.length > 0 && (
        <div className="space-y-2 border-b border-[var(--tone-border)] px-4 py-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
              <UserRound
                aria-hidden="true"
                className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {td("meetings.ext.speakerStatsTitle")}
            </span>
            {selectedSpeaker && (
              <ToneButton variant="ghost" size="xs" onClick={() => setSelectedSpeaker(null)}>
                {td("meetings.ext.allSpeakers")}
              </ToneButton>
            )}
          </div>

          {/* Stacked Speaker Ratio Bar */}
          <div
            className="flex h-1.5 w-full overflow-hidden rounded-full bg-[var(--tone-bg-subtle)]"
            aria-hidden="true"
          >
            {speakerStats.map((sp, idx) => {
              const swatch = getSpeakerSwatch(idx);
              const pct = Math.max(2, Math.round((sp.ratio || 0) * 100));
              return (
                <div
                  key={sp.speaker_id || sp.name}
                  style={{ width: `${pct}%` }}
                  className={toneCn(
                    "h-full transition-[width,opacity] duration-[var(--tone-dur-control)]",
                    swatch.bar,
                    selectedSpeaker && selectedSpeaker !== sp.name && "opacity-30",
                  )}
                />
              );
            })}
          </div>

          {/* Interactive Speaker Pills + Quick Rename */}
          <div className="flex flex-wrap items-center gap-1.5">
            {speakerStats.map((sp, idx) => {
              const swatch = getSpeakerSwatch(idx);
              const pct = Math.round((sp.ratio || 0) * 100);
              const isSelected = selectedSpeaker === sp.name;
              const turns = speakerTurnMap.get(sp.name) ?? sp.turns;
              return (
                <div
                  key={sp.speaker_id || sp.name}
                  className={toneCn(
                    "inline-flex items-center gap-1 rounded-[var(--tone-radius-pill)] border px-2 py-0.5 text-[length:var(--tone-text-xs)] transition-colors duration-[var(--tone-dur-micro)]",
                    isSelected
                      ? "border-[var(--tone-primary)] bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]"
                      : "border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-secondary)]",
                  )}
                >
                  <button
                    type="button"
                    onClick={() => setSelectedSpeaker(isSelected ? null : sp.name)}
                    className="tone-focus inline-flex cursor-pointer items-center gap-1.5"
                  >
                    <span
                      aria-hidden="true"
                      className={toneCn("size-2 shrink-0 rounded-full", swatch.dot)}
                    />
                    <span className="max-w-[110px] truncate font-medium text-[var(--tone-ink)]">
                      {sp.name}
                    </span>
                    <span className="tone-tabular text-[var(--tone-ink-muted)]">
                      {pct}% · {formatDurationHuman(sp.duration_ms, isZh)}
                    </span>
                  </button>
                  <SpeakerRenamePopover
                    speakerName={sp.name}
                    turnCount={turns}
                    swatchDot={swatch.dot}
                    compactIconOnly
                    toneLocale={toneLocale}
                    onRename={onRenameSpeaker}
                  />
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Search & Filter Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--tone-border)] px-4 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <div className="w-full max-w-[260px]">
            <ToneInput
              size="sm"
              clearable
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setMatchCursor(0);
              }}
              onClear={() => {
                setSearchQuery("");
                setMatchCursor(0);
              }}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  stepSearchMatch(e.shiftKey ? -1 : 1);
                } else if (e.key === "Escape" && searchQuery) {
                  e.preventDefault();
                  setSearchQuery("");
                }
              }}
              leadingIcon={
                <Search
                  aria-hidden="true"
                  className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              }
              placeholder={td("meetings.ext.transcriptSearchPlaceholder")}
              aria-label={td("meetings.ext.transcriptSearchPlaceholder")}
            />
          </div>

          {searchQuery.trim() && (
            <div className="flex shrink-0 items-center gap-1">
              <span className="tone-tabular px-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                {searchMatches.length > 0
                  ? `${(matchCursor % searchMatches.length) + 1}/${searchMatches.length}`
                  : "0/0"}
              </span>
              <ToneButton
                variant="ghost"
                size="icon-sm"
                disabled={searchMatches.length === 0}
                onClick={() => stepSearchMatch(-1)}
                aria-label={td("meetings.ext.prevMatch")}
                className="tone-touch-target"
              >
                <ChevronUp
                  aria-hidden="true"
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneButton>
              <ToneButton
                variant="ghost"
                size="icon-sm"
                disabled={searchMatches.length === 0}
                onClick={() => stepSearchMatch(1)}
                aria-label={td("meetings.ext.nextMatch")}
                className="tone-touch-target"
              >
                <ChevronDown
                  aria-hidden="true"
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
              </ToneButton>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {activeKeyword && (
            <ToneBadge tone="info" className="gap-1">
              <span>{td("meetings.ext.keywordFilterActive", { term: activeKeyword })}</span>
              <button
                type="button"
                onClick={onClearKeywordFilter}
                aria-label={td("meetings.ext.clearFilter")}
                className="tone-focus cursor-pointer rounded-full hover:opacity-75"
              >
                <X className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </button>
            </ToneBadge>
          )}
          <span className="hidden text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] xl:inline">
            {td("meetings.ext.doubleClickEditHint")}
          </span>
        </div>
      </div>

      {/* Independent Scrollable Transcript Feed */}
      <div className="relative min-h-0 flex-1">
        <div
          ref={listScrollRef}
          onScroll={() => {
            if (!programmaticScrollRef.current && playing && autoFollow) {
              setAutoFollow(false);
            }
          }}
          className="tone-scrollbar h-full max-h-[calc(100vh-310px)] min-h-[320px] space-y-1 overflow-y-auto px-4 py-3"
        >
          {meeting.raw_purged_at ? (
            <ToneAlert tone="warning" locale={toneLocale}>
              {t("meetings.rawPurged")}
            </ToneAlert>
          ) : visibleSegments.length === 0 ? (
            <div className="py-10 text-center text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
              {td("meetings.ext.noTranscriptYet")}
            </div>
          ) : (
            visibleSegments.map((seg) => {
              const isPlayingHere = activeSegmentId === seg.id;
              const isPinned = pinnedSegmentId === seg.id;
              const isSearchFocus = focusedSearchSegId === seg.id;
              const isEditing = editingSegId === seg.id;
              const spName = (seg.speaker_name || seg.speaker_id || "").trim();
              const spIdx = spName ? (speakerIndexMap.get(spName) ?? 0) : 0;
              const swatch = getSpeakerSwatch(spIdx);
              const turns = spName ? (speakerTurnMap.get(spName) ?? 1) : 1;
              const timecode = formatMsToTimecode(seg.start_ms);
              const canPersistEdit = !seg.id.startsWith("line-");
              const parts = splitHighlightParts(seg.text, effectiveHighlightQuery);

              return (
                <div
                  key={seg.id}
                  ref={(el) => {
                    if (el) segmentRefs.current.set(seg.id, el);
                    else segmentRefs.current.delete(seg.id);
                  }}
                  className={toneCn(
                    "group relative rounded-[var(--tone-radius-md)] border-l-2 px-3 py-2.5 transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)]",
                    isPlayingHere
                      ? "border-l-[var(--tone-accent)] bg-[var(--tone-bg-selected)]"
                      : isSearchFocus || isPinned
                        ? "border-l-[var(--tone-warning)] bg-[var(--tone-warning-soft)]"
                        : "border-l-transparent hover:bg-[var(--tone-bg-subtle)]",
                  )}
                >
                  <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {spName ? (
                        <SpeakerRenamePopover
                          speakerName={spName}
                          turnCount={turns}
                          segmentId={canPersistEdit ? seg.id : undefined}
                          swatchDot={swatch.dot}
                          toneLocale={toneLocale}
                          onRename={onRenameSpeaker}
                        />
                      ) : null}

                      <button
                        type="button"
                        onClick={() => onSeekToMs(seg.start_ms, { play: true, segmentId: seg.id })}
                        aria-label={td("meetings.ext.jumpToTimestamp", { ts: timecode })}
                        className="tone-focus tone-tabular cursor-pointer rounded-[var(--tone-radius-sm)] px-1.5 py-0.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                      >
                        {timecode}
                      </button>

                      {seg.edited && (
                        <ToneBadge tone="neutral">{td("meetings.ext.editedBadge")}</ToneBadge>
                      )}
                    </div>

                    {canPersistEdit && !isEditing && (
                      <ToneTooltip content={td("meetings.ext.doubleClickEditHint")}>
                        <button
                          type="button"
                          onClick={() => setEditingSegId(seg.id)}
                          aria-label={td("meetings.ext.doubleClickEditHint")}
                          className="tone-focus tone-touch-target inline-flex size-6 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] opacity-0 transition-opacity duration-[var(--tone-dur-micro)] group-hover:opacity-100 focus-visible:opacity-100 hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                        >
                          <Pencil
                            aria-hidden="true"
                            className="h-3 w-3"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </button>
                      </ToneTooltip>
                    )}
                  </div>

                  {isEditing && canPersistEdit ? (
                    <ToneInlineEdit
                      value={seg.text}
                      multiline
                      size="md"
                      locale={toneLocale}
                      allowEmpty={false}
                      onEditingChange={(next) => {
                        if (!next) setEditingSegId(null);
                      }}
                      onSave={async (nextText) => {
                        if (nextText.trim() && nextText.trim() !== seg.text) {
                          await onEditSegmentText(seg.id, nextText.trim());
                        }
                        setEditingSegId(null);
                      }}
                      onCancel={() => setEditingSegId(null)}
                    />
                  ) : (
                    <div
                      onClick={() => onSeekToMs(seg.start_ms, { play: true, segmentId: seg.id })}
                      onDoubleClick={() => {
                        if (canPersistEdit) setEditingSegId(seg.id);
                      }}
                      className={toneCn(
                        "tn-prose-cjk cursor-pointer text-[length:var(--tone-text-sm)] leading-relaxed",
                        isPlayingHere
                          ? "font-medium text-[var(--tone-ink)]"
                          : "text-[var(--tone-ink-secondary)]",
                      )}
                    >
                      {parts.map((part, pIdx) =>
                        part.hit ? (
                          <mark
                            key={pIdx}
                            className="rounded-[2px] bg-[var(--tone-warning-soft)] px-0.5 text-[var(--tone-ink)]"
                          >
                            {part.text}
                          </mark>
                        ) : (
                          <span key={pIdx}>{part.text}</span>
                        ),
                      )}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Floating Resume Auto-Follow Pill */}
        {playing && !autoFollow && activeSegmentId && (
          <div className="pointer-events-none absolute right-4 bottom-3 flex justify-end">
            <ToneButton
              variant="secondary"
              size="xs"
              className="pointer-events-auto shadow-[var(--tone-shadow-md)]"
              onClick={() => {
                setAutoFollow(true);
                scrollToSegmentId(activeSegmentId);
              }}
            >
              <LocateFixed
                aria-hidden="true"
                className="h-3.5 w-3.5"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {td("meetings.ext.backToPlaying")}
              <ArrowDown
                aria-hidden="true"
                className="h-3 w-3"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            </ToneButton>
          </div>
        )}
      </div>
    </div>
  );
}

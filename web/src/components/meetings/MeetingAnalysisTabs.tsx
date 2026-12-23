import {
  Bookmark,
  Clock,
  FileText,
  MessageSquarePlus,
  PenLine,
  Play,
  Plus,
  RefreshCw,
  Save,
  Send,
  Trash2,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";

import { ToneCitationChip } from "@/components/tone/citation-chip";
import { ToneSourcesBar, type ToneCitationSource } from "@/components/tone/sources-bar";
import { ToneStreamMarkdown } from "@/components/tone/stream-markdown";
import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneFileDropzone, type ToneUploadFile } from "@/components/ui/file-dropzone";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneCollapse } from "@/components/ui/presence";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSeparator } from "@/components/ui/separator";
import { ToneStatefulButton } from "@/components/ui/stateful-button";
import { ToneTabPanel, ToneTabs, type ToneTabItem } from "@/components/ui/tabs";
import { ToneTextarea } from "@/components/ui/textarea";
import { ToneThinkingShimmer } from "@/components/ui/thinking-shimmer";
import { ToneToggle } from "@/components/ui/toggle";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import { useDataT } from "@/lib/api-data";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import { toneCn } from "@/lib/tone-cn";
import type { ToneLocale } from "@/lib/tone-format";
import { isImeComposing } from "@/lib/tone-runtime";
import type {
  CreateMeetingActionItemRequest,
  MeetingActionItem,
  MeetingAttachment,
  MeetingItem,
  MeetingKeyword,
  MeetingRule,
} from "@/types";

import {
  extractAnchorsFromMarkdown,
  formatByteSize,
  formatMsToTimecode,
  MEETING_PRESET_TEMPLATES,
  parseTimestampToMs,
  stripActionItemsMarkdownSection,
} from "./meeting-utils";

export type MeetingAnalysisTabKey = "summary" | "actions" | "keywords" | "attachments";

interface MeetingAnalysisTabsProps {
  meeting: MeetingItem;
  spaceSlug: string;
  rules: ReadonlyArray<MeetingRule>;
  selectedTemplateValue: string;
  onSelectTemplateValue: (val: string) => void;
  includeAttachments: boolean;
  onIncludeAttachmentsChange: (val: boolean) => void;
  enhancing: boolean;
  onEnhance: () => void;
  notesDraft: string;
  notesDirty: boolean;
  savingNotes: boolean;
  onNotesDraftChange: (val: string) => void;
  onSaveNotes: () => void;
  onOpenRecipe: () => void;
  hasRecipes: boolean;
  updatingActionKey: string | null;
  onToggleAction: (item: MeetingActionItem, checked: boolean) => void;
  onCreateAction: (input: CreateMeetingActionItemRequest) => Promise<void>;
  onUpdateAction: (
    itemId: string,
    patch: { title?: string; owner?: string; due_date?: string; priority?: string },
  ) => Promise<void>;
  onDeleteAction: (itemId: string) => Promise<void>;
  onOpenPushAction: (item: MeetingActionItem) => void;
  activeKeyword: string | null;
  onSelectKeyword: (kw: MeetingKeyword | null) => void;
  uploadingAttachment: boolean;
  onUploadAttachment: (file: File, importAsTranscript: boolean) => Promise<void>;
  onDeleteAttachment: (attId: string) => Promise<void>;
  onSeekToMs: (ms: number, opts?: { play?: boolean }) => void;
  onNavigateUri?: FdbNavigateHandler;
  toneLocale: ToneLocale;
}

export function MeetingAnalysisTabs({
  meeting,
  spaceSlug,
  rules,
  selectedTemplateValue,
  onSelectTemplateValue,
  includeAttachments,
  onIncludeAttachmentsChange,
  enhancing,
  onEnhance,
  notesDraft,
  notesDirty,
  savingNotes,
  onNotesDraftChange,
  onSaveNotes,
  onOpenRecipe,
  hasRecipes,
  updatingActionKey,
  onToggleAction,
  onCreateAction,
  onUpdateAction,
  onDeleteAction,
  onOpenPushAction,
  activeKeyword,
  onSelectKeyword,
  uploadingAttachment,
  onUploadAttachment,
  onDeleteAttachment,
  onSeekToMs,
  onNavigateUri,
  toneLocale,
}: MeetingAnalysisTabsProps) {
  const { t } = useI18n();
  const td = useDataT();
  const [activeTab, setActiveTab] = useState<MeetingAnalysisTabKey>("summary");

  // New action item inline form
  const [addingAction, setAddingAction] = useState(false);
  const [newActionTitle, setNewActionTitle] = useState("");
  const [newActionOwner, setNewActionOwner] = useState("");
  const [newActionDue, setNewActionDue] = useState("");
  const [newActionPriority, setNewActionPriority] = useState<"high" | "medium" | "low">("medium");
  const [savingNewAction, setSavingNewAction] = useState(false);

  // Inline editing existing action item
  const [editingActionId, setEditingActionId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editOwner, setEditOwner] = useState("");
  const [editDue, setEditDue] = useState("");
  const [editPriority, setEditPriority] = useState<string>("medium");
  const [savingEditAction, setSavingEditAction] = useState(false);

  // Attachments upload
  const [importSubAsTranscript, setImportSubAsTranscript] = useState(true);
  const [deletingAttId, setDeletingAttId] = useState<string | null>(null);
  const [uploadingFileMeta, setUploadingFileMeta] = useState<ToneUploadFile | null>(null);

  const templateOptions = useMemo<ReadonlyArray<ToneSelectOption>>(() => {
    const presets: ToneSelectOption[] = MEETING_PRESET_TEMPLATES.map((tpl) => ({
      value: `preset:${tpl.key}`,
      label: td(tpl.labelKey),
    }));
    const customRules = rules
      .filter((r) => r.kind === "template" && r.enabled !== false)
      .map((r) => ({
        value: `rule:${r.id}`,
        label: r.name,
        description: td("meetings.ext.customTemplatesGroup"),
      }));
    return [...presets, ...customRules];
  }, [rules, td]);

  const priorityOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "high", label: td("meetings.ext.actionPriority.high") },
      { value: "medium", label: td("meetings.ext.actionPriority.medium") },
      { value: "low", label: td("meetings.ext.actionPriority.low") },
    ],
    [td],
  );

  const actionItems = meeting.action_items ?? [];
  const chapters = useMemo(() => meeting.chapters ?? [], [meeting.chapters]);
  const keywords = meeting.keywords ?? [];
  const attachments = meeting.attachments ?? [];

  const parsedEnhanced = useMemo(() => {
    const extracted = extractAnchorsFromMarkdown(meeting.enhanced_md ?? "");
    const cleanMd =
      actionItems.length > 0
        ? stripActionItemsMarkdownSection(extracted.cleanMd)
        : extracted.cleanMd;
    return { cleanMd, anchors: extracted.anchors };
  }, [actionItems.length, meeting.enhanced_md]);

  const anchorCitationSources = useMemo<ReadonlyArray<ToneCitationSource>>(() => {
    const out: ToneCitationSource[] = [];
    parsedEnhanced.anchors.slice(0, 8).forEach((ts, idx) => {
      out.push({
        id: `anchor-${ts}-${idx}`,
        index: idx + 1,
        title: ts,
        domain: td("meetings.ext.tab.summary"),
        excerpt: `${meeting.title} · ${ts}`,
      });
    });
    if (out.length === 0 && chapters.length > 0) {
      chapters.slice(0, 6).forEach((ch, idx) => {
        const ts = formatMsToTimecode(ch.start_ms);
        out.push({
          id: `chapter-${ch.id}`,
          index: idx + 1,
          title: `${ts} · ${ch.title}`,
          domain: td("meetings.ext.chaptersTitle"),
          excerpt: ch.summary || ch.title,
        });
      });
    }
    return out;
  }, [chapters, meeting.title, parsedEnhanced.anchors, td]);

  function handleSelectAnchorCitation(src: ToneCitationSource) {
    if (src.id.startsWith("chapter-")) {
      const chId = src.id.slice("chapter-".length);
      const ch = chapters.find((item) => item.id === chId);
      if (ch) {
        onSeekToMs(ch.start_ms, { play: true });
        return;
      }
    }
    const ms = parseTimestampToMs(src.title);
    if (ms !== null) onSeekToMs(ms, { play: true });
  }

  const tabItems = useMemo<ReadonlyArray<ToneTabItem<MeetingAnalysisTabKey>>>(
    () => [
      {
        value: "summary",
        label: td("meetings.ext.tab.summary"),
      },
      {
        value: "actions",
        label: td("meetings.ext.tab.actions"),
        badge: actionItems.length > 0 ? actionItems.length : undefined,
      },
      {
        value: "keywords",
        label: td("meetings.ext.tab.keywords"),
        badge: keywords.length > 0 ? keywords.length : undefined,
      },
      {
        value: "attachments",
        label: td("meetings.ext.tab.attachments"),
        badge: attachments.length > 0 ? attachments.length : undefined,
      },
    ],
    [actionItems.length, attachments.length, keywords.length, td],
  );

  async function handleSubmitNewAction() {
    const title = newActionTitle.trim();
    if (!title || savingNewAction) return;
    setSavingNewAction(true);
    try {
      await onCreateAction({
        title,
        owner: newActionOwner.trim() || undefined,
        due_date: newActionDue.trim() || undefined,
        priority: newActionPriority,
      });
      setNewActionTitle("");
      setNewActionOwner("");
      setNewActionDue("");
      setNewActionPriority("medium");
      setAddingAction(false);
    } finally {
      setSavingNewAction(false);
    }
  }

  function startEditAction(item: MeetingActionItem) {
    if (!item.id) return;
    setEditingActionId(item.id);
    setEditTitle(item.title || item.task || "");
    setEditOwner(item.owner || item.assignee || "");
    setEditDue(item.due_date || item.due || "");
    setEditPriority(item.priority || "medium");
  }

  async function handleSaveEditAction() {
    if (!editingActionId || !editTitle.trim() || savingEditAction) return;
    setSavingEditAction(true);
    try {
      await onUpdateAction(editingActionId, {
        title: editTitle.trim(),
        owner: editOwner.trim(),
        due_date: editDue.trim(),
        priority: editPriority,
      });
      setEditingActionId(null);
    } finally {
      setSavingEditAction(false);
    }
  }

  function getAttachmentStatusLabel(status: string): string {
    switch (status) {
      case "ready":
        return td("meetings.ext.attachmentStatus.ready");
      case "pending":
        return td("meetings.ext.attachmentStatus.pending");
      case "fallback":
        return td("meetings.ext.attachmentStatus.fallback");
      case "failed":
        return td("meetings.ext.attachmentStatus.failed");
      default:
        return status;
    }
  }

  function getAttachmentBadgeTone(att: MeetingAttachment) {
    switch (att.parse_status) {
      case "ready":
        return "success" as const;
      case "pending":
        return "info" as const;
      case "fallback":
        return "warning" as const;
      case "failed":
        return "destructive" as const;
      default:
        return "neutral" as const;
    }
  }

  const TAB_ORDER: ReadonlyArray<MeetingAnalysisTabKey> = [
    "summary",
    "actions",
    "keywords",
    "attachments",
  ];
  const prevTabIndexRef = useRef(0);
  const [tabDirection, setTabDirection] = useState(1);

  const handleTabChange = (next: MeetingAnalysisTabKey) => {
    const nextIdx = TAB_ORDER.indexOf(next);
    setTabDirection(nextIdx >= prevTabIndexRef.current ? 1 : -1);
    prevTabIndexRef.current = nextIdx;
    setActiveTab(next);
  };

  return (
    <ToneTabs
      items={tabItems}
      value={activeTab}
      onChange={handleTabChange}
      size="sm"
      locale={toneLocale}
      ariaLabel={td("meetings.ext.mobileWorkspaceTab.analysis")}
      rootClassName="flex min-h-0 min-w-0 max-w-full flex-1 flex-col gap-0"
      className="w-full max-w-full border-b border-[var(--tone-border)] px-3 py-2 [&_[role=tab]]:px-2.5"
    >
      <ToneTransitionPanel
        activeKey={activeTab}
        direction={tabDirection}
        className="flex min-h-0 min-w-0 flex-1 flex-col"
      >
        {/* TAB 1: Smart Summary, Chapters & Black-Ink Notes */}
        <ToneTabPanel
          value="summary"
          className="tone-scrollbar min-h-0 min-w-0 max-w-full flex-1 max-h-[calc(100vh-310px)] overflow-y-auto px-3.5 py-3.5 sm:px-4 sm:py-4"
        >
          <div className="min-w-0 max-w-full space-y-5">
            {/* Template Switcher & Regenerate Controls */}
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-0 flex-1 basis-[150px]">
                  <ToneSelect
                    size="sm"
                    value={selectedTemplateValue}
                    onValueChange={onSelectTemplateValue}
                    options={templateOptions}
                    aria-label={t("meetings.templateLabel")}
                  />
                </div>
                <ToneButton variant="secondary" size="sm" loading={enhancing} onClick={onEnhance}>
                  <PenLine
                    aria-hidden="true"
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {enhancing ? t("meetings.enhancing") : td("meetings.ext.regenerateBtn")}
                </ToneButton>
                {hasRecipes && (
                  <ToneButton variant="ghost" size="sm" onClick={onOpenRecipe}>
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

              {attachments.length > 0 && (
                <ToneCheckbox
                  size="sm"
                  checked={includeAttachments}
                  onCheckedChange={onIncludeAttachmentsChange}
                  label={td("meetings.ext.includeAttachments")}
                />
              )}
            </div>

            {/* Smart Chapters Timeline */}
            <section className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="inline-flex items-center gap-1.5 text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                  <Bookmark
                    aria-hidden="true"
                    className="h-3.5 w-3.5 text-[var(--tone-ink-secondary)]"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {td("meetings.ext.chaptersTitle")}
                </h3>
                {chapters.length > 0 && (
                  <ToneBadge tone="neutral" className="tone-tabular">
                    {chapters.length}
                  </ToneBadge>
                )}
              </div>

              {chapters.length === 0 ? (
                <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                  {td("meetings.ext.noChapters")}
                </p>
              ) : (
                <div className="space-y-1.5 border-l border-[var(--tone-border)] pl-3">
                  {chapters.map((ch) => {
                    const ts = formatMsToTimecode(ch.start_ms);
                    return (
                      <ToneButton
                        key={ch.id}
                        variant="ghost"
                        size="sm"
                        onClick={() => onSeekToMs(ch.start_ms, { play: true })}
                        className="group h-auto w-full flex-col items-stretch justify-start gap-0.5 whitespace-normal px-2.5 py-2 text-left font-normal hover:bg-[var(--tone-bg-subtle)]"
                      >
                        <div className="flex w-full items-baseline justify-between gap-2">
                          <span className="text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)] group-hover:text-[var(--tone-ink)]">
                            {ch.title}
                          </span>
                          <span className="tone-tabular shrink-0 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                            {ts}
                          </span>
                        </div>
                        {ch.summary ? (
                          <p className="mt-0.5 text-[length:var(--tone-text-sm)] leading-relaxed text-[var(--tone-ink-secondary)]">
                            {ch.summary}
                          </p>
                        ) : null}
                      </ToneButton>
                    );
                  })}
                </div>
              )}
            </section>

            <ToneSeparator />

            {/* Structured AI Summary */}
            <section className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h3 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink-secondary)]">
                    {t("meetings.aiEnhancedTitle")}
                  </h3>
                  {enhancing && <ToneThinkingShimmer text={t("meetings.enhancing")} />}
                </div>
                {parsedEnhanced.anchors.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1">
                    {anchorCitationSources.slice(0, 6).map((src) => (
                      <ToneCitationChip
                        key={src.id}
                        source={src}
                        locale={toneLocale}
                        onSelect={handleSelectAnchorCitation}
                      />
                    ))}
                  </div>
                )}
              </div>

              {!parsedEnhanced.cleanMd ? (
                <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                  {td("meetings.ext.aiEnhancedEmptyAligned")}
                </p>
              ) : (
                <div className="min-w-0 max-w-full space-y-3 text-[var(--tone-ink-secondary)]">
                  <ToneStreamMarkdown
                    content={parsedEnhanced.cleanMd}
                    mode="static"
                    isAnimating={enhancing}
                    citations={anchorCitationSources}
                    onSelectCitation={(cit) => {
                      const matched = anchorCitationSources.find((s) => s.id === cit.id);
                      if (matched) handleSelectAnchorCitation(matched);
                    }}
                    onNavigateUri={onNavigateUri}
                    locale={toneLocale}
                  />
                  {anchorCitationSources.length > 0 && (
                    <ToneSourcesBar
                      sources={anchorCitationSources}
                      locale={toneLocale}
                      onSelectSource={handleSelectAnchorCitation}
                    />
                  )}
                </div>
              )}
            </section>

            <ToneSeparator />

            {/* Independent Human Notes (Black-Ink Co-Writing) */}
            <section className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                  {t("meetings.humanNotesTitle")}
                </h3>
                {notesDirty && (
                  <ToneStatefulButton
                    variant="secondary"
                    size="sm"
                    locale={toneLocale}
                    status={savingNotes ? "loading" : "idle"}
                    idleIcon={
                      <Save
                        aria-hidden="true"
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    }
                    idleLabel={t("meetings.saveNotes")}
                    loadingLabel={t("meetings.saveNotes")}
                    onClick={onSaveNotes}
                  />
                )}
              </div>
              <ToneTextarea
                value={notesDraft}
                onChange={(e) => onNotesDraftChange(e.target.value)}
                onKeyDown={(e) => {
                  if (isImeComposing(e)) return;
                  if (
                    (e.metaKey || e.ctrlKey) &&
                    (e.key.toLowerCase() === "s" || e.key === "Enter")
                  ) {
                    e.preventDefault();
                    if (notesDirty && !savingNotes) onSaveNotes();
                  }
                }}
                rows={4}
                aria-label={t("meetings.humanNotesTitle")}
                placeholder={t("meetings.humanNotesPlaceholder")}
                className="tn-prose-cjk font-medium text-[var(--tone-ink)]"
              />
            </section>
          </div>
        </ToneTabPanel>

        {/* TAB 2: Action Items CRUD + Push to Table/Project */}
        <ToneTabPanel
          value="actions"
          className="tone-scrollbar min-h-0 flex-1 max-h-[calc(100vh-310px)] overflow-y-auto px-4 py-4"
        >
          <div className="space-y-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                {t("meetings.actionItemsTitle")}
              </h3>
              <ToneButton
                variant="secondary"
                size="xs"
                onClick={() => setAddingAction((prev) => !prev)}
              >
                <Plus
                  aria-hidden="true"
                  className="h-3.5 w-3.5"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {td("meetings.ext.addActionBtn")}
              </ToneButton>
            </div>

            <ToneCollapse open={addingAction}>
              <ToneCard variant="subtle" radius="md" className="space-y-2.5 p-3">
                <ToneInput
                  size="sm"
                  value={newActionTitle}
                  onChange={(e) => setNewActionTitle(e.target.value)}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleSubmitNewAction();
                    }
                  }}
                  placeholder={td("meetings.ext.actionTitlePlaceholder")}
                  aria-label={td("meetings.ext.actionTitlePlaceholder")}
                />
                <div className="grid gap-2 sm:grid-cols-3">
                  <ToneInput
                    size="sm"
                    value={newActionOwner}
                    onChange={(e) => setNewActionOwner(e.target.value)}
                    placeholder={td("meetings.ext.actionOwnerPlaceholder")}
                    aria-label={td("meetings.ext.actionOwnerPlaceholder")}
                  />
                  <ToneInput
                    size="sm"
                    value={newActionDue}
                    onChange={(e) => setNewActionDue(e.target.value)}
                    placeholder={td("meetings.ext.actionDuePlaceholder")}
                    aria-label={td("meetings.ext.actionDuePlaceholder")}
                  />
                  <ToneSelect
                    size="sm"
                    value={newActionPriority}
                    onValueChange={(v) => setNewActionPriority(v as "high" | "medium" | "low")}
                    options={priorityOptions}
                    aria-label="Priority"
                  />
                </div>
                <div className="flex justify-end gap-1.5">
                  <ToneButton variant="ghost" size="xs" onClick={() => setAddingAction(false)}>
                    {t("common.cancel")}
                  </ToneButton>
                  <ToneButton
                    variant="primary"
                    size="xs"
                    loading={savingNewAction}
                    disabled={!newActionTitle.trim()}
                    onClick={() => void handleSubmitNewAction()}
                  >
                    {t("common.save")}
                  </ToneButton>
                </div>
              </ToneCard>
            </ToneCollapse>

            {actionItems.length === 0 ? (
              <ToneEmptyState
                compact
                illustration="empty"
                title={td("meetings.ext.noActionItems")}
              />
            ) : (
              <ToneAnimatedList className="divide-y divide-[var(--tone-border-subtle)]">
                {actionItems.map((item, idx) => {
                  const key = item.id ?? `idx-${idx}`;
                  const isDone = item.status === "done";
                  const titleText = item.title || item.task || "—";
                  const ownerText = item.owner || item.assignee || "";
                  const dueText = item.due_date || item.due || "";
                  const tsMs =
                    typeof item.start_ms === "number" && Number.isFinite(item.start_ms)
                      ? item.start_ms
                      : parseTimestampToMs(item.timestamp);
                  const tsLabel =
                    item.timestamp || (tsMs !== null ? formatMsToTimecode(tsMs) : null);
                  const isEditingThis = Boolean(item.id && editingActionId === item.id);

                  if (isEditingThis) {
                    return (
                      <ToneAnimatedItem key={key} className="space-y-2 py-3">
                        <ToneInput
                          size="sm"
                          value={editTitle}
                          onChange={(e) => setEditTitle(e.target.value)}
                          onKeyDown={(e) => {
                            if (isImeComposing(e)) return;
                            if (e.key === "Enter") {
                              e.preventDefault();
                              void handleSaveEditAction();
                            } else if (e.key === "Escape") {
                              setEditingActionId(null);
                            }
                          }}
                          aria-label={td("meetings.ext.actionTitlePlaceholder")}
                        />
                        <div className="grid gap-2 sm:grid-cols-3">
                          <ToneInput
                            size="sm"
                            value={editOwner}
                            onChange={(e) => setEditOwner(e.target.value)}
                            placeholder={td("meetings.ext.actionOwnerPlaceholder")}
                          />
                          <ToneInput
                            size="sm"
                            value={editDue}
                            onChange={(e) => setEditDue(e.target.value)}
                            placeholder={td("meetings.ext.actionDuePlaceholder")}
                          />
                          <ToneSelect
                            size="sm"
                            value={editPriority}
                            onValueChange={setEditPriority}
                            options={priorityOptions}
                          />
                        </div>
                        <div className="flex justify-end gap-1.5">
                          <ToneButton
                            variant="ghost"
                            size="xs"
                            onClick={() => setEditingActionId(null)}
                          >
                            {t("common.cancel")}
                          </ToneButton>
                          <ToneButton
                            variant="primary"
                            size="xs"
                            loading={savingEditAction}
                            disabled={!editTitle.trim()}
                            onClick={() => void handleSaveEditAction()}
                          >
                            {t("common.save")}
                          </ToneButton>
                        </div>
                      </ToneAnimatedItem>
                    );
                  }

                  return (
                    <ToneAnimatedItem key={key} className="space-y-1.5 py-3">
                      <div className="flex items-start gap-2.5">
                        <div className="pt-0.5">
                          <ToneCheckbox
                            size="sm"
                            checked={isDone}
                            disabled={updatingActionKey === key}
                            onCheckedChange={(checked) => onToggleAction(item, checked)}
                            aria-label={titleText}
                          />
                        </div>
                        <div className="min-w-0 flex-1 space-y-1">
                          <div
                            className={toneCn(
                              "text-[length:var(--tone-text-sm)] leading-snug",
                              isDone
                                ? "text-[var(--tone-ink-muted)] line-through"
                                : "text-[var(--tone-ink)]",
                            )}
                          >
                            {titleText}
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                            {ownerText && <ToneBadge tone="neutral">{ownerText}</ToneBadge>}
                            {dueText && (
                              <ToneBadge tone="neutral" className="tone-tabular">
                                {dueText}
                              </ToneBadge>
                            )}
                            {item.priority === "high" && (
                              <ToneBadge tone="warning">
                                {td("meetings.ext.actionPriority.high")}
                              </ToneBadge>
                            )}
                            {item.pushed_targets && item.pushed_targets.length > 0 && (
                              <ToneBadge tone="success">{td("meetings.ext.pushedBadge")}</ToneBadge>
                            )}
                            {tsMs !== null && tsLabel && (
                              <ToneButton
                                variant="ghost"
                                size="xs"
                                onClick={() => onSeekToMs(tsMs, { play: true })}
                                className="tone-tabular h-6 gap-1 px-1.5 text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-secondary)] hover:text-[var(--tone-ink)]"
                              >
                                <Clock
                                  aria-hidden="true"
                                  className="h-3 w-3"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                                {tsLabel}
                              </ToneButton>
                            )}
                          </div>
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center justify-end gap-1 pl-6">
                        {item.id && (
                          <>
                            <ToneButton
                              variant="ghost"
                              size="xs"
                              onClick={() => startEditAction(item)}
                              aria-label={td("meetings.ext.editAction")}
                            >
                              <PenLine
                                aria-hidden="true"
                                className="h-3 w-3"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                            </ToneButton>
                            <ToneButton
                              variant="ghost"
                              size="xs"
                              onClick={() => onOpenPushAction(item)}
                            >
                              <Send
                                aria-hidden="true"
                                className="h-3 w-3"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                              {td("meetings.ext.pushActionBtn")}
                            </ToneButton>
                          </>
                        )}
                        {onNavigateUri && (
                          <ToneButton
                            variant="ghost"
                            size="xs"
                            onClick={() => {
                              const meetingUri = `fdb://${encodeURIComponent(spaceSlug)}/meetings/meeting/${encodeURIComponent(meeting.id)}`;
                              const prompt = td("meetings.ext.followUpPrompt", {
                                title: titleText,
                                meeting: meeting.title,
                                uri: meetingUri,
                              });
                              onNavigateUri(
                                `fdb://${encodeURIComponent(spaceSlug)}/conversation?prompt=${encodeURIComponent(prompt)}`,
                              );
                            }}
                            aria-label={td("meetings.ext.sendToHub")}
                          >
                            <MessageSquarePlus
                              aria-hidden="true"
                              className="h-3 w-3"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            {td("meetings.ext.sendToHub")}
                          </ToneButton>
                        )}
                        {item.id && (
                          <ToneButton
                            variant="ghost"
                            size="xs"
                            onClick={() => void onDeleteAction(item.id!)}
                            aria-label={td("meetings.ext.deleteAction")}
                          >
                            <Trash2
                              aria-hidden="true"
                              className="h-3 w-3 text-[var(--tone-ink-muted)]"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          </ToneButton>
                        )}
                      </div>
                    </ToneAnimatedItem>
                  );
                })}
              </ToneAnimatedList>
            )}
          </div>
        </ToneTabPanel>

        {/* TAB 3: Keyword Cloud */}
        <ToneTabPanel
          value="keywords"
          className="tone-scrollbar min-h-0 flex-1 max-h-[calc(100vh-310px)] overflow-y-auto px-4 py-4"
        >
          <div className="space-y-3">
            <div className="space-y-1">
              <h3 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                {td("meetings.ext.keywordsTitle")}
              </h3>
              <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                {td("meetings.ext.keywordsHint")}
              </p>
            </div>

            {keywords.length === 0 ? (
              <ToneEmptyState compact illustration="empty" title={td("meetings.ext.noKeywords")} />
            ) : (
              <div className="flex flex-wrap gap-2">
                {keywords.map((kw) => {
                  const isActive = activeKeyword === kw.term;
                  return (
                    <ToneToggle
                      key={kw.term}
                      variant="outline"
                      size="xs"
                      pressed={isActive}
                      onPressedChange={(pressed) => {
                        if (!pressed) {
                          onSelectKeyword(null);
                        } else {
                          onSelectKeyword(kw);
                          if (kw.timestamps_ms && kw.timestamps_ms.length > 0) {
                            onSeekToMs(kw.timestamps_ms[0], { play: false });
                          }
                        }
                      }}
                      className="rounded-[var(--tone-radius-pill)] px-3"
                    >
                      <span>{kw.term}</span>
                      <span className="tone-tabular text-[var(--tone-ink-muted)]">{kw.count}</span>
                    </ToneToggle>
                  );
                })}
              </div>
            )}
          </div>
        </ToneTabPanel>

        {/* TAB 4: Meeting Attachments */}
        <ToneTabPanel
          value="attachments"
          className="tone-scrollbar min-h-0 flex-1 max-h-[calc(100vh-310px)] overflow-y-auto px-4 py-4"
        >
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                {td("meetings.ext.attachmentsTitle")}
              </h3>
              <ToneCheckbox
                size="sm"
                checked={importSubAsTranscript}
                onCheckedChange={setImportSubAsTranscript}
                label={td("meetings.ext.attachmentImportAsTranscript")}
              />
            </div>

            <ToneFileDropzone
              files={uploadingAttachment && uploadingFileMeta ? [uploadingFileMeta] : []}
              multiple={false}
              accept=".pdf,.docx,.pptx,.md,.txt,.srt,.vtt,.csv"
              disabled={uploadingAttachment}
              locale={toneLocale}
              hint={td("meetings.ext.attachmentsHint")}
              onFilesSelected={(files) => {
                const file = files[0];
                if (!file) return;
                const isSub = /\.(srt|vtt)$/i.test(file.name);
                setUploadingFileMeta({
                  id: `${file.name}-${file.size}-${file.lastModified}`,
                  name: file.name,
                  size: formatByteSize(file.size),
                  progress: 60,
                  status: "uploading",
                });
                void onUploadAttachment(file, isSub && importSubAsTranscript).finally(() => {
                  setUploadingFileMeta(null);
                });
              }}
              onRemoveFile={() => setUploadingFileMeta(null)}
            />

            {attachments.length === 0 ? (
              <ToneEmptyState
                compact
                illustration="inbox"
                title={td("meetings.ext.noAttachments")}
              />
            ) : (
              <div className="space-y-2">
                <ToneAnimatedList className="space-y-2">
                  {attachments.map((att) => (
                    <ToneAnimatedItem key={att.id}>
                      <ToneCard radius="md" className="space-y-2 px-3 py-2.5">
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex min-w-0 items-start gap-2">
                            <FileText
                              aria-hidden="true"
                              className="mt-0.5 h-4 w-4 shrink-0 text-[var(--tone-ink-muted)]"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            <div className="min-w-0">
                              <div className="truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]">
                                {att.filename}
                              </div>
                              <div className="tone-tabular flex flex-wrap items-center gap-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                                <span>{formatByteSize(att.size_bytes)}</span>
                                {att.char_count > 0 && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <span>
                                      {td("meetings.ext.attachmentPreviewChars", {
                                        count: att.char_count,
                                      })}
                                    </span>
                                  </>
                                )}
                              </div>
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            <ToneBadge tone={getAttachmentBadgeTone(att)}>
                              {getAttachmentStatusLabel(att.parse_status)}
                            </ToneBadge>
                            <ToneButton
                              variant="ghost"
                              size="icon-sm"
                              loading={deletingAttId === att.id}
                              aria-label={t("common.delete")}
                              onClick={async () => {
                                setDeletingAttId(att.id);
                                try {
                                  await onDeleteAttachment(att.id);
                                } finally {
                                  setDeletingAttId(null);
                                }
                              }}
                            >
                              <Trash2
                                aria-hidden="true"
                                className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                                strokeWidth={TONE_ICON_STROKE}
                                absoluteStrokeWidth
                              />
                            </ToneButton>
                          </div>
                        </div>

                        {att.parse_error && (
                          <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-danger-ink)]">
                            {att.parse_error}
                          </p>
                        )}

                        {att.extracted_text && (
                          <ToneCollapsible
                            trigger={
                              <span className="text-[length:var(--tone-text-xs)] text-[var(--tone-ink-secondary)]">
                                {att.extracted_text.slice(0, 72)}
                                {att.extracted_text.length > 72 ? "…" : ""}
                              </span>
                            }
                          >
                            <pre className="tone-scrollbar max-h-40 overflow-auto whitespace-pre-wrap rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-subtle)] p-2.5 font-sans text-[length:var(--tone-text-xs)] leading-relaxed text-[var(--tone-ink-secondary)]">
                              {att.extracted_text}
                            </pre>
                          </ToneCollapsible>
                        )}
                      </ToneCard>
                    </ToneAnimatedItem>
                  ))}
                </ToneAnimatedList>

                <div className="flex justify-end pt-1">
                  <ToneButton variant="secondary" size="xs" loading={enhancing} onClick={onEnhance}>
                    <RefreshCw
                      aria-hidden="true"
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                    {td("meetings.ext.reanalyzeWithFiles")}
                  </ToneButton>
                </div>
              </div>
            )}
          </div>
        </ToneTabPanel>
      </ToneTransitionPanel>
    </ToneTabs>
  );
}

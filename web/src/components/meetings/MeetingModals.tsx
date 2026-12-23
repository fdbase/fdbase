import { AudioLines, Plus } from "lucide-react";
import { useMemo, useState } from "react";

import { api } from "@/api";
import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneStreamMarkdown } from "@/components/tone/stream-markdown";
import { ToneAccordion, type ToneAccordionItem } from "@/components/ui/accordion";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneCard } from "@/components/ui/card";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneField } from "@/components/ui/field";
import { ToneFileDropzone, type ToneUploadFile } from "@/components/ui/file-dropzone";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneScrollArea } from "@/components/ui/scroll-area";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneTagInput } from "@/components/ui/tag-input";
import { ToneTextarea } from "@/components/ui/textarea";
import { ToneThinkingShimmer } from "@/components/ui/thinking-shimmer";
import { toneToast } from "@/components/ui/toaster";
import { apiData, type MeetingRecipeRunResult, useDataT } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import type { FdbNavigateHandler } from "@/lib/navigation";
import type { ToneLocale } from "@/lib/tone-format";
import { isImeComposing } from "@/lib/tone-runtime";
import type {
  MeetingActionItem,
  MeetingASRStatus,
  MeetingItem,
  MeetingRetentionPolicy,
  MeetingRule,
  MeetingRuleKind,
  MeetingSource,
  MeetingTemplateKey,
  MeetingTranscriptFormat,
  ProjectItem,
  TableSummary,
} from "@/types";

import {
  detectTranscriptFormat,
  formatByteSize,
  MEETING_PRESET_TEMPLATES,
  resolveAsrUnconfiguredHint,
} from "./meeting-utils";

export interface MeetingModalsProps {
  spaceSlug: string;
  meetings: ReadonlyArray<MeetingItem>;
  selectedMeeting: MeetingItem | null;
  rules: ReadonlyArray<MeetingRule>;
  spaceTables: ReadonlyArray<TableSummary>;
  spaceProjects: ReadonlyArray<ProjectItem>;
  asrStatus: MeetingASRStatus | null;
  toneLocale: ToneLocale;
  onNavigateUri?: FdbNavigateHandler;

  // Dialog open states
  importOpen: boolean;
  onCloseImport: () => void;
  transcribeOpen: boolean;
  onCloseTranscribe: () => void;
  rulesOpen: boolean;
  onCloseRules: () => void;
  recipeOpen: boolean;
  onCloseRecipe: () => void;
  renameOpen: boolean;
  onCloseRename: () => void;
  pushActionTarget: MeetingActionItem | null;
  onClosePushAction: () => void;

  // Callbacks
  onMeetingCreated: (meeting: MeetingItem) => void;
  onMeetingUpdated: (meeting: MeetingItem) => void;
  onRuleCreated: (rule: MeetingRule) => void;
}

export function MeetingModals({
  spaceSlug,
  meetings,
  selectedMeeting,
  rules,
  spaceTables,
  spaceProjects,
  asrStatus,
  toneLocale,
  onNavigateUri,
  importOpen,
  onCloseImport,
  transcribeOpen,
  onCloseTranscribe,
  rulesOpen,
  onCloseRules,
  recipeOpen,
  onCloseRecipe,
  renameOpen,
  onCloseRename,
  pushActionTarget,
  onClosePushAction,
  onMeetingCreated,
  onMeetingUpdated,
  onRuleCreated,
}: MeetingModalsProps) {
  const { t } = useI18n();
  const td = useDataT();
  const retryLabel = t("common.retry");

  // Import Transcript state
  const [impUploadFiles, setImpUploadFiles] = useState<ToneUploadFile[]>([]);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [impTitle, setImpTitle] = useState("");
  const [impSource, setImpSource] = useState<MeetingSource>("upload");
  const [impFormat, setImpFormat] = useState<MeetingTranscriptFormat>("srt");
  const [impTranscript, setImpTranscript] = useState("");
  const [impNotes, setImpNotes] = useState("");
  const [impRetention, setImpRetention] = useState<MeetingRetentionPolicy>("keep");
  const [impConsentAck, setImpConsentAck] = useState(false);

  // Upload Audio / Video state
  const [transcribing, setTranscribing] = useState(false);
  const [transcribeError, setTranscribeError] = useState<string | null>(null);
  const [asrTitle, setAsrTitle] = useState("");
  const [asrFile, setAsrFile] = useState<File | null>(null);
  const [asrLanguage, setAsrLanguage] = useState("auto");
  const [asrTemplateKey, setAsrTemplateKey] = useState<MeetingTemplateKey>("general");
  const [asrHotwords, setAsrHotwords] = useState<string[]>([]);
  const [asrNotes, setAsrNotes] = useState("");
  const [asrRetention, setAsrRetention] = useState<MeetingRetentionPolicy>("keep");
  const [asrConsentAck, setAsrConsentAck] = useState(false);

  // Rules / Templates state
  const [creatingRule, setCreatingRule] = useState(false);
  const [rulesError, setRulesError] = useState<string | null>(null);
  const [ruleKind, setRuleKind] = useState<MeetingRuleKind>("template");
  const [ruleName, setRuleName] = useState("");
  const [rulePrompt, setRulePrompt] = useState("");

  // Run Recipe state
  const recipeRules = useMemo(
    () => rules.filter((r) => r.kind === "recipe" && r.enabled !== false),
    [rules],
  );
  const [recipeRuleId, setRecipeRuleId] = useState("");
  const [recipeMeetingIds, setRecipeMeetingIds] = useState<string[] | null>(null);
  const [recipeTableId, setRecipeTableId] = useState("");
  const [runningRecipe, setRunningRecipe] = useState(false);
  const [recipeResult, setRecipeResult] = useState<MeetingRecipeRunResult | null>(null);
  const [recipeError, setRecipeError] = useState<string | null>(null);
  const [committingRecipeRows, setCommittingRecipeRows] = useState(false);

  // Rename meeting state
  const [renameDraft, setRenameDraft] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);

  // Push action item state
  const [pushKind, setPushKind] = useState<"table" | "project" | null>(null);
  const [pushTableId, setPushTableId] = useState("");
  const [pushProjectId, setPushProjectId] = useState("");
  const [pushingAction, setPushingAction] = useState(false);
  const [pushError, setPushError] = useState<string | null>(null);

  const activeRecipeRuleId = recipeRuleId || recipeRules[0]?.id || "";
  const activeRecipeMeetingIds = recipeMeetingIds ?? (selectedMeeting ? [selectedMeeting.id] : []);
  const activeRecipeTableId = recipeTableId || spaceTables[0]?.id || "";
  const activeRenameDraft = renameDraft ?? selectedMeeting?.title ?? "";
  const activePushKind = pushKind ?? (spaceTables.length > 0 ? "table" : "project");
  const activePushTableId = pushTableId || spaceTables[0]?.id || "";
  const activePushProjectId = pushProjectId || spaceProjects[0]?.id || "";

  function handleCloseRecipeDialog() {
    setRecipeResult(null);
    setRecipeError(null);
    setRecipeMeetingIds(null);
    onCloseRecipe();
  }

  function handleCloseRenameDialog() {
    setRenameDraft(null);
    setRenameError(null);
    onCloseRename();
  }

  function handleClosePushDialog() {
    setPushKind(null);
    setPushTableId("");
    setPushProjectId("");
    setPushError(null);
    onClosePushAction();
  }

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

  const presetTemplateOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => MEETING_PRESET_TEMPLATES.map((tpl) => ({ value: tpl.key, label: td(tpl.labelKey) })),
    [td],
  );

  const pushKindOptions = useMemo<ReadonlyArray<ToneSegmentedOption<"table" | "project">>>(
    () => [
      { value: "table", label: td("meetings.ext.pushToTable") },
      { value: "project", label: td("meetings.ext.pushToProject") },
    ],
    [td],
  );

  const asrUploadFiles = useMemo<ReadonlyArray<ToneUploadFile>>(() => {
    if (!asrFile) return [];
    return [
      {
        id: `${asrFile.name}-${asrFile.size}-${asrFile.lastModified}`,
        name: asrFile.name,
        size: formatByteSize(asrFile.size),
        progress: transcribing ? 50 : 100,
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
            {r.kind === "template"
              ? t("meetings.rulesDialog.kind.template")
              : t("meetings.rulesDialog.kind.recipe")}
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
                label={t("meetings.copyPrompt")}
                copiedLabel={t("meetings.copiedPrompt")}
              />
            </div>
          </div>
        ),
      })),
    [rules, t],
  );

  async function handleSelectTranscriptFiles(files: File[]) {
    const file = files[0];
    if (!file) return;
    try {
      const text = await file.text();
      setImpTranscript(text);
      setImpFormat(detectTranscriptFormat(file.name));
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
      setImportError(formatHumanError(err, t, "meetings.loadFailed").message);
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
      const created = await api.createMeeting(spaceSlug, {
        title,
        source: impSource,
        transcript_raw: transcriptRaw,
        format: impFormat,
        user_notes_md: impNotes.trim() || undefined,
        consent_ack: true,
        retention_policy: impRetention,
      });
      onMeetingCreated(created);
      onCloseImport();
      setImpTitle("");
      setImpTranscript("");
      setImpNotes("");
      setImpUploadFiles([]);
      setImpRetention("keep");
      setImpConsentAck(false);
      toneToast.success(t("meetings.importDialog.createdToast", { title: created.title }));
    } catch (err) {
      setImportError(formatHumanError(err, t, "meetings.loadFailed").message);
    } finally {
      setImporting(false);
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
    const hotwords = asrHotwords.map((s) => s.trim()).filter(Boolean);

    try {
      const created = await api.transcribeMeetingAudio(spaceSlug, {
        title,
        file: asrFile,
        filename: asrFile.name,
        mime_type: asrFile.type || undefined,
        language: asrLanguage !== "auto" ? asrLanguage : undefined,
        hotwords: hotwords.length > 0 ? hotwords : undefined,
        user_notes_md: asrNotes.trim() || undefined,
        consent_ack: true,
        retention_policy: asrRetention,
        template_key: asrTemplateKey,
        auto_enhance: true,
        async: true,
      });
      onMeetingCreated(created);
      onCloseTranscribe();
      setAsrTitle("");
      setAsrFile(null);
      setAsrLanguage("auto");
      setAsrHotwords([]);
      setAsrNotes("");
      setAsrRetention("keep");
      setAsrConsentAck(false);
      if (created.status === "audio_only") {
        toneToast.success(td("meetings.ext.recorderCreatedAudioOnly"));
      } else {
        toneToast.success(t("meetings.transcribeDialog.successToast", { title: created.title }));
      }
    } catch (err) {
      setTranscribeError(formatHumanError(err, t, "meetings.loadFailed").message);
    } finally {
      setTranscribing(false);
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
      const created = await api.createMeetingRule(spaceSlug, {
        kind: ruleKind,
        name,
        prompt_template: prompt,
        auto_extract: ruleKind === "recipe",
        enabled: true,
      });
      onRuleCreated(created);
      setRuleName("");
      setRulePrompt("");
      toneToast.success(t("meetings.rulesDialog.createdToast", { name: created.name }));
    } catch (err) {
      setRulesError(formatHumanError(err, t, "meetings.loadFailed").message);
    } finally {
      setCreatingRule(false);
    }
  }

  async function handleRunRecipe() {
    if (!selectedMeeting || !activeRecipeRuleId || runningRecipe) return;
    const meetingIds =
      activeRecipeMeetingIds.length > 0 ? activeRecipeMeetingIds : [selectedMeeting.id];
    setRunningRecipe(true);
    setRecipeError(null);
    try {
      const res = await apiData.runMeetingRecipe({
        recipe_id: activeRecipeRuleId,
        meeting_ids: meetingIds,
      });
      setRecipeResult(res);
      if (res.target_table_id) setRecipeTableId(res.target_table_id);
      toneToast.success(td("meetings.ext.recipeSuccess"));
    } catch (err) {
      setRecipeError(formatHumanError(err, t, "meetings.loadFailed").message);
    } finally {
      setRunningRecipe(false);
    }
  }

  async function handleCommitRecipeRows() {
    if (!recipeResult || committingRecipeRows) return;
    const targetTable = recipeResult.target_table_id || activeRecipeTableId;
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
      handleCloseRecipeDialog();
    } catch (err) {
      setRecipeError(formatHumanError(err, t, "meetings.loadFailed").message);
    } finally {
      setCommittingRecipeRows(false);
    }
  }

  async function handleConfirmRename() {
    if (!selectedMeeting || !activeRenameDraft.trim() || renaming) return;
    setRenaming(true);
    setRenameError(null);
    try {
      const updated = await api.updateMeeting(selectedMeeting.id, {
        title: activeRenameDraft.trim(),
      });
      onMeetingUpdated(updated);
      toneToast.success(td("meetings.ext.renamedToast"));
      handleCloseRenameDialog();
    } catch (err) {
      setRenameError(formatHumanError(err, t, "meetings.loadFailed").message);
    } finally {
      setRenaming(false);
    }
  }

  async function handleConfirmPushAction() {
    if (!selectedMeeting || !pushActionTarget?.id || pushingAction) return;
    const targetId = activePushKind === "table" ? activePushTableId : activePushProjectId;
    if (!targetId) return;
    setPushingAction(true);
    setPushError(null);
    try {
      const res = await api.pushMeetingActionItem(selectedMeeting.id, pushActionTarget.id, {
        target_kind: activePushKind,
        target_id: targetId,
      });
      if (res.meeting) onMeetingUpdated(res.meeting);
      toneToast.success(td("meetings.ext.pushSuccessToast"));
      handleClosePushDialog();
    } catch (err) {
      setPushError(formatHumanError(err, t, "meetings.loadFailed").message);
    } finally {
      setPushingAction(false);
    }
  }

  const importAdvancedSummary = `${t(`meetings.source.${impSource}` as TranslationKey)} · ${impFormat.toUpperCase()} · ${t(`meetings.retention.${impRetention}` as TranslationKey)}`;
  const asrAdvancedSummary = `${t(`meetings.transcribeDialog.lang.${asrLanguage}` as TranslationKey)} · ${t(`meetings.retention.${asrRetention}` as TranslationKey)}`;

  return (
    <>
      {/* Run Recipe Dialog (Fixed vertical block layout for multi-select meetings) */}
      <ToneDialog
        open={recipeOpen}
        onClose={() => {
          if (!runningRecipe && !committingRecipeRows) handleCloseRecipeDialog();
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
              onClick={handleCloseRecipeDialog}
            >
              {t("common.cancel")}
            </ToneButton>
            {recipeResult &&
            recipeResult.proposed_rows.length > 0 &&
            (recipeResult.target_table_id || activeRecipeTableId) ? (
              <>
                <ToneButton
                  variant="secondary"
                  size="sm"
                  loading={runningRecipe}
                  disabled={!activeRecipeRuleId || committingRecipeRows}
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
                disabled={!activeRecipeRuleId}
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
              locale={toneLocale}
              title={toneLocale === "zh" ? "配方执行失败" : "Recipe failed"}
              action={
                <ToneButton
                  variant="secondary"
                  size="xs"
                  onClick={() =>
                    void (recipeResult &&
                    recipeResult.proposed_rows.length > 0 &&
                    (recipeResult.target_table_id || activeRecipeTableId)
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
            <ToneEmptyState compact illustration="empty" title={td("meetings.ext.noRecipes")} />
          ) : (
            <>
              <div className="grid gap-4 sm:grid-cols-2">
                <ToneField htmlFor="recipe-rule" label={td("meetings.ext.recipeSelect")}>
                  <ToneSelect
                    id="recipe-rule"
                    value={activeRecipeRuleId}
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
                      value={activeRecipeTableId}
                      onValueChange={setRecipeTableId}
                      options={spaceTables.map((tb) => ({ value: tb.id, label: tb.name }))}
                      aria-label={td("meetings.ext.recipeTargetTable")}
                    />
                  </ToneField>
                )}
              </div>

              {meetings.length > 1 && (
                <ToneField label={td("meetings.ext.recipeMeetings")}>
                  <ToneScrollArea
                    maxHeight={160}
                    className="rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]"
                    viewportClassName="flex flex-col gap-2 p-3"
                  >
                    {meetings.slice(0, 12).map((m) => (
                      <div key={m.id} className="block w-full">
                        <ToneCheckbox
                          size="sm"
                          checked={activeRecipeMeetingIds.includes(m.id)}
                          label={m.title}
                          onCheckedChange={(checked) =>
                            setRecipeMeetingIds((prev) => {
                              const base = prev ?? (selectedMeeting ? [selectedMeeting.id] : []);
                              return checked ? [...base, m.id] : base.filter((id) => id !== m.id);
                            })
                          }
                        />
                      </div>
                    ))}
                  </ToneScrollArea>
                </ToneField>
              )}

              {recipeResult && (
                <div className="space-y-3 border-t border-[var(--tone-border)] pt-3">
                  {recipeResult.summary_md && (
                    <div className="min-w-0 max-w-full">
                      <ToneStreamMarkdown
                        content={recipeResult.summary_md}
                        mode="static"
                        onNavigateUri={onNavigateUri}
                        locale={toneLocale}
                      />
                    </div>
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
                      <ToneScrollArea
                        maxHeight={160}
                        orientation="both"
                        className="rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]"
                        viewportClassName="tone-tabular divide-y divide-[var(--tone-border-subtle)] p-2.5 font-mono text-[length:var(--tone-text-xs)]"
                      >
                        {recipeResult.proposed_rows.map((row, i) => (
                          <div key={i} className="py-1 text-[var(--tone-ink-secondary)]">
                            {Object.entries(row)
                              .map(([k, v]) => `${k}: ${String(v ?? "")}`)
                              .join(" · ")}
                          </div>
                        ))}
                      </ToneScrollArea>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </ToneDialog>

      {/* Import Transcript / SRT Dialog */}
      <ToneDialog
        open={importOpen}
        onClose={() => {
          if (!importing) onCloseImport();
        }}
        closeDisabled={importing}
        title={t("meetings.importDialog.title")}
        maxWidth="lg"
        locale={toneLocale}
        footer={
          <>
            <ToneButton variant="secondary" size="sm" disabled={importing} onClick={onCloseImport}>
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
          {importError && (
            <ToneAlert
              tone="destructive"
              locale={toneLocale}
              title={toneLocale === "zh" ? "导入纪要失败" : "Import failed"}
              dismissible
              onDismiss={() => setImportError(null)}
            >
              {importError}
            </ToneAlert>
          )}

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
                <span>{t("meetings.importAdvancedTitle")}</span>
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

      {/* Upload Audio / Video Dialog */}
      <ToneDialog
        open={transcribeOpen}
        onClose={() => {
          if (!transcribing) onCloseTranscribe();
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
              onClick={onCloseTranscribe}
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
          {asrStatus && !asrStatus.configured && (
            <ToneCallout tone="info" title={null}>
              {resolveAsrUnconfiguredHint(
                asrStatus.hint,
                toneLocale === "zh",
                td("meetings.ext.audioOnlyNotice"),
              )}
            </ToneCallout>
          )}

          {transcribeError && (
            <ToneAlert
              tone="destructive"
              locale={toneLocale}
              title={toneLocale === "zh" ? "提交转写失败" : "Transcription failed"}
              dismissible
              onDismiss={() => setTranscribeError(null)}
            >
              {transcribeError}
            </ToneAlert>
          )}

          <ToneFileDropzone
            files={asrUploadFiles}
            multiple={false}
            accept="audio/*,video/mp4,video/webm,.mp3,.wav,.m4a,.ogg,.flac,.webm,.mp4"
            disabled={transcribing}
            locale={toneLocale}
            hint="MP3 · WAV · M4A · OGG · FLAC · MP4 · WEBM"
            onFilesSelected={(files) => {
              const file = files[0];
              if (!file) return;
              setAsrFile(file);
              if (!asrTitle.trim()) setAsrTitle(file.name.replace(/\.[^.]+$/, ""));
              setTranscribeError(null);
            }}
            onRemoveFile={() => setAsrFile(null)}
          />

          {transcribing && (
            <div
              role="status"
              aria-live="polite"
              className="rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2"
            >
              <ToneThinkingShimmer text={t("meetings.asrTranscribingHint")} />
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
                <span>{t("meetings.asrAdvancedTitle")}</span>
                <span className="text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                  {asrAdvancedSummary}
                </span>
              </span>
            }
          >
            <div className="space-y-4 pt-1">
              <div className="grid gap-4 sm:grid-cols-2">
                <ToneField htmlFor="asr-language" label={t("meetings.transcribeDialog.language")}>
                  <ToneSelect
                    id="asr-language"
                    value={asrLanguage}
                    onValueChange={setAsrLanguage}
                    options={asrLanguageOptions}
                    aria-label={t("meetings.transcribeDialog.language")}
                  />
                </ToneField>
                <ToneField htmlFor="asr-template" label={t("meetings.templateLabel")}>
                  <ToneSelect
                    id="asr-template"
                    value={asrTemplateKey}
                    onValueChange={setAsrTemplateKey}
                    options={presetTemplateOptions}
                    aria-label={t("meetings.templateLabel")}
                  />
                </ToneField>
              </div>

              <ToneField
                htmlFor="asr-hotwords"
                label={td("meetings.ext.recorderHotwords")}
                optionalLabel={t("common.optional")}
              >
                <ToneTagInput
                  id="asr-hotwords"
                  size="sm"
                  maxTags={24}
                  locale={toneLocale}
                  value={asrHotwords}
                  onChange={setAsrHotwords}
                  placeholder={td("meetings.ext.recorderHotwordsPlaceholder")}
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

      {/* Meeting Rules & Templates Dialog */}
      <ToneDialog
        open={rulesOpen}
        onClose={onCloseRules}
        title={t("meetings.rulesDialog.title")}
        maxWidth="lg"
        locale={toneLocale}
        footer={
          <ToneButton variant="secondary" size="sm" onClick={onCloseRules}>
            {t("common.close")}
          </ToneButton>
        }
      >
        <div className="space-y-5">
          {rulesError && (
            <ToneAlert
              tone="destructive"
              locale={toneLocale}
              title={toneLocale === "zh" ? "保存规则失败" : "Failed to save rule"}
              dismissible
              onDismiss={() => setRulesError(null)}
            >
              {rulesError}
            </ToneAlert>
          )}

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
              <ToneEmptyState
                compact
                illustration="empty"
                title={t("meetings.rulesDialog.empty")}
              />
            ) : (
              <ToneAccordion type="multiple" items={ruleAccordionItems} />
            )}
          </ToneSettingsSection>
        </div>
      </ToneDialog>

      {/* Rename Meeting Dialog */}
      <ToneDialog
        open={renameOpen}
        onClose={() => {
          if (!renaming) handleCloseRenameDialog();
        }}
        closeDisabled={renaming}
        title={td("meetings.ext.renameMeeting")}
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={renaming}
              onClick={handleCloseRenameDialog}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={renaming}
              disabled={!activeRenameDraft.trim()}
              onClick={() => void handleConfirmRename()}
            >
              {t("common.save")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-3">
          {renameError && (
            <ToneAlert
              tone="destructive"
              locale={toneLocale}
              title={toneLocale === "zh" ? "重命名失败" : "Rename failed"}
              dismissible
              onDismiss={() => setRenameError(null)}
            >
              {renameError}
            </ToneAlert>
          )}
          <ToneField htmlFor="rename-meeting-input" label={t("meetings.importDialog.meetingTitle")}>
            <ToneInput
              id="rename-meeting-input"
              value={activeRenameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter" && activeRenameDraft.trim()) {
                  e.preventDefault();
                  void handleConfirmRename();
                }
              }}
            />
          </ToneField>
        </div>
      </ToneDialog>

      {/* Push Action Item to Table / Project Dialog */}
      <ToneDialog
        open={pushActionTarget !== null}
        onClose={() => {
          if (!pushingAction) handleClosePushDialog();
        }}
        closeDisabled={pushingAction}
        title={td("meetings.ext.pushActionTitle")}
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={pushingAction}
              onClick={handleClosePushDialog}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              loading={pushingAction}
              disabled={activePushKind === "table" ? !activePushTableId : !activePushProjectId}
              onClick={() => void handleConfirmPushAction()}
            >
              {td("meetings.ext.pushConfirm")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          {pushError && (
            <ToneAlert
              tone="destructive"
              locale={toneLocale}
              title={toneLocale === "zh" ? "推送行动项失败" : "Failed to push action item"}
              dismissible
              onDismiss={() => setPushError(null)}
            >
              {pushError}
            </ToneAlert>
          )}
          {pushActionTarget && (
            <ToneCard
              variant="subtle"
              radius="md"
              className="px-3 py-2 text-[length:var(--tone-text-sm)] text-[var(--tone-ink)]"
            >
              {pushActionTarget.title || pushActionTarget.task}
            </ToneCard>
          )}
          <ToneSegmentedControl
            size="sm"
            options={pushKindOptions}
            value={activePushKind}
            onChange={setPushKind}
            aria-label={td("meetings.ext.pushActionTitle")}
          />
          {activePushKind === "table" ? (
            <ToneField htmlFor="push-table" label={td("meetings.ext.pushTargetTable")}>
              <ToneSelect
                id="push-table"
                value={activePushTableId}
                onValueChange={setPushTableId}
                options={spaceTables.map((tb) => ({ value: tb.id, label: tb.name }))}
                disabled={spaceTables.length === 0}
              />
            </ToneField>
          ) : (
            <ToneField htmlFor="push-project" label={td("meetings.ext.pushTargetProject")}>
              <ToneSelect
                id="push-project"
                value={activePushProjectId}
                onValueChange={setPushProjectId}
                options={spaceProjects.map((pr) => ({ value: pr.id, label: pr.name }))}
                disabled={spaceProjects.length === 0}
              />
            </ToneField>
          )}
        </div>
      </ToneDialog>
    </>
  );
}

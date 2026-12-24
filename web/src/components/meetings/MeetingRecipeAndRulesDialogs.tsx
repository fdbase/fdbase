import { Plus } from "lucide-react";
import { useMemo, useState } from "react";

import { api } from "@/api";
import { ToneSettingsSection } from "@/components/tone/settings-section";
import { ToneStreamMarkdown } from "@/components/tone/stream-markdown";
import { ToneAccordion, type ToneAccordionItem } from "@/components/ui/accordion";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneScrollArea } from "@/components/ui/scroll-area";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect } from "@/components/ui/select";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import { apiData, type MeetingRecipeRunResult, useDataT } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { FdbNavigateHandler } from "@/lib/navigation";
import type { ToneLocale } from "@/lib/tone-format";
import { isImeComposing } from "@/lib/tone-runtime";
import type { MeetingItem, MeetingRule, MeetingRuleKind, TableSummary } from "@/types";

import { toggleRecipeMeetingId } from "./meeting-view-helpers";

export interface MeetingRecipeAndRulesDialogsProps {
  spaceSlug: string;
  meetings: ReadonlyArray<MeetingItem>;
  selectedMeeting: MeetingItem | null;
  rules: ReadonlyArray<MeetingRule>;
  spaceTables: ReadonlyArray<TableSummary>;
  toneLocale: ToneLocale;
  onNavigateUri?: FdbNavigateHandler;
  rulesOpen: boolean;
  onCloseRules: () => void;
  recipeOpen: boolean;
  onCloseRecipe: () => void;
  onRuleCreated: (rule: MeetingRule) => void;
}

export function MeetingRecipeAndRulesDialogs({
  spaceSlug,
  meetings,
  selectedMeeting,
  rules,
  spaceTables,
  toneLocale,
  onNavigateUri,
  rulesOpen,
  onCloseRules,
  recipeOpen,
  onCloseRecipe,
  onRuleCreated,
}: MeetingRecipeAndRulesDialogsProps) {
  const { t } = useI18n();
  const td = useDataT();
  const retryLabel = t("common.retry");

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

  const activeRecipeRuleId = recipeRuleId || recipeRules[0]?.id || "";
  const activeRecipeMeetingIds = recipeMeetingIds ?? (selectedMeeting ? [selectedMeeting.id] : []);
  const activeRecipeTableId = recipeTableId || spaceTables[0]?.id || "";

  function handleCloseRecipeDialog() {
    setRecipeResult(null);
    setRecipeError(null);
    setRecipeMeetingIds(null);
    onCloseRecipe();
  }

  const ruleKindOptions = useMemo<ReadonlyArray<ToneSegmentedOption<MeetingRuleKind>>>(
    () => [
      { value: "template", label: t("meetings.rulesDialog.kind.template") },
      { value: "recipe", label: t("meetings.rulesDialog.kind.recipe") },
    ],
    [t],
  );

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
                              return toggleRecipeMeetingId(base, m.id, checked);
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
    </>
  );
}

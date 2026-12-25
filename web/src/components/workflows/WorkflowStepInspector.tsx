import { Plus, Trash2, Variable } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { api } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneLabel } from "@/components/ui/label";
import { ToneSelect } from "@/components/ui/select";
import { ToneTextarea } from "@/components/ui/textarea";
import { formatHumanError } from "@/lib/human-error";
import { pickLocalized, useI18n } from "@/lib/i18n";
import type { WorkflowEventCatalogItem } from "@/lib/api-workflows-studio";
import type { ChannelItem, TableSummary } from "@/types";

import {
  buildUpstreamVariables,
  CONDITION_ON_FALSE_OPTIONS,
  CONDITION_OPERATORS,
  STEP_TYPE_META,
  type WorkflowDraft,
  type WorkflowStepV2,
} from "./workflow-types";

export interface WorkflowStepInspectorProps {
  spaceSlug: string;
  draft: WorkflowDraft;
  stepIndex: number;
  step: WorkflowStepV2;
  onUpdateStep: (patch: Partial<WorkflowStepV2>) => void;
  onUpdateConfig: (patch: Record<string, unknown>) => void;
  eventCatalog: WorkflowEventCatalogItem[];
  agents?: Array<{ id: string; name: string }>;
  channels: ChannelItem[];
  tables: TableSummary[];
}

function defaultFieldKeyForStep(type: string): string {
  switch (type) {
    case "notify":
      return "message";
    case "agent_prompt":
      return "prompt";
    case "kb_search":
      return "query";
    case "condition":
      return "left";
    case "approval_gate":
      return "summary";
    case "http_webhook":
      return "url";
    default:
      return "newRecordVal";
  }
}

export function WorkflowStepInspector({
  spaceSlug,
  draft,
  stepIndex,
  step,
  onUpdateStep,
  onUpdateConfig,
  eventCatalog,
  agents = [],
  channels,
  tables,
}: WorkflowStepInspectorProps) {
  const { toneLocale, t } = useI18n();

  const cfg = (step.config && typeof step.config === "object" ? step.config : {}) as Record<
    string,
    unknown
  >;

  const variables = useMemo(
    () => buildUpstreamVariables(draft, stepIndex, eventCatalog),
    [draft, stepIndex, eventCatalog],
  );

  const stepKey = `${step.id || stepIndex}:${step.type}`;
  // Track active text field key per step for one-click variable insertion
  const [activeFieldMap, setActiveFieldMap] = useState<Record<string, string>>({});
  const activeFieldKey = activeFieldMap[stepKey] || defaultFieldKeyForStep(step.type);
  const setActiveFieldKey = (field: string) =>
    setActiveFieldMap((prev) => ({ ...prev, [stepKey]: field }));

  // Table schema fields cache keyed by tableSlug
  const tableSlug = step.type === "table_upsert" ? String(cfg.table_slug || "") : "";
  const [tableFieldsBySlug, setTableFieldsBySlug] = useState<
    Record<string, Array<{ key: string; name: string }>>
  >({});
  const tableFields = tableSlug ? tableFieldsBySlug[tableSlug] || [] : [];
  const [newRecordKey, setNewRecordKey] = useState("");
  const [newRecordVal, setNewRecordVal] = useState("");
  const [newHeaderKey, setNewHeaderKey] = useState("");
  const [newHeaderVal, setNewHeaderVal] = useState("");
  const [webhookBodyDrafts, setWebhookBodyDrafts] = useState<Record<string, string>>({});
  const [webhookBodyErr, setWebhookBodyErr] = useState("");

  const webhookBodyDraft =
    webhookBodyDrafts[stepKey] ??
    (() => {
      try {
        return JSON.stringify(cfg.body ?? {}, null, 2);
      } catch {
        return "{}";
      }
    })();

  const setWebhookBodyDraft = (updater: string | ((prev: string) => string)) => {
    setWebhookBodyDrafts((prev) => {
      const current = prev[stepKey] ?? webhookBodyDraft;
      const next = typeof updater === "function" ? updater(current) : updater;
      return { ...prev, [stepKey]: next };
    });
  };

  useEffect(() => {
    if (step.type !== "table_upsert" || !tableSlug || !spaceSlug) return;
    const matchedTable = tables.find((t) => t.slug === tableSlug);
    if (!matchedTable) return;
    let active = true;
    api
      .getTable(matchedTable.id)
      .then((res) => {
        if (!active) return;
        const flds = (res.fields || []).map((f) => ({
          key: f.field_key || f.name,
          name: f.name,
        }));
        setTableFieldsBySlug((prev) => ({ ...prev, [tableSlug]: flds }));
      })
      .catch(() => {
        if (active) setTableFieldsBySlug((prev) => ({ ...prev, [tableSlug]: [] }));
      });
    return () => {
      active = false;
    };
  }, [step.type, spaceSlug, tableSlug, tables]);

  const insertVariable = (token: string) => {
    if (activeFieldKey === "newRecordVal") {
      setNewRecordVal((prev) => `${prev}${token}`);
      return;
    }
    if (activeFieldKey === "webhookBody") {
      setWebhookBodyDraft((prev) => `${prev}${token}`);
      return;
    }
    const current = String(cfg[activeFieldKey] ?? "");
    onUpdateConfig({ [activeFieldKey]: `${current}${token}` });
  };

  const opMeta = CONDITION_OPERATORS.find((o) => o.value === String(cfg.operator || "equals"));
  const meta = STEP_TYPE_META[step.type];

  const recordFields =
    cfg.fields && typeof cfg.fields === "object" && !Array.isArray(cfg.fields)
      ? (cfg.fields as Record<string, unknown>)
      : {};

  const headersMap =
    cfg.headers && typeof cfg.headers === "object" && !Array.isArray(cfg.headers)
      ? (cfg.headers as Record<string, string>)
      : {};

  const downstreamSteps = draft.steps
    .map((s, idx) => ({ id: s.id || `${s.type}_${idx + 1}`, name: s.name || s.type, idx }))
    .filter((s) => s.idx > stepIndex);

  return (
    <div className="min-w-0 max-w-full space-y-4">
      <div className="flex items-center justify-between gap-2">
        <ToneBadge tone={meta?.tone || "neutral"}>
          {meta ? pickLocalized(toneLocale, meta.labelZh, meta.labelEn) : step.type}
        </ToneBadge>
        <span className="font-mono text-xs text-[var(--tone-ink-muted)]">#{stepIndex + 1}</span>
      </div>

      {/* Step Identity */}
      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <div className="space-y-1">
          <ToneLabel>{t("workflows.inspector.stepName")}</ToneLabel>
          <ToneInput
            value={step.name || ""}
            onChange={(e) => onUpdateStep({ name: e.target.value })}
            placeholder={t("workflows.inspector.stepDisplayName")}
            className="sm:text-xs"
          />
        </div>
        <div className="space-y-1">
          <ToneLabel>{t("workflows.inspector.stepIdReference")}</ToneLabel>
          <ToneInput
            value={step.id || ""}
            onChange={(e) =>
              onUpdateStep({
                id: e.target.value.replace(/[^a-zA-Z0-9_-]/g, "_"),
              })
            }
            placeholder="step_1"
            className="font-mono sm:text-xs"
          />
        </div>
      </div>

      {/* Variable Picker */}
      <div className="min-w-0 space-y-1.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-2.5">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <span className="inline-flex items-center gap-1 text-xs font-medium text-[var(--tone-ink)]">
            <Variable
              className="h-3.5 w-3.5 text-[var(--tone-accent)]"
              strokeWidth={TONE_ICON_STROKE}
            />
            {t("workflows.inspector.insertUpstreamVariable")}
          </span>
          <span className="truncate font-mono text-xs text-[var(--tone-ink-muted)]">
            {t("workflows.inspector.target", { activeFieldKey })}
          </span>
        </div>
        <div className="flex max-h-24 flex-wrap gap-1 overflow-y-auto">
          {variables.map((v) => (
            <ToneButton
              key={v.token}
              size="xs"
              variant="secondary"
              onClick={() => insertVariable(v.token)}
              className="font-mono"
              title={v.token}
            >
              {v.label}
            </ToneButton>
          ))}
        </div>
      </div>

      {/* CONDITION CONFIG */}
      {step.type === "condition" && (
        <div className="space-y-3 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3">
          <div className="space-y-1">
            <ToneLabel>{t("workflows.inspector.leftExpression")}</ToneLabel>
            <ToneInput
              value={String(cfg.left ?? "")}
              onFocus={() => setActiveFieldKey("left")}
              onChange={(e) => onUpdateConfig({ left: e.target.value })}
              placeholder="{{trigger.priority}}"
              className="font-mono sm:text-xs"
            />
          </div>
          <div className="space-y-1">
            <ToneLabel>{t("workflows.inspector.operator12Supported")}</ToneLabel>
            <ToneSelect
              value={String(cfg.operator || "equals")}
              onValueChange={(v) => onUpdateConfig({ operator: v })}
              options={CONDITION_OPERATORS.map((o) => ({
                value: o.value,
                label: pickLocalized(toneLocale, o.labelZh, o.labelEn),
              }))}
            />
          </div>
          {opMeta?.needsRight !== false && (
            <div className="space-y-1">
              <ToneLabel>{t("workflows.inspector.rightValue")}</ToneLabel>
              <ToneInput
                value={String(cfg.right ?? "")}
                onFocus={() => setActiveFieldKey("right")}
                onChange={(e) => onUpdateConfig({ right: e.target.value })}
                placeholder="high"
                className="font-mono sm:text-xs"
              />
            </div>
          )}
          <div className="space-y-1">
            <ToneLabel>{t("workflows.inspector.whenFalseOnFalse")}</ToneLabel>
            <ToneSelect
              value={String(cfg.on_false || "stop")}
              onValueChange={(v) => onUpdateConfig({ on_false: v })}
              options={CONDITION_ON_FALSE_OPTIONS.map((o) => ({
                value: o.value,
                label: pickLocalized(toneLocale, o.labelZh, o.labelEn),
              }))}
            />
          </div>
          {String(cfg.on_false || "") === "jump" && (
            <div className="space-y-1">
              <ToneLabel>{t("workflows.inspector.jumpTargetStep")}</ToneLabel>
              <ToneSelect
                value={String(cfg.jump_to_step_id || "")}
                onValueChange={(v) => onUpdateConfig({ jump_to_step_id: v })}
                placeholder={t("workflows.inspector.selectDownstreamStep")}
                options={downstreamSteps.map((s) => ({
                  value: s.id,
                  label: `#${s.idx + 1} ${s.name} (${s.id})`,
                }))}
              />
            </div>
          )}
        </div>
      )}

      {/* KB SEARCH CONFIG */}
      {step.type === "kb_search" && (
        <div className="space-y-3 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3">
          <div className="space-y-1">
            <ToneLabel>{t("workflows.inspector.searchQuery")}</ToneLabel>
            <ToneTextarea
              rows={3}
              value={String(cfg.query ?? "")}
              onFocus={() => setActiveFieldKey("query")}
              onChange={(e) => onUpdateConfig({ query: e.target.value })}
              placeholder="{{trigger.title}} {{trigger.summary}}"
              className="font-mono sm:text-xs"
            />
          </div>
          <div className="space-y-1">
            <ToneLabel>{t("workflows.inspector.topKResults")}</ToneLabel>
            <ToneInput
              type="number"
              min={1}
              max={20}
              value={String(cfg.top_k ?? 5)}
              onChange={(e) =>
                onUpdateConfig({ top_k: Math.min(20, Math.max(1, Number(e.target.value) || 5)) })
              }
              className="w-24 font-mono tone-tabular sm:text-xs"
            />
          </div>
        </div>
      )}

      {/* AGENT PROMPT CONFIG */}
      {step.type === "agent_prompt" && (
        <div className="space-y-3 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3">
          <div className="space-y-1">
            <ToneLabel>{t("workflows.inspector.aiEmployeeOptional")}</ToneLabel>
            <ToneSelect
              value={String(cfg.agent_profile_id || cfg.agent_id || "__default__")}
              onValueChange={(v) =>
                onUpdateConfig({
                  agent_profile_id: v === "__default__" ? "" : v,
                  agent_id: undefined,
                })
              }
              options={[
                { value: "__default__", label: t("workflows.inspector.defaultSpaceAgent") },
                ...agents.map((a) => ({ value: a.id, label: a.name })),
              ]}
            />
          </div>
          <div className="space-y-1">
            <ToneLabel>{t("workflows.inspector.promptTemplate")}</ToneLabel>
            <ToneTextarea
              rows={6}
              value={String(cfg.prompt ?? "")}
              onFocus={() => setActiveFieldKey("prompt")}
              onChange={(e) => onUpdateConfig({ prompt: e.target.value })}
              placeholder={t("workflows.inspector.generateSummaryFrom")}
              className="font-mono sm:text-xs"
            />
          </div>
          <div className="grid grid-cols-2 gap-2.5">
            <div className="space-y-1">
              <ToneLabel>{t("workflows.inspector.maxTurns")}</ToneLabel>
              <ToneInput
                type="number"
                min={1}
                max={10}
                value={String(cfg.max_turns ?? 3)}
                onChange={(e) =>
                  onUpdateConfig({
                    max_turns: Math.min(10, Math.max(1, Number(e.target.value) || 3)),
                  })
                }
                className="w-24 font-mono tone-tabular sm:text-xs"
              />
            </div>
            <div className="space-y-1">
              <ToneLabel>
                {pickLocalized(toneLocale, "超时秒数 (timeout_seconds)", "Timeout (sec)")}
              </ToneLabel>
              <ToneInput
                type="number"
                min={10}
                max={600}
                value={String(cfg.timeout_seconds ?? 120)}
                onChange={(e) =>
                  onUpdateConfig({
                    timeout_seconds: Math.min(600, Math.max(10, Number(e.target.value) || 120)),
                  })
                }
                className="w-24 font-mono tone-tabular sm:text-xs"
              />
            </div>
          </div>
        </div>
      )}

      {/* TABLE UPSERT CONFIG */}
      {step.type === "table_upsert" && (
        <div className="space-y-3 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3">
          <div className="space-y-1">
            <ToneLabel>{t("workflows.inspector.targetBusinessTable")}</ToneLabel>
            <ToneSelect
              value={tableSlug || "__none__"}
              onValueChange={(v) => onUpdateConfig({ table_slug: v === "__none__" ? "" : v })}
              options={[
                { value: "__none__", label: t("workflows.inspector.selectATable") },
                ...tables.map((t) => ({ value: t.slug, label: `${t.name} (${t.slug})` })),
              ]}
            />
          </div>
          <div className="space-y-1">
            <ToneLabel>{t("workflows.inspector.matchFieldKeyOptionalUpsert")}</ToneLabel>
            {tableFields.length > 0 ? (
              <ToneSelect
                value={String(cfg.match_field || "__insert__")}
                onValueChange={(v) => onUpdateConfig({ match_field: v === "__insert__" ? "" : v })}
                options={[
                  {
                    value: "__insert__",
                    label: t("workflows.inspector.alwaysInsertNewRecord"),
                  },
                  ...tableFields.map((f) => ({ value: f.key, label: `${f.name} (${f.key})` })),
                ]}
              />
            ) : (
              <ToneInput
                value={String(cfg.match_field ?? "")}
                onChange={(e) => onUpdateConfig({ match_field: e.target.value })}
                placeholder="fld_external_id"
                className="font-mono sm:text-xs"
              />
            )}
          </div>

          <div className="space-y-1.5">
            <ToneLabel>{t("workflows.inspector.recordFieldMapping")}</ToneLabel>
            <div className="space-y-2">
              {Object.entries(recordFields).map(([fk, fv]) => (
                <div
                  key={fk}
                  className="flex flex-col gap-1.5 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-surface)]/70 p-2 sm:flex-row sm:items-center sm:bg-transparent sm:p-0"
                >
                  <div className="flex min-w-0 items-center justify-between gap-1.5 sm:w-28 sm:shrink-0">
                    <span className="min-w-0 truncate rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-surface)] px-2 py-1 font-mono text-xs">
                      {fk}
                    </span>
                    <ToneButton
                      size="icon-sm"
                      variant="ghost"
                      className="shrink-0 sm:hidden"
                      aria-label={t("workflows.inspector.removeField")}
                      onClick={() => {
                        const next = { ...recordFields };
                        delete next[fk];
                        onUpdateConfig({ fields: next });
                      }}
                    >
                      <Trash2
                        className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                        strokeWidth={TONE_ICON_STROKE}
                      />
                    </ToneButton>
                  </div>
                  <div className="min-w-0 flex-1">
                    <ToneInput
                      value={String(fv ?? "")}
                      onChange={(e) =>
                        onUpdateConfig({
                          fields: { ...recordFields, [fk]: e.target.value },
                        })
                      }
                      className="font-mono sm:text-xs"
                    />
                  </div>
                  <ToneButton
                    size="icon-sm"
                    variant="ghost"
                    className="hidden shrink-0 sm:inline-flex"
                    aria-label={t("workflows.inspector.removeField")}
                    onClick={() => {
                      const next = { ...recordFields };
                      delete next[fk];
                      onUpdateConfig({ fields: next });
                    }}
                  >
                    <Trash2
                      className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                      strokeWidth={TONE_ICON_STROKE}
                    />
                  </ToneButton>
                </div>
              ))}
            </div>
            <div className="flex flex-col gap-2 pt-1 sm:flex-row sm:items-center">
              {tableFields.length > 0 ? (
                <ToneSelect
                  value={newRecordKey || "__pick__"}
                  onValueChange={(v) => setNewRecordKey(v === "__pick__" ? "" : v)}
                  options={[
                    { value: "__pick__", label: t("workflows.inspector.pickField") },
                    ...tableFields.map((f) => ({ value: f.key, label: `${f.name} (${f.key})` })),
                  ]}
                />
              ) : (
                <ToneInput
                  value={newRecordKey}
                  onChange={(e) => setNewRecordKey(e.target.value)}
                  placeholder={t("workflows.inspector.fieldKey")}
                  className="font-mono sm:text-xs"
                />
              )}
              <ToneInput
                value={newRecordVal}
                onFocus={() => setActiveFieldKey("newRecordVal")}
                onChange={(e) => setNewRecordVal(e.target.value)}
                placeholder="{{trigger.title}}"
                className="font-mono sm:text-xs"
              />
              <ToneButton
                size="sm"
                variant="secondary"
                className="min-h-[44px] shrink-0 sm:min-h-0"
                aria-label={t("workflows.inspector.addFieldMapping")}
                onClick={() => {
                  if (!newRecordKey.trim()) return;
                  onUpdateConfig({
                    fields: { ...recordFields, [newRecordKey.trim()]: newRecordVal },
                  });
                  setNewRecordKey("");
                  setNewRecordVal("");
                }}
              >
                <Plus className="h-3.5 w-3.5" />
              </ToneButton>
            </div>
          </div>
        </div>
      )}

      {/* NOTIFY CONFIG */}
      {step.type === "notify" && (
        <div className="space-y-3 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3">
          <div className="space-y-1">
            <ToneLabel>{t("workflows.inspector.notificationChannel")}</ToneLabel>
            <ToneSelect
              value={String(cfg.channel || "default")}
              onValueChange={(v) => onUpdateConfig({ channel: v })}
              options={[
                {
                  value: "default",
                  label: t("workflows.inspector.defaultWorkspaceChannel"),
                },
                ...channels.map((ch) => ({
                  value: ch.id,
                  label: `${ch.name} (${ch.driver})`,
                })),
              ]}
            />
          </div>
          <div className="space-y-1">
            <ToneLabel>{t("workflows.inspector.title")}</ToneLabel>
            <ToneInput
              value={String(cfg.title ?? "")}
              onFocus={() => setActiveFieldKey("title")}
              onChange={(e) => onUpdateConfig({ title: e.target.value })}
              placeholder={t("workflows.inspector.workflowNotification")}
              className="sm:text-xs"
            />
          </div>
          <div className="space-y-1">
            <ToneLabel>{t("workflows.inspector.messageBody")}</ToneLabel>
            <ToneTextarea
              rows={5}
              value={String(cfg.message ?? "")}
              onFocus={() => setActiveFieldKey("message")}
              onChange={(e) => onUpdateConfig({ message: e.target.value })}
              placeholder="{{steps.ai_summary.assistant_output}}"
              className="font-mono sm:text-xs"
            />
          </div>
        </div>
      )}

      {/* APPROVAL GATE CONFIG */}
      {step.type === "approval_gate" && (
        <div className="space-y-3 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3">
          <div className="space-y-1">
            <ToneLabel>{t("workflows.inspector.approvalTitle")}</ToneLabel>
            <ToneInput
              value={String(cfg.title ?? "")}
              onFocus={() => setActiveFieldKey("title")}
              onChange={(e) => onUpdateConfig({ title: e.target.value })}
              placeholder={t("workflows.inspector.approveAutomatedAction")}
              className="sm:text-xs"
            />
          </div>
          <div className="space-y-1">
            <ToneLabel>{t("workflows.inspector.approvalSummary")}</ToneLabel>
            <ToneTextarea
              rows={4}
              value={String(cfg.summary ?? "")}
              onFocus={() => setActiveFieldKey("summary")}
              onChange={(e) => onUpdateConfig({ summary: e.target.value })}
              placeholder="{{trigger}}"
              className="font-mono sm:text-xs"
            />
          </div>
        </div>
      )}

      {/* HTTP WEBHOOK CONFIG */}
      {step.type === "http_webhook" && (
        <div className="min-w-0 space-y-3 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <div className="min-w-0 space-y-1">
              <ToneLabel>{t("workflows.inspector.method")}</ToneLabel>
              <ToneSelect
                value={String(cfg.method || "POST")}
                onValueChange={(v) => onUpdateConfig({ method: v })}
                options={[
                  { value: "POST", label: "POST" },
                  { value: "PUT", label: "PUT" },
                  { value: "PATCH", label: "PATCH" },
                  { value: "GET", label: "GET" },
                ]}
              />
            </div>
            <div className="min-w-0 space-y-1 sm:col-span-2">
              <ToneLabel>{t("workflows.inspector.targetUrl")}</ToneLabel>
              <ToneInput
                value={String(cfg.url ?? "")}
                onFocus={() => setActiveFieldKey("url")}
                onChange={(e) => onUpdateConfig({ url: e.target.value })}
                placeholder="https://hooks.example.com/events"
                className="font-mono sm:text-xs"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <ToneLabel>{t("workflows.inspector.customHeaders")}</ToneLabel>
            {Object.entries(headersMap).map(([hk, hv]) => (
              <div
                key={hk}
                className="flex flex-col gap-1.5 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-surface)]/70 p-2 sm:flex-row sm:items-center sm:bg-transparent sm:p-0"
              >
                <div className="flex min-w-0 items-center justify-between gap-1.5 sm:w-28 sm:shrink-0">
                  <span className="min-w-0 truncate rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-surface)] px-2 py-1 font-mono text-xs">
                    {hk}
                  </span>
                  <ToneButton
                    size="icon-sm"
                    variant="ghost"
                    className="shrink-0 sm:hidden"
                    aria-label={t("workflows.inspector.removeHeader")}
                    onClick={() => {
                      const next = { ...headersMap };
                      delete next[hk];
                      onUpdateConfig({ headers: next });
                    }}
                  >
                    <Trash2
                      className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                      strokeWidth={TONE_ICON_STROKE}
                    />
                  </ToneButton>
                </div>
                <div className="min-w-0 flex-1">
                  <ToneInput
                    value={String(hv)}
                    onChange={(e) =>
                      onUpdateConfig({ headers: { ...headersMap, [hk]: e.target.value } })
                    }
                    className="font-mono sm:text-xs"
                  />
                </div>
                <ToneButton
                  size="icon-sm"
                  variant="ghost"
                  className="hidden shrink-0 sm:inline-flex"
                  aria-label={t("workflows.inspector.removeHeader")}
                  onClick={() => {
                    const next = { ...headersMap };
                    delete next[hk];
                    onUpdateConfig({ headers: next });
                  }}
                >
                  <Trash2
                    className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                    strokeWidth={TONE_ICON_STROKE}
                  />
                </ToneButton>
              </div>
            ))}
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <ToneInput
                value={newHeaderKey}
                onChange={(e) => setNewHeaderKey(e.target.value)}
                placeholder="X-Custom-Header"
                className="font-mono sm:text-xs"
              />
              <ToneInput
                value={newHeaderVal}
                onChange={(e) => setNewHeaderVal(e.target.value)}
                placeholder="value"
                className="font-mono sm:text-xs"
              />
              <ToneButton
                size="sm"
                variant="secondary"
                className="min-h-[44px] shrink-0 sm:min-h-0"
                aria-label={t("workflows.inspector.addHeader")}
                onClick={() => {
                  if (!newHeaderKey.trim()) return;
                  onUpdateConfig({
                    headers: { ...headersMap, [newHeaderKey.trim()]: newHeaderVal },
                  });
                  setNewHeaderKey("");
                  setNewHeaderVal("");
                }}
              >
                <Plus className="h-3.5 w-3.5" />
              </ToneButton>
            </div>
          </div>

          <div className="space-y-1">
            <ToneLabel>{t("workflows.inspector.jsonBody")}</ToneLabel>
            <ToneTextarea
              rows={5}
              value={webhookBodyDraft}
              onFocus={() => setActiveFieldKey("webhookBody")}
              onChange={(e) => {
                const raw = e.target.value;
                setWebhookBodyDraft(raw);
                try {
                  const parsed = JSON.parse(raw);
                  setWebhookBodyErr("");
                  onUpdateConfig({ body: parsed });
                } catch (err) {
                  setWebhookBodyErr(
                    formatHumanError(err, t, "humanError.validation.generic").message,
                  );
                }
              }}
              className="font-mono sm:text-xs"
            />
            {webhookBodyErr && (
              <ToneAlert
                tone="destructive"
                title={t("workflows.inspector.invalidJsonBody")}
                dismissible
                onDismiss={() => setWebhookBodyErr("")}
              >
                {webhookBodyErr}
              </ToneAlert>
            )}
          </div>
        </div>
      )}

      {/* RETRY POLICY */}
      <div className="grid grid-cols-1 gap-2.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3 sm:grid-cols-2">
        <div className="min-w-0 space-y-1">
          <ToneLabel>{t("workflows.inspector.maxRetries")}</ToneLabel>
          <ToneInput
            type="number"
            min={0}
            max={5}
            value={String(step.max_retries ?? 0)}
            onChange={(e) =>
              onUpdateStep({
                max_retries: Math.min(5, Math.max(0, Number(e.target.value) || 0)),
              })
            }
            className="font-mono tone-tabular sm:text-xs"
          />
        </div>
        <div className="space-y-1">
          <ToneLabel>{t("workflows.inspector.backoffMs")}</ToneLabel>
          <ToneInput
            type="number"
            min={0}
            max={60000}
            value={String(step.retry_backoff_ms ?? 1000)}
            onChange={(e) =>
              onUpdateStep({
                retry_backoff_ms: Math.max(0, Number(e.target.value) || 0),
              })
            }
            className="font-mono tone-tabular sm:text-xs"
          />
        </div>
      </div>
    </div>
  );
}

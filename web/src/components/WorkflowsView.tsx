import {
  ArrowRight,
  ArrowUpRight,
  CalendarCheck2,
  Clock,
  FlaskConical,
  History,
  Pencil,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Search,
  ShieldAlert,
  Layers,
  Trash2,
  Upload,
  Webhook,
} from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useMemo, useState } from "react";

import { api, isAbortError } from "@/api";
import { TonePageHeader } from "@/components/tone/page-header";
import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneBadge, type ToneBadgeTone } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard, ToneCardContent } from "@/components/ui/card";
import { ToneCollapsible } from "@/components/ui/collapsible";
import { ToneConfirmDialog } from "@/components/ui/confirm-dialog";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneEmptyState } from "@/components/ui/empty-state";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneKpiCard } from "@/components/ui/kpi-card";
import { ToneLabel } from "@/components/ui/label";
import { ToneSegmentedControl } from "@/components/ui/segmented-control";
import { ToneSelect } from "@/components/ui/select";
import { ToneSeparator } from "@/components/ui/separator";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneSpinner } from "@/components/ui/spinner";
import { ToneSwitch } from "@/components/ui/switch";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import { ToneTooltip } from "@/components/ui/tooltip";
import {
  SearchRadarIllustration,
  WorkflowsFlowIllustration,
} from "@/components/visuals/WorkspaceIllustrations";
import { apiOps } from "@/lib/api-ops";
import { apiWorkflowsStudio, type WorkflowEventCatalogItem } from "@/lib/api-workflows-studio";
import { formatHumanError } from "@/lib/human-error";
import { formatCronExpression, formatRunStatus } from "@/lib/human-format";
import { pickLocalized, useI18n } from "@/lib/i18n";
import { buildFdbUri, type FdbNavigateHandler } from "@/lib/navigation";
import { isImeComposing } from "@/lib/tone-runtime";
import type {
  AgentProfile,
  ChannelItem,
  CreateWorkflowRequest,
  HolidayCheckResponse,
  SpaceSummary,
  TableSummary,
  WorkflowItem,
  WorkflowTriggerType,
} from "@/types";

import {
  createEmptyDraft,
  DAG_NODE_TYPE_META,
  type WorkflowDraft,
  workflowToDraft,
} from "./workflows/workflow-types";

const LazyWorkflowTemplateGallery = lazy(() =>
  import("./workflows/WorkflowTemplateGallery").then((m) => ({
    default: m.WorkflowTemplateGallery,
  })),
);
const LazyWorkflowCanvasEditor = lazy(() =>
  import("./workflows/WorkflowCanvasEditor").then((m) => ({
    default: m.WorkflowCanvasEditor,
  })),
);
const LazyWorkflowDryRunModal = lazy(() =>
  import("./workflows/WorkflowDryRunModal").then((m) => ({
    default: m.WorkflowDryRunModal,
  })),
);
const LazyWorkflowRunTraceSheet = lazy(() =>
  import("./workflows/WorkflowRunTraceSheet").then((m) => ({
    default: m.WorkflowRunTraceSheet,
  })),
);
const LazyWorkflowImportWizard = lazy(() =>
  import("./workflows/dag/WorkflowImportWizard").then((m) => ({
    default: m.WorkflowImportWizard,
  })),
);

export interface WorkflowsViewProps {
  spaces: SpaceSummary[];
  selectedSpaceSlug: string;
  onSelectSpace: (slug: string) => void;
  onApprovalsChanged?: () => void;
  onNavigateUri?: FdbNavigateHandler;
  initialTargetId?: string;
}

type EnrichedWorkflow = WorkflowItem & {
  description?: string;
  webhook_token?: string;
};

function runStatusTone(status?: string): ToneBadgeTone {
  switch (status) {
    case "succeeded":
      return "success";
    case "partial_succeeded":
      return "warning";
    case "failed":
      return "destructive";
    case "waiting_approval":
    case "waiting":
      return "warning";
    case "running":
    case "queued":
      return "info";
    default:
      return "neutral";
  }
}

export function WorkflowsView({
  spaces,
  selectedSpaceSlug,
  onSelectSpace,
  onApprovalsChanged,
  onNavigateUri,
  initialTargetId,
}: WorkflowsViewProps) {
  const { toneLocale, t } = useI18n();

  const [workflows, setWorkflows] = useState<EnrichedWorkflow[]>([]);
  const [reloadTick, setReloadTick] = useState(0);
  const [loadedKey, setLoadedKey] = useState("");
  const loading = Boolean(selectedSpaceSlug) && loadedKey !== `${selectedSpaceSlug}:${reloadTick}`;
  const [agents, setAgents] = useState<AgentProfile[]>([]);
  const [channels, setChannels] = useState<ChannelItem[]>([]);
  const [tables, setTables] = useState<TableSummary[]>([]);
  const [eventCatalog, setEventCatalog] = useState<WorkflowEventCatalogItem[]>([]);

  const [searchQuery, setSearchQuery] = useState("");
  const [triggerFilter, setTriggerFilter] = useState<"all" | WorkflowTriggerType>("all");

  // Modals / Sheets
  const [templateOpen, setTemplateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [editorOpen, setEditorOpen] = useState(false);
  const [mobileShowEditor, setMobileShowEditor] = useState(false);
  const [isDesktop, setIsDesktop] = useState(() =>
    typeof window !== "undefined" ? window.matchMedia("(min-width: 1024px)").matches : true,
  );
  const [draft, setDraft] = useState<WorkflowDraft>(() => createEmptyDraft());
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mql = window.matchMedia("(min-width: 1024px)");
    const onChange = (e: MediaQueryListEvent) => setIsDesktop(e.matches);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, []);

  const openEditor = useCallback((nextDraft: WorkflowDraft) => {
    setDraft(nextDraft);
    setEditorOpen(true);
    setMobileShowEditor(true);
  }, []);

  const closeEditor = useCallback(() => {
    setEditorOpen(false);
    setMobileShowEditor(false);
  }, []);

  const [dryRunTarget, setDryRunTarget] = useState<EnrichedWorkflow | null>(null);
  const [traceTarget, setTraceTarget] = useState<EnrichedWorkflow | null>(null);
  const [dismissedTargetId, setDismissedTargetId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<EnrichedWorkflow | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Holiday calendar dialog
  const [holidayOpen, setHolidayOpen] = useState(false);
  const [holidayCountry, setHolidayCountry] = useState("CN");
  const [holidayDate, setHolidayDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [holidayResult, setHolidayResult] = useState<HolidayCheckResponse | null>(null);
  const [holidayIcs, setHolidayIcs] = useState("");
  const [holidayBusy, setHolidayBusy] = useState(false);

  const loadWorkflows = useCallback(() => {
    setReloadTick((t) => t + 1);
  }, []);

  useEffect(() => {
    if (!selectedSpaceSlug) return;
    let active = true;
    const key = `${selectedSpaceSlug}:${reloadTick}`;
    const currentSpace = spaces.find((s) => s.slug === selectedSpaceSlug);
    void Promise.all([
      api.listWorkflows(selectedSpaceSlug),
      api.listTables(selectedSpaceSlug).catch(() => []),
      api.listAgentProfiles(currentSpace?.id).catch(() => []),
      api.listChannels().catch(() => []),
    ])
      .then(([wfList, tblList, agList, chList]) => {
        if (!active) return;
        setWorkflows((wfList || []) as EnrichedWorkflow[]);
        setTables(tblList || []);
        setAgents(agList || []);
        setChannels(chList || []);
      })
      .catch((err) => {
        if (active && !isAbortError(err)) {
          toneToast.error(formatHumanError(err, t).message);
        }
      })
      .finally(() => {
        if (active) setLoadedKey(key);
      });
    return () => {
      active = false;
    };
  }, [selectedSpaceSlug, spaces, reloadTick, t]);

  useEffect(() => {
    apiWorkflowsStudio
      .listWorkflowEventCatalog()
      .then((res) => setEventCatalog(res.items || []))
      .catch(() => setEventCatalog([]));
  }, []);

  const effectiveTraceTarget = useMemo(() => {
    if (traceTarget) return traceTarget;
    if (!initialTargetId || dismissedTargetId === initialTargetId) return null;
    return workflows.find((w) => w.id === initialTargetId) ?? null;
  }, [traceTarget, initialTargetId, dismissedTargetId, workflows]);

  const filtered = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return workflows.filter((w) => {
      if (triggerFilter !== "all" && w.trigger_type !== triggerFilter) return false;
      if (!q) return true;
      return (
        w.name.toLowerCase().includes(q) ||
        (w.description || "").toLowerCase().includes(q) ||
        w.trigger_type.toLowerCase().includes(q)
      );
    });
  }, [workflows, searchQuery, triggerFilter]);

  const stats = useMemo(() => {
    const total = workflows.length;
    const active = workflows.filter((w) => w.enabled).length;
    const automated = workflows.filter((w) => w.trigger_type !== "manual").length;
    const alerts = workflows.filter((w) => {
      const run = w.latest_run ?? w.last_run;
      return (
        run?.status === "failed" || run?.status === "waiting_approval" || run?.status === "waiting"
      );
    }).length;
    return { total, active, automated, alerts };
  }, [workflows]);

  const handleToggle = async (wf: EnrichedWorkflow, enabled: boolean) => {
    try {
      await api.toggleWorkflow(wf.id, enabled);
      setWorkflows((prev) => prev.map((w) => (w.id === wf.id ? { ...w, enabled } : w)));
      toneToast.success(
        enabled
          ? t("workflows.ui.enabled", { name: wf.name })
          : t("workflows.ui.paused", { name: wf.name }),
      );
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    }
  };

  const handleSaveDraft = async () => {
    if (!selectedSpaceSlug || !draft.name.trim()) return;
    setSaving(true);
    try {
      const triggerConfig: Record<string, unknown> = { ...draft.trigger_config };
      if (draft.dedupe_window_seconds > 0) {
        triggerConfig.dedupe_window_seconds = draft.dedupe_window_seconds;
      } else {
        delete triggerConfig.dedupe_window_seconds;
      }

      const payload: CreateWorkflowRequest & { description?: string } = {
        name: draft.name.trim(),
        description: draft.description.trim(),
        trigger_type: draft.trigger_type,
        trigger_config: triggerConfig,
        run_as_service_principal: draft.run_as_service_principal,
        enabled: draft.enabled,
        steps: draft.steps as unknown as CreateWorkflowRequest["steps"],
        ...(draft.schema_version === 2 && draft.graph
          ? { schema_version: 2, graph: draft.graph }
          : { schema_version: 1 }),
        ...(draft.published_as_tool !== undefined
          ? { published_as_tool: draft.published_as_tool }
          : {}),
        ...(draft.tool_schema !== undefined
          ? { tool_schema: draft.tool_schema }
          : draft.published_as_tool
            ? { tool_schema: {} }
            : {}),
        ...(draft.trigger_type === "schedule"
          ? {
              schedule: {
                cron_expr: draft.schedule.cron_expr.trim(),
                timezone: draft.schedule.timezone || "Asia/Shanghai",
                workdays_only: draft.schedule.workdays_only,
                holiday_country: draft.schedule.holiday_country || "CN",
                misfire_policy: draft.schedule.misfire_policy || "skip",
              },
            }
          : {}),
      };

      if (draft.id) {
        await apiOps.updateWorkflow(draft.id, payload);
        toneToast.success(t("workflows.ui.workflowUpdated"));
      } else {
        const created = (await api.createWorkflow(selectedSpaceSlug, payload)) as EnrichedWorkflow;
        toneToast.success(t("workflows.ui.workflowCreated"));
        if (created.trigger_type === "webhook" && created.webhook_token) {
          setDraft(workflowToDraft(created));
        }
      }
      closeEditor();
      await loadWorkflows();
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      await apiOps.deleteWorkflow(deleteTarget.id);
      toneToast.success(t("workflows.ui.workflowDeleted"));
      setDeleteTarget(null);
      await loadWorkflows();
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setDeleting(false);
    }
  };

  const handleCheckHoliday = async () => {
    setHolidayBusy(true);
    try {
      const res = await api.checkHoliday(holidayCountry, holidayDate);
      setHolidayResult(res);
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setHolidayBusy(false);
    }
  };

  const handleImportIcs = async () => {
    if (!holidayIcs.trim()) return;
    setHolidayBusy(true);
    try {
      const res = await apiOps.importHolidays({
        country_code: holidayCountry,
        ics: holidayIcs,
      });
      toneToast.success(
        t("workflows.ui.importedHolidayEntries", {
          imported: res.imported,
          country_code: res.country_code,
        }),
      );
      setHolidayIcs("");
    } catch (err) {
      toneToast.error(formatHumanError(err, t).message);
    } finally {
      setHolidayBusy(false);
    }
  };

  const showInlineMobileEditor = !isDesktop && mobileShowEditor && editorOpen;

  return (
    <div className="mx-auto flex w-full min-w-0 max-w-6xl flex-col gap-5 overflow-x-clip px-3 py-4 sm:px-6 sm:py-5">
      {showInlineMobileEditor ? (
        <Suspense
          fallback={
            <div className="flex min-h-[240px] items-center justify-center">
              <ToneSpinner />
            </div>
          }
        >
          <LazyWorkflowCanvasEditor
            inline
            open={editorOpen}
            onOpenChange={(next) => {
              if (!next) closeEditor();
            }}
            onBack={closeEditor}
            spaceSlug={selectedSpaceSlug}
            draft={draft}
            onChangeDraft={setDraft}
            saving={saving}
            onSave={handleSaveDraft}
            eventCatalog={eventCatalog}
            agents={agents}
            channels={channels}
            tables={tables}
            onWebhookRotated={(wfId, token) =>
              setWorkflows((prev) =>
                prev.map((w) => (w.id === wfId ? { ...w, webhook_token: token } : w)),
              )
            }
          />
        </Suspense>
      ) : (
        <>
          <TonePageHeader
            title={t("workflows.ui.workflows")}
            actions={
              <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                {spaces.length > 1 && (
                  <div className="w-full sm:w-40 lg:hidden">
                    <ToneSelect
                      value={selectedSpaceSlug}
                      onValueChange={onSelectSpace}
                      options={spaces.map((s) => ({ value: s.slug, label: s.name }))}
                    />
                  </div>
                )}
                <ToneButton
                  variant="secondary"
                  size="sm"
                  className="min-h-[44px] sm:min-h-0"
                  onClick={() => setHolidayOpen(true)}
                >
                  <CalendarCheck2 className="mr-1.5 h-4 w-4" strokeWidth={TONE_ICON_STROKE} />
                  {t("workflows.ui.holidays")}
                </ToneButton>
                <ToneButton
                  variant="secondary"
                  size="sm"
                  className="min-h-[44px] sm:min-h-0"
                  onClick={() => setImportOpen(true)}
                >
                  <Upload className="mr-1.5 h-4 w-4" strokeWidth={TONE_ICON_STROKE} />
                  {t("workflows.ui.importDify")}
                </ToneButton>
                {(loading || workflows.length > 0) && (
                  <>
                    <ToneButton
                      variant="secondary"
                      size="sm"
                      className="min-h-[44px] sm:min-h-0"
                      onClick={() => setTemplateOpen(true)}
                    >
                      <Layers className="mr-1.5 h-4 w-4" strokeWidth={TONE_ICON_STROKE} />
                      {t("workflows.ui.templates")}
                    </ToneButton>
                    <ToneButton
                      variant="primary"
                      size="sm"
                      className="min-h-[44px] sm:min-h-0"
                      onClick={() => openEditor(createEmptyDraft())}
                    >
                      <Plus className="mr-1.5 h-4 w-4" strokeWidth={TONE_ICON_STROKE} />
                      {t("workflows.ui.newWorkflow")}
                    </ToneButton>
                  </>
                )}
              </div>
            }
          />

          {/* KPI Strip (only when workflows exist) */}
          {workflows.length > 0 && (
            <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 sm:gap-3">
              <ToneKpiCard
                label={t("workflows.ui.total")}
                value={stats.total}
                locale={toneLocale}
                className="min-w-0 p-3 sm:p-[var(--tone-card-p)]"
              />
              <ToneKpiCard
                label={t("workflows.ui.active")}
                value={stats.active}
                locale={toneLocale}
                className="min-w-0 p-3 sm:p-[var(--tone-card-p)]"
              />
              <ToneKpiCard
                label={t("workflows.ui.automated")}
                value={stats.automated}
                locale={toneLocale}
                className="min-w-0 p-3 sm:p-[var(--tone-card-p)]"
              />
              <ToneKpiCard
                label={t("workflows.ui.needsAttention")}
                value={stats.alerts}
                deltaTone={stats.alerts > 0 ? "danger" : "neutral"}
                locale={toneLocale}
                className="min-w-0 p-3 sm:p-[var(--tone-card-p)]"
              />
            </div>
          )}

          {/* Filter & Search Bar */}
          <div className="flex min-w-0 flex-col gap-2.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="w-full max-w-full overflow-x-auto pb-0.5 sm:w-auto">
              <ToneSegmentedControl
                size="sm"
                locale={toneLocale}
                aria-label={t("workflows.ui.filterByTriggerType")}
                value={triggerFilter}
                onChange={setTriggerFilter}
                className="w-max"
                options={[
                  { value: "all", label: t("workflows.ui.all") },
                  { value: "event", label: t("workflows.ui.event") },
                  { value: "schedule", label: t("workflows.ui.schedule") },
                  { value: "webhook", label: t("workflows.ui.external") },
                  { value: "manual", label: t("workflows.ui.manual") },
                ]}
              />
            </div>
            <div className="flex min-w-0 items-center gap-2">
              <div className="min-w-0 flex-1 sm:w-64 sm:flex-none">
                <ToneInput
                  size="sm"
                  clearable
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  onClear={() => setSearchQuery("")}
                  onKeyDown={(e) => {
                    if (isImeComposing(e)) return;
                    if (e.key === "Escape" && searchQuery) {
                      e.preventDefault();
                      setSearchQuery("");
                    }
                  }}
                  placeholder={t("workflows.ui.searchWorkflows")}
                  aria-label={t("workflows.ui.searchWorkflows2")}
                  leadingIcon={
                    <Search
                      aria-hidden="true"
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  }
                />
              </div>
              <ToneTooltip content={t("workflows.ui.refresh")}>
                <ToneButton
                  size="icon-sm"
                  variant="ghost"
                  loading={loading}
                  className="tone-touch-target shrink-0"
                  onClick={loadWorkflows}
                  aria-label={t("workflows.ui.refresh")}
                >
                  <RefreshCw
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                </ToneButton>
              </ToneTooltip>
            </div>
          </div>

          {/* Workflows List */}
          {loading && workflows.length === 0 ? (
            <div className="space-y-3">
              <ToneSkeleton className="h-32 rounded-[var(--tone-radius-lg)]" />
              <ToneSkeleton className="h-32 rounded-[var(--tone-radius-lg)]" />
            </div>
          ) : filtered.length === 0 ? (
            <ToneEmptyState
              illustration={
                workflows.length === 0 ? (
                  <WorkflowsFlowIllustration size="md" animated />
                ) : (
                  <SearchRadarIllustration size="sm" animated />
                )
              }
              title={
                workflows.length === 0
                  ? t("workflows.ui.noWorkflowsYet")
                  : t("workflows.ui.noMatchingWorkflows")
              }
              description={t("workflows.ui.startFromCuratedTemplatesMeeting")}
              action={
                workflows.length === 0 ? (
                  <div className="flex flex-wrap justify-center gap-2">
                    <ToneButton
                      variant="primary"
                      className="min-h-[44px] sm:min-h-0"
                      onClick={() => setTemplateOpen(true)}
                    >
                      <Layers className="mr-1.5 h-4 w-4" />
                      {t("workflows.ui.browseTemplates")}
                    </ToneButton>
                    <ToneButton
                      variant="secondary"
                      className="min-h-[44px] sm:min-h-0"
                      onClick={() => openEditor(createEmptyDraft())}
                    >
                      <Plus className="mr-1.5 h-4 w-4" />
                      {t("workflows.ui.createBlank")}
                    </ToneButton>
                  </div>
                ) : (
                  <ToneButton
                    variant="secondary"
                    size="sm"
                    className="min-h-[44px] sm:min-h-0"
                    onClick={() => {
                      setSearchQuery("");
                      setTriggerFilter("all");
                    }}
                  >
                    {t("workflows.ui.resetFilters")}
                  </ToneButton>
                )
              }
            />
          ) : (
            <ToneAnimatedList animateOnMount className="min-w-0 space-y-3">
              {filtered.map((wf, idx) => {
                const triggerCfg = (wf.trigger_config || {}) as Record<string, unknown>;
                const lastRun = wf.latest_run ?? wf.last_run;

                return (
                  <ToneAnimatedItem key={wf.id} staggerIndex={idx}>
                    <ToneCard className="tone-card-interactive min-w-0 overflow-hidden">
                      <ToneCardContent className="min-w-0 space-y-3 p-3.5 sm:p-4">
                        {/* Card Header Row */}
                        <div className="flex items-start justify-between gap-2.5">
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
                              <h3 className="break-words text-sm font-semibold text-[var(--tone-ink)]">
                                {wf.name}
                              </h3>
                              {!wf.enabled && (
                                <ToneBadge tone="neutral">{t("workflows.ui.paused2")}</ToneBadge>
                              )}
                              {wf.published_as_tool && (
                                <ToneBadge tone="info">{t("workflows.mcp.toolBadge")}</ToneBadge>
                              )}

                              {/* Trigger Badge — bounded max-w-full prevents overflow on 375px */}
                              {wf.trigger_type === "schedule" && (
                                <ToneBadge
                                  tone="neutral"
                                  icon={
                                    <Clock strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                                  }
                                  className="max-w-full"
                                >
                                  <span
                                    className="truncate"
                                    title={wf.schedule?.cron_expr || undefined}
                                  >
                                    {formatCronExpression(wf.schedule?.cron_expr, t)}
                                  </span>
                                </ToneBadge>
                              )}
                              {wf.trigger_type === "event" && (
                                <ToneBadge
                                  tone="neutral"
                                  icon={
                                    <Radio strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                                  }
                                  className="max-w-full"
                                >
                                  {(() => {
                                    const rawType = String(triggerCfg.event_type || "");
                                    const matched = eventCatalog.find(
                                      (ev) => ev.event_type === rawType,
                                    );
                                    const humanLabel = matched
                                      ? pickLocalized(
                                          toneLocale,
                                          matched.label_zh,
                                          matched.label_en,
                                        )
                                      : t("workflows.ui.eventTrigger");
                                    return (
                                      <span className="truncate" title={rawType || undefined}>
                                        {humanLabel}
                                      </span>
                                    );
                                  })()}
                                </ToneBadge>
                              )}
                              {wf.trigger_type === "webhook" && (
                                <ToneBadge
                                  tone="neutral"
                                  icon={
                                    <Webhook strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                                  }
                                >
                                  {t("workflows.ui.externalTrigger")}
                                </ToneBadge>
                              )}
                              {wf.trigger_type === "manual" && (
                                <ToneBadge
                                  tone="neutral"
                                  icon={<Play strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />}
                                >
                                  {t("workflows.ui.manual2")}
                                </ToneBadge>
                              )}
                            </div>

                            {wf.description && (
                              <p className="break-words text-sm text-[var(--tone-ink-muted)]">
                                {wf.description}
                              </p>
                            )}
                          </div>

                          <div className="flex shrink-0 items-center gap-2 pt-0.5">
                            <ToneSwitch
                              checked={wf.enabled}
                              onCheckedChange={(checked) => handleToggle(wf, checked)}
                            />
                          </div>
                        </div>

                        {/* Responsive Wrapped Step Pipeline (375px/390px-safe, zero horizontal clipping) */}
                        {(wf.steps?.length ?? 0) > 0 && (
                          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] px-3 py-2">
                            {(wf.steps || []).map((st, idx) => {
                              const meta = DAG_NODE_TYPE_META[st.type];
                              return (
                                <div
                                  key={`${wf.id}-step-${idx}`}
                                  className="inline-flex max-w-full items-center gap-1.5"
                                >
                                  <span className="inline-flex max-w-full items-center gap-1 rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-surface)] px-2 py-0.5 text-xs font-medium text-[var(--tone-ink)]">
                                    <span className="tone-tabular shrink-0 font-mono text-xs text-[var(--tone-ink-muted)]">
                                      {idx + 1}.
                                    </span>
                                    <span className="break-words">
                                      {st.name ||
                                        (meta
                                          ? pickLocalized(toneLocale, meta.labelZh, meta.labelEn)
                                          : st.type)}
                                    </span>
                                  </span>
                                  {idx < wf.steps.length - 1 && (
                                    <ArrowRight
                                      className="h-3 w-3 shrink-0 text-[var(--tone-ink-muted)]"
                                      strokeWidth={TONE_ICON_STROKE}
                                      absoluteStrokeWidth
                                    />
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}

                        {/* Footer: Latest Run Summary + Actions */}
                        <div className="flex flex-col gap-2.5 border-t border-[var(--tone-border-subtle)] pt-2.5 sm:flex-row sm:items-center sm:justify-between">
                          <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-[var(--tone-ink-muted)]">
                            {lastRun ? (
                              <>
                                <ToneBadge tone={runStatusTone(lastRun.status)} className="text-xs">
                                  {t("workflows.ui.last")}
                                  {formatRunStatus(lastRun.status, t)}
                                </ToneBadge>
                                {lastRun.started_at && (
                                  <span className="tone-tabular text-xs">
                                    {new Date(lastRun.started_at).toLocaleString()}
                                  </span>
                                )}
                                {lastRun.waiting_approval_id && onNavigateUri && (
                                  <ToneButton
                                    size="sm"
                                    variant="secondary"
                                    className="min-h-[44px] sm:min-h-0"
                                    onClick={() =>
                                      onNavigateUri(
                                        buildFdbUri({
                                          spaceSlug: selectedSpaceSlug,
                                          kind: "approval",
                                          target: lastRun.waiting_approval_id!,
                                        }),
                                      )
                                    }
                                  >
                                    <ShieldAlert className="mr-1 h-3.5 w-3.5 text-[var(--tone-warning-ink)]" />
                                    {t("workflows.ui.reviewApproval")}
                                    <ArrowUpRight className="ml-0.5 h-3 w-3" />
                                  </ToneButton>
                                )}
                              </>
                            ) : (
                              <span className="text-xs">{t("workflows.ui.neverRun")}</span>
                            )}
                          </div>

                          <div className="flex flex-wrap items-center gap-1.5">
                            <ToneButton
                              size="sm"
                              variant="secondary"
                              className="min-h-[44px] flex-1 sm:min-h-0 sm:flex-initial"
                              onClick={() => setDryRunTarget(wf)}
                            >
                              <FlaskConical
                                className="mr-1 h-3.5 w-3.5 shrink-0"
                                strokeWidth={TONE_ICON_STROKE}
                              />
                              {t("workflows.ui.testRun")}
                            </ToneButton>
                            <ToneButton
                              size="sm"
                              variant="ghost"
                              className="min-h-[44px] flex-1 sm:min-h-0 sm:flex-initial"
                              onClick={() => setTraceTarget(wf)}
                            >
                              <History
                                className="mr-1 h-3.5 w-3.5 shrink-0"
                                strokeWidth={TONE_ICON_STROKE}
                              />
                              {t("workflows.ui.trace")}
                            </ToneButton>
                            <ToneButton
                              size="sm"
                              variant="ghost"
                              className="min-h-[44px] flex-1 sm:min-h-0 sm:flex-initial"
                              onClick={() => openEditor(workflowToDraft(wf))}
                            >
                              <Pencil
                                className="mr-1 h-3.5 w-3.5 shrink-0"
                                strokeWidth={TONE_ICON_STROKE}
                              />
                              {t("workflows.ui.editCanvas")}
                            </ToneButton>
                            <ToneTooltip content={t("workflows.ui.deleteWorkflow")}>
                              <ToneButton
                                size="icon-sm"
                                variant="ghost"
                                className="tone-touch-target shrink-0"
                                onClick={() => setDeleteTarget(wf)}
                                aria-label={t("workflows.ui.deleteWorkflow")}
                              >
                                <Trash2
                                  className="h-3.5 w-3.5 text-[var(--tone-danger)]"
                                  strokeWidth={TONE_ICON_STROKE}
                                  absoluteStrokeWidth
                                />
                              </ToneButton>
                            </ToneTooltip>
                          </div>
                        </div>
                      </ToneCardContent>
                    </ToneCard>
                  </ToneAnimatedItem>
                );
              })}
            </ToneAnimatedList>
          )}
        </>
      )}

      {/* Lazy Modals & Sheets */}
      <Suspense fallback={null}>
        {importOpen && (
          <LazyWorkflowImportWizard
            open={importOpen}
            onOpenChange={setImportOpen}
            spaceSlug={selectedSpaceSlug}
            onImported={(wf) => {
              loadWorkflows();
              openEditor(workflowToDraft(wf));
            }}
          />
        )}
      </Suspense>

      <Suspense fallback={null}>
        {templateOpen && (
          <LazyWorkflowTemplateGallery
            open={templateOpen}
            onOpenChange={setTemplateOpen}
            onApplyTemplate={(tplDraft) => openEditor(tplDraft)}
          />
        )}
      </Suspense>

      <Suspense
        fallback={
          isDesktop && editorOpen ? (
            <div className="fixed inset-0 z-50 flex items-center justify-center bg-[var(--tone-bg)]/60">
              <ToneSpinner />
            </div>
          ) : null
        }
      >
        {isDesktop && editorOpen && (
          <LazyWorkflowCanvasEditor
            open={editorOpen}
            onOpenChange={(next) => {
              if (!next) closeEditor();
            }}
            spaceSlug={selectedSpaceSlug}
            draft={draft}
            onChangeDraft={setDraft}
            saving={saving}
            onSave={handleSaveDraft}
            eventCatalog={eventCatalog}
            agents={agents}
            channels={channels}
            tables={tables}
            onWebhookRotated={(wfId, token) =>
              setWorkflows((prev) =>
                prev.map((w) => (w.id === wfId ? { ...w, webhook_token: token } : w)),
              )
            }
          />
        )}
      </Suspense>

      <Suspense fallback={null}>
        {dryRunTarget && (
          <LazyWorkflowDryRunModal
            open={Boolean(dryRunTarget)}
            onOpenChange={(open) => {
              if (!open) setDryRunTarget(null);
            }}
            spaceSlug={selectedSpaceSlug}
            workflowId={dryRunTarget.id}
            workflowName={dryRunTarget.name}
            onRunCompleted={() => {
              void loadWorkflows();
              onApprovalsChanged?.();
            }}
          />
        )}
      </Suspense>

      <Suspense fallback={null}>
        {effectiveTraceTarget && (
          <LazyWorkflowRunTraceSheet
            workflow={effectiveTraceTarget}
            spaceSlug={selectedSpaceSlug}
            onClose={() => {
              setTraceTarget(null);
              if (initialTargetId) setDismissedTargetId(initialTargetId);
            }}
            onNavigateUri={onNavigateUri}
            onRunsChanged={() => {
              loadWorkflows();
              onApprovalsChanged?.();
            }}
          />
        )}
      </Suspense>

      {/* Delete Confirm */}
      <ToneConfirmDialog
        open={Boolean(deleteTarget)}
        onClose={() => setDeleteTarget(null)}
        title={t("workflows.ui.deleteWorkflow2")}
        message={
          deleteTarget
            ? t("workflows.ui.permanentlyDeleteAndItsSchedule", { name: deleteTarget.name })
            : ""
        }
        confirmLabel={deleting ? t("workflows.ui.deleting") : t("workflows.ui.delete")}
        destructive
        loading={deleting}
        locale={toneLocale}
        onConfirm={handleDelete}
      />

      {/* Holiday Calendar Check & ICS Import Dialog */}
      <ToneDialog
        open={holidayOpen}
        onClose={() => setHolidayOpen(false)}
        maxWidth="md"
        locale={toneLocale}
        title={t("workflows.ui.holidayWorkdayCalendar")}
        description={t("workflows.ui.verifyWhetherADateIs")}
      >
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            <div className="space-y-1">
              <ToneLabel>{t("workflows.ui.country")}</ToneLabel>
              <ToneSelect
                value={holidayCountry}
                onValueChange={setHolidayCountry}
                options={["CN", "US", "GB", "DE", "JP", "SG", "HK"].map((c) => ({
                  value: c,
                  label: c,
                }))}
              />
            </div>
            <div className="space-y-1">
              <ToneLabel>{t("workflows.ui.date")}</ToneLabel>
              <ToneInput
                type="date"
                value={holidayDate}
                onChange={(e) => setHolidayDate(e.target.value)}
                className="font-mono sm:text-xs"
              />
            </div>
            <div className="flex items-end">
              <ToneButton
                variant="primary"
                className="w-full"
                onClick={handleCheckHoliday}
                disabled={holidayBusy}
              >
                {t("workflows.ui.checkDate")}
              </ToneButton>
            </div>
          </div>

          {holidayResult && (
            <div className="rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-mono font-medium">
                  {holidayResult.date} ({holidayResult.country_code})
                </span>
                <ToneBadge tone={holidayResult.is_workday ? "success" : "warning"}>
                  {holidayResult.is_workday ? t("workflows.ui.workday") : t("workflows.ui.offDay")}
                </ToneBadge>
              </div>
              {holidayResult.name && (
                <p className="mt-1 text-[var(--tone-ink-muted)]">{holidayResult.name}</p>
              )}
            </div>
          )}

          <ToneSeparator decorative />
          <ToneCollapsible
            trigger={
              <span className="text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
                {t("workflows.ui.advancedImportCustomHolidaysIcs")}
              </span>
            }
          >
            <div className="space-y-2 pt-1.5">
              <ToneLabel>{t("workflows.ui.pasteIcsCalendarContent")}</ToneLabel>
              <ToneTextarea
                rows={4}
                value={holidayIcs}
                onChange={(e) => setHolidayIcs(e.target.value)}
                placeholder="BEGIN:VCALENDAR&#10;..."
                className="font-mono sm:text-xs"
              />
              <div className="flex justify-end">
                <ToneButton
                  size="sm"
                  variant="secondary"
                  onClick={handleImportIcs}
                  disabled={holidayBusy || !holidayIcs.trim()}
                >
                  {t("workflows.ui.importIcs")}
                </ToneButton>
              </div>
            </div>
          </ToneCollapsible>
        </div>
      </ToneDialog>
    </div>
  );
}

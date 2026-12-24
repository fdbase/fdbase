import { ArrowDown, ArrowUp, ArrowUpRight, Pencil, Pin, Search, X } from "lucide-react";
import { type Dispatch, type SetStateAction, useEffect, useMemo, useState } from "react";

import { api } from "@/api";
import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneDialog } from "@/components/ui/dialog";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneRollingNumber } from "@/components/ui/rolling-number";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { toneToast } from "@/components/ui/toaster";
import { apiOps, type DashboardWidgetItem, useOpsT } from "@/lib/api-ops";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { buildFdbUri, formatFdbUriLabel, type FdbNavigateHandler } from "@/lib/navigation";
import type { ToneLocale } from "@/lib/tone-format";
import { isImeComposing } from "@/lib/tone-runtime";
import type { GlobalSearchHit, SpaceSummary } from "@/types";

import type { AuditDrilldownCategory } from "./AuditDrilldownSheet";
import {
  buildDashboardWidgetUpsertPayload,
  type DashboardCostLedger,
  type DashboardImpactLedger,
  type PinnedMetricKey,
  reorderWidgetsList,
  resolvePinnedMetricSpec,
} from "./dashboard-utils";

export interface DashboardPinnedWidgetsSectionProps {
  spaces: SpaceSummary[];
  widgets: DashboardWidgetItem[];
  setWidgets: Dispatch<SetStateAction<DashboardWidgetItem[]>>;
  impact: DashboardImpactLedger;
  cost: DashboardCostLedger;
  hasUsage: boolean;
  localPct: number;
  locale: string;
  toneLocale: ToneLocale;
  isZh: boolean;
  tokensUnit: string;
  fmtDisplayCents: (cents: number) => string;
  onReload: () => void;
  onOpenApprovals: () => void;
  onOpenAuditDrilldown: (cat: AuditDrilldownCategory) => void;
  onNavigateUri?: FdbNavigateHandler;
  pinDialogOpen: boolean;
  editingWidget: DashboardWidgetItem | null;
  onRequestEditWidget: (widget?: DashboardWidgetItem) => void;
  onClosePinDialog: () => void;
}

export function DashboardPinnedWidgetsSection({
  spaces,
  widgets,
  setWidgets,
  impact,
  cost,
  hasUsage,
  localPct,
  locale,
  toneLocale,
  isZh,
  tokensUnit,
  fmtDisplayCents,
  onReload,
  onOpenApprovals,
  onOpenAuditDrilldown,
  onNavigateUri,
  pinDialogOpen,
  editingWidget,
  onRequestEditWidget,
  onClosePinDialog,
}: DashboardPinnedWidgetsSectionProps) {
  const { t } = useI18n();
  const tOps = useOpsT();

  const [pinKind, setPinKind] = useState("quick_link");
  const [pinTitle, setPinTitle] = useState("");
  const [pinUri, setPinUri] = useState("");
  const [pinTargetLabel, setPinTargetLabel] = useState("");
  const [pinMetricKey, setPinMetricKey] = useState<PinnedMetricKey>("pending_approvals");
  const [pinSearchQuery, setPinSearchQuery] = useState("");
  const [pinSearchState, setPinSearchState] = useState<{
    query: string;
    hits: GlobalSearchHit[];
    settled: boolean;
  }>({ query: "", hits: [], settled: true });
  const [pinNote, setPinNote] = useState("");
  const [savingPin, setSavingPin] = useState(false);
  const [removingWidgetId, setRemovingWidgetId] = useState<string | null>(null);

  // Sync form state whenever dialog opens or editingWidget changes
  const [syncedDialogKey, setSyncedDialogKey] = useState<string>("");
  const dialogSyncKey = pinDialogOpen ? `open:${editingWidget?.id ?? "new"}` : "closed";
  if (dialogSyncKey !== syncedDialogKey) {
    setSyncedDialogKey(dialogSyncKey);
    if (pinDialogOpen) {
      if (editingWidget) {
        const cfg = editingWidget.config_json ?? {};
        setPinKind(editingWidget.kind || "quick_link");
        setPinTitle(typeof cfg.title === "string" ? cfg.title : "");
        setPinUri(typeof cfg.uri === "string" ? cfg.uri : "");
        setPinTargetLabel(typeof cfg.target_label === "string" ? cfg.target_label : "");
        setPinMetricKey(
          (typeof cfg.metric_key === "string"
            ? cfg.metric_key
            : "pending_approvals") as PinnedMetricKey,
        );
        setPinNote(typeof cfg.note === "string" ? cfg.note : "");
      } else {
        setPinKind("quick_link");
        setPinTitle("");
        setPinUri("");
        setPinTargetLabel("");
        setPinMetricKey("pending_approvals");
        setPinNote("");
      }
      setPinSearchQuery("");
      setPinSearchState({ query: "", hits: [], settled: true });
    }
  }

  // Pin Widget Search
  const trimmedPinSearch = pinSearchQuery.trim();
  const shouldPinSearch = pinDialogOpen && pinKind === "quick_link" && trimmedPinSearch.length >= 2;
  useEffect(() => {
    if (!shouldPinSearch) return;
    let cancelled = false;
    const q = trimmedPinSearch;
    const timer = window.setTimeout(() => {
      api
        .globalSearch(q, { limit: 6 })
        .then((res) => {
          if (!cancelled) setPinSearchState({ query: q, hits: res.items ?? [], settled: true });
        })
        .catch(() => {
          if (!cancelled) setPinSearchState({ query: q, hits: [], settled: true });
        });
    }, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [shouldPinSearch, trimmedPinSearch]);

  const pinSearchHits =
    shouldPinSearch && pinSearchState.query === trimmedPinSearch ? pinSearchState.hits : [];
  const pinSearching =
    shouldPinSearch && (pinSearchState.query !== trimmedPinSearch || !pinSearchState.settled);

  const widgetKindOptions: ReadonlyArray<ToneSelectOption> = [
    { value: "quick_link", label: tOps("ops.dashboard.widgetKind.quick_link") },
    { value: "kpi_metric", label: tOps("ops.dashboard.widgetKind.kpi_metric") },
    { value: "approval_watch", label: tOps("ops.dashboard.widgetKind.approval_watch") },
  ];

  const metricOptions: ReadonlyArray<ToneSelectOption> = [
    { value: "pending_approvals", label: t("dashboard.widget.metric.pending_approvals") },
    { value: "approvals_decided", label: t("dashboard.widget.metric.approvals_decided") },
    { value: "documents_processed", label: t("dashboard.widget.metric.documents_processed") },
    { value: "risks_blocked", label: t("dashboard.widget.metric.risks_blocked") },
    { value: "estimated_hours_saved", label: t("dashboard.widget.metric.estimated_hours_saved") },
    { value: "total_cost_cents", label: t("dashboard.widget.metric.total_cost_cents") },
    { value: "total_tokens", label: t("dashboard.widget.metric.total_tokens") },
    { value: "local_ratio", label: t("dashboard.widget.metric.local_ratio") },
    { value: "security_events", label: t("dashboard.widget.metric.security_events") },
  ];

  const quickTargetOptions = useMemo<ReadonlyArray<ToneSelectOption>>(() => {
    const builtIn: ToneSelectOption[] = [
      { value: "#/hub", label: t("nav.hub") },
      { value: "#/approvals", label: t("nav.approvals") },
      { value: "#/tables", label: t("nav.tables") },
      { value: "#/projects", label: t("nav.projects") },
      { value: "#/meetings", label: t("nav.meetings") },
      { value: "#/workflows", label: t("nav.automations") },
      { value: "#/dev-studio", label: t("nav.devStudio") },
      { value: "#/settings", label: t("nav.settings") },
    ];
    const spaceOpts = spaces.map((sp) => ({
      value: buildFdbUri({ spaceSlug: sp.slug, kind: "space" }),
      label: `${t("nav.vault")} · ${sp.name}`,
    }));
    return [...builtIn, ...spaceOpts];
  }, [spaces, t]);

  async function handleSavePinWidget() {
    if (savingPin || !pinTitle.trim()) return;
    setSavingPin(true);
    try {
      const editingWidgetId = editingWidget?.id ?? null;
      const payload = buildDashboardWidgetUpsertPayload({
        editingWidgetId,
        pinKind,
        pinTitle,
        pinUri,
        pinTargetLabel,
        pinMetricKey,
        pinNote,
        existingPosition: editingWidget?.position,
        totalWidgets: widgets.length,
      });
      const saved = await apiOps.upsertDashboardWidget(payload);
      setWidgets((prev) =>
        editingWidgetId
          ? prev.map((w) => (w.id === editingWidgetId ? saved : w))
          : [...prev, saved],
      );
      onClosePinDialog();
      toneToast.success(
        editingWidgetId
          ? isZh
            ? "已更新固定组件"
            : "Widget updated"
          : tOps("ops.dashboard.widgetPinnedToast"),
      );
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "dashboard.loadFailed").message);
    } finally {
      setSavingPin(false);
    }
  }

  async function handleMoveWidget(index: number, delta: -1 | 1) {
    const moved = reorderWidgetsList(widgets, index, delta);
    if (!moved) return;
    const { next, targetIdx } = moved;
    setWidgets(next);
    try {
      await Promise.all([
        apiOps.upsertDashboardWidget({
          id: next[index].id,
          kind: next[index].kind,
          config_json: next[index].config_json ?? {},
          layout_json: next[index].layout_json,
          position: index + 1,
        }),
        apiOps.upsertDashboardWidget({
          id: next[targetIdx].id,
          kind: next[targetIdx].kind,
          config_json: next[targetIdx].config_json ?? {},
          layout_json: next[targetIdx].layout_json,
          position: targetIdx + 1,
        }),
      ]);
    } catch {
      onReload();
    }
  }

  async function handleDeleteWidget(widget: DashboardWidgetItem) {
    if (removingWidgetId) return;
    setRemovingWidgetId(widget.id);
    const snapshotPos = widget.position ?? 1;
    try {
      await apiOps.deleteDashboardWidget(widget.id);
      setWidgets((prev) => prev.filter((w) => w.id !== widget.id));
      toneToast.success(tOps("ops.dashboard.widgetRemovedToast"), {
        action: {
          label: t("common.undo"),
          onClick: () => {
            void apiOps
              .upsertDashboardWidget({
                kind: widget.kind,
                config_json: widget.config_json ?? {},
                layout_json: widget.layout_json,
                position: snapshotPos,
              })
              .then((restored) => {
                setWidgets((prev) =>
                  [...prev, restored].sort((a, b) => (a.position ?? 0) - (b.position ?? 0)),
                );
                toneToast.success(tOps("ops.dashboard.widgetPinnedToast"));
              })
              .catch(() => {});
          },
        },
      });
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "settings.deleteFailed").message);
    } finally {
      setRemovingWidgetId(null);
    }
  }

  return (
    <>
      {widgets.length > 0 && (
        <section className="space-y-2.5">
          <div className="flex items-center gap-1.5 text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink-secondary)]">
            <Pin
              aria-hidden="true"
              className="h-3.5 w-3.5"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            <span>{tOps("ops.dashboard.widgetsTitle")}</span>
          </div>
          <ToneAnimatedList
            animateOnMount
            disableLayout
            className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3"
          >
            {widgets.map((widget, idx) => {
              const cfg = widget.config_json ?? {};
              const title =
                typeof cfg.title === "string" && cfg.title.trim() ? cfg.title : widget.kind;
              const uri = typeof cfg.uri === "string" ? cfg.uri.trim() : "";
              const targetLabel =
                typeof cfg.target_label === "string" && cfg.target_label.trim()
                  ? cfg.target_label.trim()
                  : "";
              const metricKey =
                typeof cfg.metric_key === "string" && cfg.metric_key.trim()
                  ? cfg.metric_key.trim()
                  : "";
              const note = typeof cfg.note === "string" ? cfg.note.trim() : "";
              const isApprovalWatch = widget.kind === "approval_watch";
              const isKpiMetric = widget.kind === "kpi_metric";
              const metricSpec = isKpiMetric
                ? resolvePinnedMetricSpec({
                    metricKey,
                    impact,
                    cost,
                    hasUsage,
                    localPct,
                    locale,
                    isZh,
                    hoursUnit: t("dashboard.impact.hoursUnit"),
                    tokensUnit,
                    fmtDisplayCents,
                  })
                : null;
              const metricClick =
                metricSpec?.actionKind === "approvals"
                  ? onOpenApprovals
                  : metricSpec?.actionKind === "audit_impact"
                    ? () => onOpenAuditDrilldown("impact")
                    : metricSpec?.actionKind === "audit_security"
                      ? () => onOpenAuditDrilldown("security")
                      : undefined;
              const linkButtonLabel = isApprovalWatch
                ? tOps("ops.dashboard.openApprovals")
                : targetLabel ||
                  (uri.startsWith("fdb://")
                    ? formatFdbUriLabel(uri)
                    : quickTargetOptions.find((opt) => opt.value === uri)?.label ||
                      t("dashboard.widget.openLink"));

              return (
                <ToneAnimatedItem key={widget.id} staggerIndex={idx} className="min-w-0">
                  <ToneCard className="tone-card-interactive flex h-full min-w-0 flex-col justify-between gap-3 overflow-hidden p-3.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                          {title}
                        </div>
                        {note && (
                          <p className="mt-0.5 line-clamp-2 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                            {note}
                          </p>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center gap-0.5">
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          disabled={idx === 0}
                          aria-label={isZh ? "前移" : "Move up"}
                          className="h-7 w-7"
                          onClick={() => void handleMoveWidget(idx, -1)}
                        >
                          <ArrowUp
                            className="h-3 w-3"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          disabled={idx === widgets.length - 1}
                          aria-label={isZh ? "后移" : "Move down"}
                          className="h-7 w-7"
                          onClick={() => void handleMoveWidget(idx, 1)}
                        >
                          <ArrowDown
                            className="h-3 w-3"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          aria-label={isZh ? "编辑组件" : "Edit widget"}
                          className="h-7 w-7"
                          onClick={() => onRequestEditWidget(widget)}
                        >
                          <Pencil
                            className="h-3 w-3"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                        <ToneButton
                          variant="ghost"
                          size="icon-sm"
                          loading={removingWidgetId === widget.id}
                          aria-label={`${tOps("ops.dashboard.removeWidget")} ${title}`}
                          className="h-7 w-7"
                          onClick={() => void handleDeleteWidget(widget)}
                        >
                          <X
                            className="h-3.5 w-3.5"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                      </div>
                    </div>

                    <div className="flex items-center justify-between gap-2 border-t border-[var(--tone-border-subtle)] pt-2.5">
                      <div>
                        {isApprovalWatch && (
                          <ToneBadge
                            tone={impact.pending_approvals > 0 ? "warning" : "neutral"}
                            className="tone-tabular"
                          >
                            {isZh
                              ? `${impact.pending_approvals} 待拍板`
                              : `${impact.pending_approvals} pending`}
                          </ToneBadge>
                        )}
                        {metricSpec && (
                          <ToneBadge tone={metricSpec.tone} className="tone-tabular font-semibold">
                            <ToneRollingNumber value={metricSpec.value} locale={toneLocale} />
                          </ToneBadge>
                        )}
                      </div>
                      {(uri || isApprovalWatch || metricClick) && (
                        <ToneButton
                          variant="link"
                          size="xs"
                          onClick={() => {
                            if (uri && onNavigateUri) onNavigateUri(uri);
                            else if (isApprovalWatch) onOpenApprovals();
                            else metricClick?.();
                          }}
                        >
                          <span className="max-w-[140px] truncate">{linkButtonLabel}</span>
                          <ArrowUpRight
                            className="h-3 w-3 shrink-0"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        </ToneButton>
                      )}
                    </div>
                  </ToneCard>
                </ToneAnimatedItem>
              );
            })}
          </ToneAnimatedList>
        </section>
      )}

      {/* Pin / Edit Widget Dialog */}
      <ToneDialog
        open={pinDialogOpen}
        onClose={() => {
          if (!savingPin) onClosePinDialog();
        }}
        closeDisabled={savingPin}
        title={
          editingWidget
            ? isZh
              ? "编辑固定组件"
              : "Edit Pinned Widget"
            : tOps("ops.dashboard.pinDialogTitle")
        }
        maxWidth="sm"
        locale={toneLocale}
        footer={
          <>
            <ToneButton
              variant="secondary"
              size="sm"
              className="min-h-[44px] sm:min-h-0"
              disabled={savingPin}
              onClick={onClosePinDialog}
            >
              {t("common.cancel")}
            </ToneButton>
            <ToneButton
              variant="primary"
              size="sm"
              className="min-h-[44px] sm:min-h-0"
              loading={savingPin}
              disabled={!pinTitle.trim()}
              onClick={() => void handleSavePinWidget()}
            >
              {editingWidget ? t("common.save") : tOps("ops.dashboard.pinWidget")}
            </ToneButton>
          </>
        }
      >
        <div className="space-y-4">
          <ToneField htmlFor="widget-kind" label={tOps("ops.dashboard.widgetKind")}>
            <ToneSelect
              id="widget-kind"
              value={pinKind}
              onValueChange={(nextKind) => {
                setPinKind(nextKind);
                if (nextKind === "kpi_metric" && !pinTitle.trim()) {
                  const opt = metricOptions.find((m) => m.value === pinMetricKey);
                  if (opt) setPinTitle(opt.label);
                }
              }}
              options={widgetKindOptions}
              aria-label={tOps("ops.dashboard.widgetKind")}
            />
          </ToneField>
          {pinKind === "kpi_metric" && (
            <ToneField htmlFor="widget-metric" label={t("dashboard.widget.metricLabel")}>
              <ToneSelect
                id="widget-metric"
                value={pinMetricKey}
                onValueChange={(nextKey) => {
                  const prevOpt = metricOptions.find((m) => m.value === pinMetricKey);
                  const nextOpt = metricOptions.find((m) => m.value === nextKey);
                  setPinMetricKey(nextKey as PinnedMetricKey);
                  if (nextOpt && (!pinTitle.trim() || pinTitle === prevOpt?.label)) {
                    setPinTitle(nextOpt.label);
                  }
                }}
                options={metricOptions}
                aria-label={t("dashboard.widget.metricLabel")}
              />
            </ToneField>
          )}
          <ToneField htmlFor="widget-title" label={tOps("ops.dashboard.widgetTitle")} required>
            <ToneInput
              id="widget-title"
              value={pinTitle}
              onChange={(e) => setPinTitle(e.target.value)}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter" && pinTitle.trim() && !savingPin) {
                  e.preventDefault();
                  void handleSavePinWidget();
                }
              }}
              placeholder={t("dashboard.widget.titlePlaceholder")}
            />
          </ToneField>
          {pinKind === "quick_link" && (
            <div className="space-y-3">
              <ToneField htmlFor="widget-preset" label={t("dashboard.widget.targetPreset")}>
                <ToneSelect
                  id="widget-preset"
                  value={quickTargetOptions.some((o) => o.value === pinUri) ? pinUri : ""}
                  onValueChange={(val) => {
                    const matched = quickTargetOptions.find((o) => o.value === val);
                    setPinUri(val);
                    setPinTargetLabel(matched?.label ?? "");
                    if (matched && !pinTitle.trim()) setPinTitle(matched.label);
                  }}
                  options={quickTargetOptions}
                  placeholder={t("dashboard.widget.targetPreset")}
                  aria-label={t("dashboard.widget.targetPreset")}
                />
              </ToneField>
              <ToneField
                htmlFor="widget-search"
                label={t("dashboard.widget.targetSearch")}
                optionalLabel={t("common.optional")}
              >
                <ToneInput
                  id="widget-search"
                  size="sm"
                  value={pinSearchQuery}
                  onChange={(e) => setPinSearchQuery(e.target.value)}
                  placeholder={t("dashboard.widget.targetSearch")}
                  leadingIcon={
                    <Search
                      aria-hidden="true"
                      className="h-3.5 w-3.5"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  }
                />
                {(pinSearching || pinSearchHits.length > 0) && (
                  <div className="mt-1.5 max-h-36 space-y-0.5 overflow-y-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] p-1">
                    {pinSearching ? (
                      <div className="px-2 py-1.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                        {t("palette.searching")}
                      </div>
                    ) : (
                      pinSearchHits.map((hit) => (
                        <ToneButton
                          key={`${hit.type}:${hit.id ?? hit.uri}`}
                          variant="ghost"
                          size="xs"
                          className="w-full justify-between gap-2 px-2 text-left font-normal"
                          onClick={() => {
                            const label = hit.title || formatFdbUriLabel(hit.uri);
                            setPinUri(hit.uri);
                            setPinTargetLabel(label);
                            if (!pinTitle.trim()) setPinTitle(label);
                            setPinSearchQuery("");
                            setPinSearchState({ query: "", hits: [], settled: true });
                          }}
                        >
                          <span className="truncate text-[var(--tone-ink)]">{hit.title}</span>
                          <span className="shrink-0 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                            {hit.space_slug || hit.type}
                          </span>
                        </ToneButton>
                      ))
                    )}
                  </div>
                )}
              </ToneField>
            </div>
          )}
          <ToneField
            htmlFor="widget-note"
            label={tOps("ops.dashboard.widgetNote")}
            optionalLabel={t("common.optional")}
          >
            <ToneInput
              id="widget-note"
              value={pinNote}
              onChange={(e) => setPinNote(e.target.value)}
            />
          </ToneField>
        </div>
      </ToneDialog>
    </>
  );
}

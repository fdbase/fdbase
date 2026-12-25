import { useI18n } from "@/lib/i18n";
import type { TranslationKey } from "@/lib/locales/zh-CN";
import {
  ArrowUpRight,
  Bot,
  Briefcase,
  Clock,
  MessageSquare,
  Mic,
  ShieldAlert,
  ShieldCheck,
  Table2,
  User,
  Workflow,
  XCircle,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { ToneApprovalCard } from "@/components/ui/approval-card";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneDescriptions, type ToneDescriptionItem } from "@/components/ui/descriptions";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSeparator } from "@/components/ui/separator";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneTimeline, type ToneTimelineItem } from "@/components/ui/timeline";
import {
  apiGovOps,
  type ApprovalTimelineEvent,
  type EnrichedApprovalItem,
} from "@/lib/api-gov-ops";
import { buildFdbUri, formatFdbUriLabel, type FdbNavigateHandler } from "@/lib/navigation";
import { toneCn } from "@/lib/tone-cn";
import type { SpaceSummary } from "@/types";

import { ApprovalDiffViewer } from "./ApprovalDiffViewer";
import {
  formatApprovalKind,
  formatContextHumanValue,
  formatContextKeyLabel,
  formatSLACountdown,
  isHighRiskTier,
  resolveApprovalRisk,
} from "./approval-utils";

export interface ApprovalDetailPaneProps {
  item: EnrichedApprovalItem;
  spaces: SpaceSummary[];
  locale: string;
  isZh: boolean;
  canDecide: boolean;
  noteValue: string;
  onNoteChange: (val: string) => void;
  submitting: boolean;
  batchBusy: boolean;
  onDecide: (item: EnrichedApprovalItem, decision: "approved" | "rejected") => void;
  onCancel: (item: EnrichedApprovalItem) => void;
  onNavigateUri?: FdbNavigateHandler;
  onGoToTables?: () => void;
  onOpenCollab?: (spaceSlug: string, uri: string, title: string) => void;
}

const HIDDEN_CTX_KEYS = new Set([
  "title",
  "risk_level",
  "risk",
  "source_uri",
  "table_slug",
  "workflow_id",
  "conversation_id",
  "project_id",
  "meeting_id",
]);

function formatTimelineAction(
  action: string,
  detail: Record<string, unknown> | undefined,
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string,
): {
  title: string;
  tone: ToneTimelineItem["tone"];
} {
  const lower = action.toLowerCase();
  if (lower === "approval.created") {
    return { title: t("approvals.detail.timeline.created"), tone: "info" };
  }
  if (lower === "approval.cancelled") {
    return { title: t("approvals.detail.timeline.cancelled"), tone: "neutral" };
  }
  if (lower === "approval.expired") {
    return { title: t("approvals.detail.timeline.expired"), tone: "warning" };
  }
  if (lower === "approval.hitl_resumed") {
    return { title: t("approvals.detail.timeline.resumed"), tone: "success" };
  }
  if (lower === "approval.decided") {
    const dec = String(detail?.decision ?? "").toLowerCase();
    if (dec === "rejected") {
      return { title: t("approvals.detail.timeline.rejected"), tone: "danger" };
    }
    return { title: t("approvals.detail.timeline.approved"), tone: "success" };
  }
  return { title: action, tone: "neutral" };
}

export function ApprovalDetailPane({
  item,
  spaces,
  locale,
  isZh,
  canDecide,
  noteValue,
  onNoteChange,
  submitting,
  batchBusy,
  onDecide,
  onCancel,
  onNavigateUri,
  onGoToTables,
  onOpenCollab,
}: ApprovalDetailPaneProps) {
  const { toneLocale, t } = useI18n();
  const timelineKey = `${item.id}\0${item.status}\0${item.updated_at}`;
  const [timelineState, setTimelineState] = useState<{
    key: string;
    items: ApprovalTimelineEvent[];
  }>({ key: "", items: [] });

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const key = timelineKey;
    apiGovOps
      .getApprovalTimeline(item.id, controller.signal)
      .then((list) => {
        if (active) setTimelineState({ key, items: list });
      })
      .catch(() => {
        if (active) setTimelineState({ key, items: [] });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [item.id, timelineKey]);

  const timeline = useMemo(
    () => (timelineState.key === timelineKey ? timelineState.items : []),
    [timelineKey, timelineState.items, timelineState.key],
  );
  const loadingTimeline = timelineState.key !== timelineKey;

  const ctx = useMemo(() => item.context_summary ?? {}, [item.context_summary]);
  const kindLabel = formatApprovalKind(item.kind, isZh);
  const riskLevel = resolveApprovalRisk(item);
  const isHighRisk = isHighRiskTier(riskLevel);
  const isPending = item.status === "pending";
  const sla = formatSLACountdown(item, isZh);
  const effectiveSpace = item.space_slug || spaces[0]?.slug || "org-all";

  const cardTitle =
    item.title ||
    (typeof ctx.title === "string" && ctx.title) ||
    (typeof ctx.summary === "string" && ctx.summary) ||
    kindLabel;

  const riskBadge = {
    low: { label: t("approvals.detail.lowRisk"), tone: "neutral" as const },
    medium: { label: t("approvals.detail.mediumRisk"), tone: "warning" as const },
    high: { label: t("approvals.detail.highRisk"), tone: "destructive" as const },
    critical: { label: t("approvals.detail.critical"), tone: "destructive" as const },
  }[riskLevel];

  const statusLabel = {
    pending: { label: t("approvals.detail.pending"), tone: "warning" as const },
    approved: { label: t("approvals.detail.approved"), tone: "success" as const },
    rejected: { label: t("approvals.detail.rejected"), tone: "neutral" as const },
    expired: { label: t("approvals.detail.expired"), tone: "neutral" as const },
    cancelled: { label: t("approvals.detail.cancelled"), tone: "neutral" as const },
  }[item.status];

  const parameterRows = useMemo(() => {
    return Object.entries(ctx)
      .filter(
        ([k, v]) =>
          !HIDDEN_CTX_KEYS.has(k) &&
          v !== null &&
          v !== undefined &&
          v !== "" &&
          !(k === "summary" && typeof v === "string" && v.trim() === cardTitle.trim()),
      )
      .map(([k, v]) => {
        const rawStr = typeof v === "string" ? v.trim() : "";
        const isFdbLink = rawStr.startsWith("fdb://");
        const formattedVal = formatContextHumanValue(k, v, locale, isZh);
        const isLongText = formattedVal.length > 36;
        return {
          rawKey: k,
          label: formatContextKeyLabel(k, isZh),
          value: formattedVal,
          uri: isFdbLink ? rawStr : undefined,
          isLongText,
        };
      });
  }, [cardTitle, ctx, isZh, locale]);

  const contextLinks = useMemo(() => {
    const pickStr = (k: string) => (typeof ctx[k] === "string" ? (ctx[k] as string).trim() : "");
    const links: Array<{
      key: string;
      label: string;
      uri: string;
      kind: "uri" | "table" | "workflow" | "conversation" | "project" | "meeting";
    }> = [];
    const seen = new Set<string>();
    const push = (
      key: string,
      label: string,
      uri: string,
      kind: "uri" | "table" | "workflow" | "conversation" | "project" | "meeting",
    ) => {
      const norm = uri.trim();
      if (!norm || seen.has(norm)) return;
      seen.add(norm);
      links.push({ key, label, uri: norm, kind });
    };
    const sourceUri = pickStr("source_uri");
    const evidenceUri = pickStr("evidence_uri");
    const tableSlug = pickStr("table_slug");
    const workflowId = pickStr("workflow_id");
    const conversationId =
      (typeof item.conversation_id === "string" && item.conversation_id.trim()) ||
      pickStr("conversation_id");
    const projectId = pickStr("project_id");
    const meetingId = pickStr("meeting_id");

    if (sourceUri.startsWith("fdb://"))
      push("source", formatFdbUriLabel(sourceUri), sourceUri, "uri");
    if (evidenceUri.startsWith("fdb://"))
      push("evidence", formatFdbUriLabel(evidenceUri), evidenceUri, "uri");
    if (tableSlug)
      push(
        "table",
        tableSlug,
        buildFdbUri({ spaceSlug: effectiveSpace, kind: "table", target: tableSlug }),
        "table",
      );
    if (workflowId)
      push(
        "workflow",
        t("approvals.detail.openWorkflow"),
        buildFdbUri({ spaceSlug: effectiveSpace, kind: "workflow", target: workflowId }),
        "workflow",
      );
    if (conversationId)
      push(
        "conversation",
        t("approvals.detail.openConversation"),
        buildFdbUri({ spaceSlug: effectiveSpace, kind: "conversation", target: conversationId }),
        "conversation",
      );
    if (projectId)
      push(
        "project",
        t("approvals.detail.openProject"),
        buildFdbUri({ spaceSlug: effectiveSpace, kind: "project", target: projectId }),
        "project",
      );
    if (meetingId)
      push(
        "meeting",
        t("approvals.detail.openMeeting"),
        buildFdbUri({ spaceSlug: effectiveSpace, kind: "meeting", target: meetingId }),
        "meeting",
      );
    return links;
  }, [ctx, effectiveSpace, item.conversation_id, t]);

  const timelineItems = useMemo<ToneTimelineItem[]>(() => {
    const fmt = (iso: string) => {
      try {
        return new Intl.DateTimeFormat(locale, {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
        }).format(new Date(iso));
      } catch {
        return iso;
      }
    };
    if (timeline.length > 0) {
      return timeline.map((ev) => {
        const mapped = formatTimelineAction(ev.action, ev.detail, t);
        const actor =
          ev.actor_name ||
          (ev.actor_type === "system" ? t("approvals.detail.system") : ev.actor_id.slice(0, 8));
        const note = typeof ev.detail?.decision_note === "string" ? ev.detail.decision_note : "";
        return {
          id: String(ev.id),
          title: mapped.title,
          tone: mapped.tone,
          time: fmt(ev.created_at),
          detail: note ? `${actor} · ${note}` : actor,
        };
      });
    }
    const fallback: ToneTimelineItem[] = [
      {
        id: "created",
        title: t("approvals.detail.approvalRequested"),
        tone: "info",
        time: fmt(item.created_at),
        detail: item.requested_by_name || t("approvals.detail.systemAiAgent"),
      },
    ];
    if (item.decided_at) {
      fallback.push({
        id: "decided",
        title: statusLabel.label,
        tone:
          item.status === "approved"
            ? "success"
            : item.status === "rejected"
              ? "danger"
              : "neutral",
        time: fmt(item.decided_at),
        detail: [item.decided_by_name, item.decision_note].filter(Boolean).join(" · ") || undefined,
      });
    }
    return fallback;
  }, [item, locale, statusLabel.label, t, timeline]);

  const showDecideButtons = isPending && canDecide && item.can_decide !== false;
  const showCancelButton = isPending && (item.can_cancel ?? canDecide);
  const approvalUri = buildFdbUri({ spaceSlug: effectiveSpace, kind: "approval", target: item.id });
  const approvalScope = useMemo(() => {
    const scope: string[] = [kindLabel];
    if (item.space_slug) scope.push(item.space_slug);
    for (const lnk of contextLinks.slice(0, 2)) {
      scope.push(lnk.label);
    }
    return scope;
  }, [contextLinks, item.space_slug, kindLabel]);
  const decidedSummaryText = useMemo(() => {
    const parts = [statusLabel.label, item.decided_by_name, item.decision_note].filter(Boolean);
    return parts.join(" · ");
  }, [item.decided_by_name, item.decision_note, statusLabel.label]);

  return (
    <ToneCard
      className={toneCn(
        "min-w-0 max-w-full space-y-5 overflow-hidden p-3.5 sm:p-5",
        isPending && isHighRisk && "border-[var(--tone-danger-border)]",
      )}
    >
      {/* Top Header */}
      <div className="space-y-2.5">
        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between">
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            {isHighRisk ? (
              <ShieldAlert
                aria-hidden="true"
                className={toneCn(
                  "mt-0.5 h-5 w-5 shrink-0",
                  isPending ? "text-[var(--tone-danger)]" : "text-[var(--tone-ink-muted)]",
                )}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            ) : (
              <ShieldCheck
                aria-hidden="true"
                className={toneCn(
                  "mt-0.5 h-5 w-5 shrink-0",
                  isPending ? "text-[var(--tone-ink-secondary)]" : "text-[var(--tone-ink-muted)]",
                )}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            )}
            <div className="min-w-0 flex-1">
              <h2 className="text-[length:var(--tone-text-base)] font-semibold break-words text-[var(--tone-ink)]">
                {cardTitle}
              </h2>
              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
                <span>{kindLabel}</span>
                {item.space_slug && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="break-all font-mono">{item.space_slug}</span>
                  </>
                )}
                <span aria-hidden="true">·</span>
                <span className="inline-flex min-w-0 items-center gap-1">
                  <User
                    className="h-3 w-3 shrink-0"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  <span className="break-words">
                    {item.requested_by_name || t("approvals.detail.systemAiAgent")}
                  </span>
                </span>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <ToneBadge tone={riskBadge.tone}>{riskBadge.label}</ToneBadge>
            <ToneBadge tone={statusLabel.tone}>{statusLabel.label}</ToneBadge>
            {sla && (
              <ToneBadge tone={sla.tone} className="tone-tabular">
                <Clock
                  className="mr-1 inline h-3 w-3"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                {sla.label}
              </ToneBadge>
            )}
          </div>
        </div>

        {/* Cross-module Source Links + Collab Trigger */}
        <div className="flex flex-wrap items-center gap-1.5">
          {contextLinks.map((lnk) => {
            const LinkIcon =
              lnk.kind === "table"
                ? Table2
                : lnk.kind === "workflow"
                  ? Workflow
                  : lnk.kind === "conversation"
                    ? Bot
                    : lnk.kind === "project"
                      ? Briefcase
                      : lnk.kind === "meeting"
                        ? Mic
                        : ArrowUpRight;
            return (
              <ToneButton
                key={lnk.key}
                variant="secondary"
                size="xs"
                className="max-w-full gap-1 font-normal"
                onClick={() => {
                  if (onNavigateUri) onNavigateUri(lnk.uri);
                  else if (lnk.kind === "table") onGoToTables?.();
                }}
              >
                <LinkIcon
                  aria-hidden="true"
                  className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
                  strokeWidth={TONE_ICON_STROKE}
                  absoluteStrokeWidth
                />
                <span className="truncate">{lnk.label}</span>
              </ToneButton>
            );
          })}
          {onOpenCollab && (
            <ToneButton
              variant="ghost"
              size="xs"
              className="gap-1 font-normal"
              onClick={() => onOpenCollab(effectiveSpace, approvalUri, cardTitle)}
            >
              <MessageSquare
                aria-hidden="true"
                className="h-3.5 w-3.5 text-[var(--tone-ink-muted)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span>{t("approvals.detail.discussBacklinks")}</span>
            </ToneButton>
          )}
        </div>
      </div>

      {/* Key-Value Business Context (ToneDescriptions borderless recessed surface inside ToneCard) */}
      {parameterRows.length > 0 && (
        <div className="min-w-0 max-w-full overflow-x-auto rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3.5">
          <ToneDescriptions
            bordered={false}
            columns={2}
            layout="vertical"
            items={parameterRows.map<ToneDescriptionItem>((param) => ({
              id: param.rawKey,
              label: param.label,
              span: param.isLongText ? 2 : 1,
              value:
                param.uri && onNavigateUri ? (
                  <ToneButton
                    variant="link"
                    size="xs"
                    className="h-auto max-w-full justify-start p-0 font-mono text-[length:var(--tone-text-xs)] font-normal"
                    onClick={() => onNavigateUri(param.uri!)}
                  >
                    <span className="truncate">{formatFdbUriLabel(param.uri)}</span>
                    <ArrowUpRight
                      className="h-3 w-3 shrink-0"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  </ToneButton>
                ) : (
                  <span className="break-all sm:break-words">{param.value}</span>
                ),
            }))}
          />
        </div>
      )}

      {/* Diff + Raw Payload */}
      <ApprovalDiffViewer item={item} isZh={isZh} />

      <ToneSeparator decorative />

      {/* Decision Action Area (official ToneApprovalCard, role-gated) */}
      {isPending ? (
        showDecideButtons ? (
          <div className="space-y-2.5">
            <ToneApprovalCard
              title={t("approvals.detail.humanInTheLoopDecision")}
              riskLevel={riskLevel}
              scope={approvalScope}
              status="pending"
              noteValue={noteValue}
              onNoteChange={onNoteChange}
              notePlaceholder={t("approvals.detail.addDecisionNoteOrGuidance")}
              submitting={submitting || batchBusy}
              approveLabel={t("approvals.detail.approve")}
              rejectLabel={t("approvals.detail.reject")}
              onApprove={() => onDecide(item, "approved")}
              onReject={() => onDecide(item, "rejected")}
              locale={toneLocale}
            />
            {showCancelButton && (
              <div className="flex justify-end">
                <ToneButton
                  variant="ghost"
                  size="sm"
                  className="min-h-[44px] w-full text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)] sm:min-h-0 sm:w-auto"
                  disabled={submitting || batchBusy}
                  onClick={() => onCancel(item)}
                >
                  {t("approvals.detail.cancelRequest")}
                </ToneButton>
              </div>
            )}
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-2 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
            <span>{t("approvals.detail.readOnlyViewOnlyOrganization")}</span>
            {showCancelButton && (
              <ToneButton
                variant="secondary"
                size="sm"
                className="min-h-[44px] w-full sm:min-h-0 sm:w-auto"
                disabled={submitting}
                onClick={() => onCancel(item)}
              >
                {t("approvals.detail.cancelMyRequest")}
              </ToneButton>
            )}
          </div>
        )
      ) : item.status === "approved" || item.status === "rejected" ? (
        <ToneApprovalCard
          title={t("approvals.detail.decisionRecord")}
          riskLevel={riskLevel}
          scope={approvalScope}
          status={item.status}
          decisionSummary={decidedSummaryText}
          locale={toneLocale}
        />
      ) : (
        <div className="space-y-1.5 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]">
          <div className="flex items-center gap-1.5 font-medium text-[var(--tone-ink)]">
            <XCircle
              className="h-4 w-4 text-[var(--tone-ink-muted)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            <span>{statusLabel.label}</span>
            {item.decided_by_name && (
              <span className="text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-muted)]">
                · {item.decided_by_name}
              </span>
            )}
          </div>
          {item.decision_note && (
            <p className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]">
              {item.decision_note}
            </p>
          )}
        </div>
      )}

      {/* Audit Timeline */}
      <ToneSeparator decorative />
      <div className="min-w-0 max-w-full space-y-2.5 overflow-x-hidden">
        <div className="text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink-secondary)]">
          {t("approvals.detail.approvalTimeline")}
        </div>
        {loadingTimeline ? (
          <ToneSkeleton variant="text" lines={2} />
        ) : (
          <ToneTimeline items={timelineItems} />
        )}
      </div>
    </ToneCard>
  );
}

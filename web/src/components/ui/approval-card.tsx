"use client";
/* @tone-ui-primitive */

import { Check, ShieldAlert, ShieldCheck, XCircle } from "lucide-react";
import { AnimatePresence, m as motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import type { ToneLocale } from "@/lib/tone-format";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { resolveToneTransition, TONE_DURATIONS, TONE_EASE_OUT } from "@/lib/tone-motion";
import { isImeComposing, useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCard } from "@/components/ui/card";
import { ToneCheckbox } from "@/components/ui/checkbox";
import { ToneInput } from "@/components/ui/input";
import { ToneCollapse } from "@/components/ui/presence";

export type ToneApprovalRiskLevel = "low" | "medium" | "high" | "critical";

export interface ToneApprovalParameter {
  key: string;
  value: string;
  editable?: boolean;
  description?: string;
}

export function ToneApprovalCard({
  title,
  scope = [],
  riskLevel,
  parameters = [],
  onParameterChange,
  status = "pending",
  onApprove,
  onApproveAlways,
  onReject,
  allowSessionToggle = false,
  alwaysApproveLabel,
  requireRejectReason = false,
  rejectReasonPlaceholder,
  approveLabel,
  rejectLabel,
  noteValue,
  onNoteChange,
  notePlaceholder,
  submitting = false,
  loading = false,
  decisionSummary,
  locale: localeProp,
  className = "",
}: {
  title: string;
  scope?: ReadonlyArray<string>;
  riskLevel?: ToneApprovalRiskLevel;
  parameters?: ReadonlyArray<ToneApprovalParameter>;
  onParameterChange?: (key: string, value: string) => void;
  status?: "pending" | "approved" | "rejected";
  onApprove?: () => void;
  onApproveAlways?: () => void;
  onReject?: (reason?: string) => void;
  allowSessionToggle?: boolean;
  alwaysApproveLabel?: string;
  requireRejectReason?: boolean;
  rejectReasonPlaceholder?: string;
  approveLabel?: string;
  rejectLabel?: string;
  noteValue?: string;
  onNoteChange?: (value: string) => void;
  notePlaceholder?: string;
  submitting?: boolean;
  /** Alias for `submitting` to match button loading prop ergonomics. */
  loading?: boolean;
  decisionSummary?: string;
  locale?: ToneLocale;
  className?: string;
}) {
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh" || locale === "zh-tw";
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const isSubmitting = submitting || loading;
  const [alwaysSession, setAlwaysSession] = React.useState(false);
  const [rejecting, setRejecting] = React.useState(false);
  const [rejectReason, setRejectReason] = React.useState("");
  const [rejectValidationError, setRejectValidationError] = React.useState(false);
  const rejectInputRef = React.useRef<HTMLInputElement | null>(null);
  const prevStatusRef = React.useRef(status);

  React.useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = status;
    if (status === "pending" && prev !== "pending") {
      setAlwaysSession(false);
      setRejecting(false);
      setRejectReason("");
      setRejectValidationError(false);
    }
  }, [status]);

  React.useEffect(() => {
    if (status === "pending" && rejecting && requireRejectReason) {
      const id = window.requestAnimationFrame(() => rejectInputRef.current?.focus());
      return () => window.cancelAnimationFrame(id);
    }
  }, [status, rejecting, requireRejectReason]);

  const submitRejectReason = () => {
    const trimmed = rejectReason.trim();
    if (requireRejectReason && !trimmed) {
      setRejectValidationError(true);
      rejectInputRef.current?.focus();
      return;
    }
    onReject?.(trimmed || undefined);
    setRejecting(false);
    setRejectReason("");
    setRejectValidationError(false);
  };

  const riskConfig = riskLevel
    ? {
        low: {
          label: isZh ? "低风险" : "Low risk",
          badgeTone: "neutral" as const,
          borderClass: "border-[var(--tone-border-strong)]",
          iconColor: "text-[var(--tone-ink-secondary)]",
          isAlert: false,
        },
        medium: {
          label: isZh ? "中风险" : "Medium risk",
          badgeTone: "warning" as const,
          borderClass: "border-[var(--tone-border-strong)]",
          iconColor: "text-[var(--tone-warning)]",
          isAlert: false,
        },
        high: {
          label: isZh ? "高风险" : "High risk",
          badgeTone: "destructive" as const,
          borderClass: "border-[var(--tone-danger-border)]",
          iconColor: "text-[var(--tone-danger)]",
          isAlert: true,
        },
        critical: {
          label: isZh ? "高危操作" : "Critical",
          badgeTone: "destructive" as const,
          borderClass:
            "border-[var(--tone-danger)] ring-1 ring-[var(--tone-danger-border)] bg-[color-mix(in_srgb,var(--tone-danger-soft)_45%,var(--tone-bg-card))]",
          iconColor: "text-[var(--tone-danger)]",
          isAlert: true,
        },
      }[riskLevel]
    : null;

  const showSessionOption =
    status === "pending" && (allowSessionToggle || Boolean(onApproveAlways));

  const resolvedBorderClass =
    status === "approved" || status === "rejected"
      ? ""
      : riskConfig && riskLevel !== "low"
        ? riskConfig.borderClass
        : "";

  return (
    <ToneCard
      data-slot="tone-approval-card"
      className={toneCn(
        "p-[var(--tone-card-p)] transition-colors duration-[var(--tone-dur-control)]",
        resolvedBorderClass,
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          {riskConfig?.isAlert ? (
            <ShieldAlert
              size={16}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              className={
                status === "rejected"
                  ? "shrink-0 text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-control)]"
                  : `shrink-0 transition-colors duration-[var(--tone-dur-control)] ${riskConfig.iconColor}`
              }
            />
          ) : (
            <ShieldCheck
              size={16}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              className={
                status === "rejected"
                  ? "shrink-0 text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-control)]"
                  : `shrink-0 transition-colors duration-[var(--tone-dur-control)] ${riskConfig?.iconColor ?? "text-[var(--tone-ink-secondary)]"}`
              }
            />
          )}
          <span className="truncate text-[length:var(--tone-text-base)] font-semibold">
            {title}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-2.5">
          {riskConfig && (
            <ToneBadge
              tone={riskConfig.badgeTone}
              icon={
                riskLevel === "low" ? (
                  <ShieldCheck size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                ) : riskLevel === "critical" ? (
                  <ShieldAlert size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                ) : undefined
              }
            >
              {riskConfig.label}
            </ToneBadge>
          )}
          <AnimatePresence mode="wait" initial={false}>
            {status !== "pending" && (
              <motion.span
                key={status}
                initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.94, y: 2 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.94, y: -2 }}
                transition={resolveToneTransition(
                  { duration: TONE_DURATIONS.control, ease: TONE_EASE_OUT },
                  motionMode,
                )}
                className="inline-flex"
              >
                <ToneBadge
                  tone={status === "approved" ? "success" : "neutral"}
                  icon={
                    status === "approved" ? (
                      <Check size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                    ) : (
                      <XCircle size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                    )
                  }
                >
                  {status === "approved"
                    ? isZh
                      ? "已批准"
                      : "Approved"
                    : isZh
                      ? "已拒绝"
                      : "Declined"}
                </ToneBadge>
              </motion.span>
            )}
          </AnimatePresence>
        </div>
      </div>

      {scope.length > 0 && (
        <ul
          style={{ fontFamily: "var(--tone-font-mono)" }}
          className="mt-3 space-y-1 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]"
        >
          {scope.map((line, i) => (
            <li key={i} className="truncate">
              · {line}
            </li>
          ))}
        </ul>
      )}

      {parameters.length > 0 && (
        <div className="mt-3 divide-y divide-[var(--tone-border-subtle)] overflow-hidden rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)]">
          {parameters.map((param) => (
            <div
              key={param.key}
              className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-[length:var(--tone-text-sm)]"
            >
              <div className="min-w-0">
                <span
                  style={{ fontFamily: "var(--tone-font-mono)" }}
                  className="font-medium text-[var(--tone-ink-secondary)]"
                >
                  {param.key}
                </span>
                {param.description && (
                  <span className="ms-1.5 text-[var(--tone-ink-muted)]">{param.description}</span>
                )}
              </div>
              {param.editable && status === "pending" && onParameterChange ? (
                <ToneInput
                  size="sm"
                  type="text"
                  aria-label={param.key}
                  value={param.value}
                  onChange={(e) => onParameterChange(param.key, e.target.value)}
                  wrapperClassName="min-w-[140px] flex-1 sm:max-w-[240px]"
                  style={{ fontFamily: "var(--tone-font-mono)" }}
                  className="text-end"
                />
              ) : (
                <span
                  style={{ fontFamily: "var(--tone-font-mono)" }}
                  className="tone-tabular truncate font-medium text-[var(--tone-ink)]"
                >
                  {param.value}
                </span>
              )}
            </div>
          ))}
        </div>
      )}

      <ToneCollapse open={showSessionOption} unmountOnExit>
        <div className="pt-3.5">
          <ToneCheckbox
            checked={alwaysSession}
            onCheckedChange={setAlwaysSession}
            label={
              alwaysApproveLabel ??
              (isZh ? "本次会话内始终允许同类操作" : "Always allow for this session")
            }
          />
        </div>
      </ToneCollapse>

      <ToneCollapse open={status === "pending" && rejecting && requireRejectReason} unmountOnExit>
        <div className="pt-3">
          <div className="flex flex-col gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-2.5 sm:flex-row sm:items-center">
            <ToneInput
              ref={rejectInputRef}
              size="sm"
              type="text"
              aria-label={isZh ? "暂缓或拒绝原因" : "Reason for declining"}
              aria-invalid={rejectValidationError || undefined}
              value={rejectReason}
              onChange={(e) => {
                setRejectReason(e.target.value);
                if (rejectValidationError && e.target.value.trim()) {
                  setRejectValidationError(false);
                }
              }}
              onKeyDown={(e) => {
                if (isImeComposing(e)) return;
                if (e.key === "Enter") {
                  e.preventDefault();
                  submitRejectReason();
                } else if (e.key === "Escape") {
                  setRejecting(false);
                  setRejectValidationError(false);
                }
              }}
              placeholder={
                rejectReasonPlaceholder ??
                (isZh ? "请说明暂缓或修改建议（必填）..." : "Reason or guidance (required)...")
              }
              wrapperClassName="min-w-0 flex-1"
            />
            <div className="flex shrink-0 items-center justify-end gap-1.5">
              <ToneButton
                variant="ghost"
                size="sm"
                onClick={() => {
                  setRejecting(false);
                  setRejectReason("");
                  setRejectValidationError(false);
                }}
              >
                {isZh ? "取消" : "Cancel"}
              </ToneButton>
              <ToneButton
                variant="destructive"
                size="sm"
                disabled={!rejectReason.trim()}
                onClick={submitRejectReason}
              >
                {isZh ? "确认暂缓" : "Confirm"}
              </ToneButton>
            </div>
          </div>
          {rejectValidationError && (
            <p
              role="alert"
              className="mt-1.5 text-[length:var(--tone-text-sm)] text-[var(--tone-danger-ink)]"
            >
              {isZh ? "请填写暂缓原因后再提交" : "Please enter a reason before declining."}
            </p>
          )}
        </div>
      </ToneCollapse>

      <ToneCollapse open={status === "pending" && !rejecting} unmountOnExit>
        <div className="space-y-3 pt-3.5">
          {onNoteChange && (
            <ToneInput
              size="sm"
              type="text"
              value={noteValue ?? ""}
              disabled={isSubmitting}
              onChange={(e) => onNoteChange(e.target.value)}
              placeholder={
                notePlaceholder ??
                (isZh ? "填写审批意见（可选）…" : "Add a decision note (optional)…")
              }
              aria-label={notePlaceholder ?? (isZh ? "审批意见" : "Decision note")}
            />
          )}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <ToneButton
              variant="secondary"
              size="sm"
              disabled={isSubmitting}
              onClick={() => {
                if (requireRejectReason) {
                  setRejecting(true);
                } else {
                  onReject?.(noteValue?.trim() || undefined);
                }
              }}
            >
              <span>{rejectLabel ?? (isZh ? "暂缓" : "Decline")}</span>
            </ToneButton>
            <ToneButton
              variant={riskLevel === "critical" ? "destructive" : "primary"}
              size="sm"
              loading={isSubmitting}
              disabled={isSubmitting}
              onClick={() => {
                if (alwaysSession && onApproveAlways) onApproveAlways();
                else onApprove?.();
              }}
            >
              <Check size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              <span>{approveLabel ?? (isZh ? "允许执行" : "Approve")}</span>
            </ToneButton>
          </div>
        </div>
      </ToneCollapse>

      {decisionSummary && status !== "pending" && (
        <p className="tn-prose-cjk pt-2 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]">
          {decisionSummary}
        </p>
      )}
    </ToneCard>
  );
}

"use client";
/* @tone-ui-primitive */

import {
  AlertTriangle,
  Check,
  Clock,
  Copy,
  FileQuestion,
  Inbox,
  ShieldAlert,
  WifiOff,
} from "lucide-react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import {
  ToneEmptyIllustration,
  type ToneEmptyIllustrationVariant,
} from "@/components/ui/empty-state";
import { isToneZhLocale, type ToneLocale } from "@/lib/tone-format";
import { TONE_ICON_STROKE } from "@/components/ui/icon-constants";
import { useToneLocale } from "@/lib/tone-runtime";
import { ToneButton } from "@/components/ui/button";

export type ToneStatusKind = "empty" | "404" | "403" | "500" | "offline" | "rate-limited";

export interface ToneStatusViewProps extends React.HTMLAttributes<HTMLDivElement> {
  status: ToneStatusKind;
  title?: string;
  description?: string;
  code?: string;
  traceId?: string;
  /** Override the architectural SVG illustration, or pass `false` to show the compact icon glyph. */
  illustration?: ToneEmptyIllustrationVariant | false;
  primaryAction?: { label: string; onClick: () => void; icon?: React.ReactNode };
  secondaryAction?: { label: string; onClick: () => void };
  compact?: boolean;
  locale?: ToneLocale;
  className?: string;
}

const STATUS_META: Record<
  ToneStatusKind,
  {
    code: string;
    illustration: ToneEmptyIllustrationVariant;
    titleZh: string;
    titleEn: string;
    descZh: string;
    descEn: string;
    icon: React.ComponentType<{
      size?: number;
      strokeWidth?: number;
      absoluteStrokeWidth?: boolean;
    }>;
  }
> = {
  empty: {
    code: "EMPTY",
    illustration: "empty",
    titleZh: "暂无记录",
    titleEn: "No records yet",
    descZh: "创建第一条条目或调整筛选条件以查看内容。",
    descEn: "Create your first item or adjust filters to see results.",
    icon: Inbox,
  },
  "404": {
    code: "404",
    illustration: "not-found",
    titleZh: "页面不存在或已被移除",
    titleEn: "Resource not found",
    descZh: "请核对访问路径，或返回工作区首页继续。",
    descEn: "Verify the path or return to your workspace overview.",
    icon: FileQuestion,
  },
  "403": {
    code: "403",
    illustration: "forbidden",
    titleZh: "无权访问该资源",
    titleEn: "Access restricted",
    descZh: "当前账号缺少所需工作区权限，请联系管理员授权。",
    descEn: "Your role does not include access to this resource.",
    icon: ShieldAlert,
  },
  "500": {
    code: "500",
    illustration: "error",
    titleZh: "服务响应异常",
    titleEn: "Internal service error",
    descZh: "请求未能正常完成，可携带 Trace ID 重试或排查日志。",
    descEn: "Something went wrong on our side. Retry or share the Trace ID.",
    icon: AlertTriangle,
  },
  offline: {
    code: "OFFLINE",
    illustration: "offline",
    titleZh: "网络连接已断开",
    titleEn: "You are offline",
    descZh: "检查本地网络或代理配置，连接恢复后将自动同步。",
    descEn: "Check your connection. Local edits will sync once back online.",
    icon: WifiOff,
  },
  "rate-limited": {
    code: "429",
    illustration: "rate-limited",
    titleZh: "请求频率已达上限",
    titleEn: "Rate limit exceeded",
    descZh: "请稍候数秒后重试，或升级工作区并发配额。",
    descEn: "Wait a moment before retrying or review your workspace quota.",
    icon: Clock,
  },
};

export const ToneStatusView = React.forwardRef<HTMLDivElement, ToneStatusViewProps>(
  function ToneStatusView(
    {
      status,
      title,
      description,
      code,
      traceId,
      illustration,
      primaryAction,
      secondaryAction,
      compact = false,
      locale: localeProp,
      role: roleProp,
      style,
      className = "",
      ...rest
    },
    ref,
  ) {
    const isZh = isToneZhLocale(useToneLocale(localeProp));
    const [copiedTrace, setCopiedTrace] = React.useState(false);
    const copyTimerRef = React.useRef<number | null>(null);
    const meta = STATUS_META[status];
    const IconComp = meta.icon;
    const resolvedIllustration: ToneEmptyIllustrationVariant | null =
      illustration === false ? null : (illustration ?? (compact ? null : meta.illustration));

    React.useEffect(
      () => () => {
        if (copyTimerRef.current !== null && typeof window !== "undefined") {
          window.clearTimeout(copyTimerRef.current);
        }
      },
      [],
    );

    const displayTitle = title ?? (isZh ? meta.titleZh : meta.titleEn);
    const displayDesc = description ?? (isZh ? meta.descZh : meta.descEn);
    const displayCode = code ?? (status === "empty" ? undefined : meta.code);

    const resolvedRole =
      roleProp ??
      (status === "500" || status === "403" || status === "offline" || status === "rate-limited"
        ? "alert"
        : status === "404"
          ? "region"
          : "status");

    const copyTrace = async () => {
      if (!traceId) return;
      let ok = false;
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        try {
          await navigator.clipboard.writeText(traceId);
          ok = true;
        } catch {
          ok = false;
        }
      }
      if (!ok && typeof document !== "undefined") {
        try {
          const ta = document.createElement("textarea");
          ta.value = traceId;
          ta.setAttribute("readonly", "");
          ta.style.position = "fixed";
          ta.style.top = "-9999px";
          ta.style.opacity = "0";
          document.body.appendChild(ta);
          ta.select();
          ok = document.execCommand("copy");
          ta.remove();
        } catch {
          ok = false;
        }
      }
      if (!ok) return;
      setCopiedTrace(true);
      if (typeof window !== "undefined") {
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null;
          setCopiedTrace(false);
        }, 1500);
      }
    };

    return (
      <div
        ref={ref}
        role={resolvedRole}
        aria-label={resolvedRole === "region" ? displayTitle : undefined}
        data-slot="status-view"
        data-status={status}
        style={{ fontFamily: "var(--tone-font-sans)", ...style }}
        className={toneCn(
          "tone-empty-well flex flex-col items-center justify-center text-center",
          compact ? "px-4 py-6" : "px-6 py-10",
          className,
        )}
        {...rest}
      >
        {resolvedIllustration ? (
          <div className="mb-3">
            <ToneEmptyIllustration variant={resolvedIllustration} />
          </div>
        ) : (
          <div className="mb-2.5 flex h-9 w-9 shrink-0 items-center justify-center text-[var(--tone-ink-secondary)]">
            <IconComp size={22} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </div>
        )}

        {displayCode && (
          <span
            style={{ fontFamily: "var(--tone-font-mono)", fontSize: "var(--tone-text-sm)" }}
            className="tone-tabular mb-1 font-medium text-[var(--tone-ink-muted)]"
          >
            {displayCode}
          </span>
        )}

        <h3 className="text-[length:var(--tone-text-base)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
          {displayTitle}
        </h3>

        {displayDesc && (
          <p className="tone-wrap-phrase mt-1.5 max-w-sm text-[length:var(--tone-text-caption)] leading-relaxed text-[var(--tone-ink-muted)]">
            {displayDesc}
          </p>
        )}

        {traceId && (
          <ToneButton
            variant="secondary"
            size="xs"
            onClick={copyTrace}
            className="tone-touch-target mt-3 max-w-[min(100%,320px)]"
            style={{ fontFamily: "var(--tone-font-mono)" }}
            title={isZh ? `点击复制 Trace ID：${traceId}` : `Click to copy Trace ID: ${traceId}`}
          >
            <span className="shrink-0 text-[var(--tone-ink-muted)]">trace:</span>
            <span className="tone-tabular min-w-0 truncate">{traceId}</span>
            {copiedTrace ? (
              <Check
                size={12}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
                className="shrink-0 text-[var(--tone-success)]"
              />
            ) : (
              <Copy
                size={12}
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
                aria-hidden="true"
                className="shrink-0 text-[var(--tone-ink-muted)]"
              />
            )}
          </ToneButton>
        )}

        {(primaryAction || secondaryAction) && (
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            {secondaryAction && (
              <ToneButton variant="secondary" size="sm" onClick={secondaryAction.onClick}>
                {secondaryAction.label}
              </ToneButton>
            )}
            {primaryAction && (
              <ToneButton variant="primary" size="sm" onClick={primaryAction.onClick}>
                {primaryAction.icon}
                <span>{primaryAction.label}</span>
              </ToneButton>
            )}
          </div>
        )}
      </div>
    );
  },
);

ToneStatusView.displayName = "ToneStatusView";

export const StatusView = ToneStatusView;
export type StatusKind = ToneStatusKind;
export type StatusViewProps = ToneStatusViewProps;

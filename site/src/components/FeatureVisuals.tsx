import type { Locale } from "../content";
import { ExtensionIcon } from "./ExtensionIcon";
import { FdbaseMark } from "./FdbaseMark";

/**
 * Visual 1: Scattered company tools & docs cleanly flowing into FDBase.
 */
export function DataUnifyVisual() {
  return (
    <div
      aria-hidden="true"
      className="relative flex h-[176px] w-full items-center justify-center overflow-hidden border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-5 select-none"
    >
      <svg
        viewBox="0 0 320 140"
        fill="none"
        className="pointer-events-none absolute inset-0 h-full w-full"
        preserveAspectRatio="xMidYMid meet"
      >
        <path
          d="M84 36 C132 36, 134 70, 176 70"
          stroke="var(--tone-border-strong)"
          strokeWidth="1.5"
          strokeDasharray="3 3"
        />
        <path
          d="M84 70 C128 70, 138 70, 176 70"
          stroke="var(--tone-border-strong)"
          strokeWidth="1.5"
        />
        <path
          d="M84 104 C132 104, 134 70, 176 70"
          stroke="var(--tone-border-strong)"
          strokeWidth="1.5"
          strokeDasharray="3 3"
        />
        <path
          d="M220 70 L256 70"
          stroke="var(--tone-accent)"
          strokeWidth="1.75"
          strokeLinecap="round"
        />
        <circle cx="256" cy="70" r="3" fill="var(--tone-accent)" />
      </svg>

      <div className="relative z-10 flex w-full max-w-[280px] items-center justify-between">
        {/* Left: Everyday sources */}
        <div className="flex flex-col gap-2.5">
          <ExtensionIcon slug="kb-wiki-ops" species="template" size="sm" />
          <ExtensionIcon slug="crm-pipeline" species="template" size="sm" />
          <ExtensionIcon slug="finance-approval" species="template" size="sm" />
        </div>

        {/* Center: FDBase hub */}
        <div className="flex h-12 w-12 items-center justify-center rounded-[13px] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] shadow-[var(--tone-shadow-card)]">
          <FdbaseMark size={26} />
        </div>

        {/* Right: Grounded answer card */}
        <div className="w-[74px] rounded-[10px] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-2.5 shadow-[var(--tone-shadow-xs)]">
          <div className="flex items-center gap-1.5">
            <span className="h-2 w-2 rounded-full bg-[var(--tone-success)]" />
            <span className="h-1.5 w-8 rounded-full bg-[var(--tone-ink)]" />
          </div>
          <div className="mt-2.5 space-y-1.5">
            <span className="block h-1.5 w-full rounded-full bg-[var(--tone-border-strong)]" />
            <span className="block h-1.5 w-4/5 rounded-full bg-[var(--tone-border)]" />
            <span className="block h-1.5 w-3/5 rounded-full bg-[var(--tone-border)]" />
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Visual 2: Mini approval card showing masked sensitive fields + human approve/reject.
 */
export function ApprovalGuardVisual({ locale }: { locale: Locale }) {
  const isZh = locale === "zh";
  return (
    <div
      aria-hidden="true"
      className="relative flex h-[176px] w-full items-center justify-center overflow-hidden border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-5 select-none"
    >
      <div className="w-full max-w-[244px] rounded-[12px] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-3.5 shadow-[var(--tone-shadow-card)]">
        {/* Top change line */}
        <div className="flex items-center justify-between gap-2 text-[12px]">
          <span className="font-medium text-[var(--tone-ink)]">
            {isZh ? "报价折扣调整" : "Quote discount"}
          </span>
          <span className="tone-tabular rounded-[5px] bg-[var(--tone-bg-subtle)] px-1.5 py-0.5 font-mono text-[12px] font-medium text-[var(--tone-ink)]">
            15% → 12%
          </span>
        </div>

        {/* Hidden cost price row */}
        <div className="mt-2.5 flex items-center justify-between rounded-[7px] bg-[var(--tone-bg-subtle)] px-2.5 py-1.5 text-[12px]">
          <span className="text-[var(--tone-ink-muted)]">
            {isZh ? "内部底价" : "Cost price"}
          </span>
          <span className="font-mono text-[12px] tracking-widest text-[var(--tone-ink-faint)]">
            ••••••
          </span>
        </div>

        {/* Human decision buttons */}
        <div className="mt-3 grid grid-cols-2 gap-2 text-center text-[12px] font-medium">
          <span className="rounded-[7px] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] py-1 text-[var(--tone-ink-secondary)]">
            {isZh ? "退回" : "Reject"}
          </span>
          <span className="rounded-[7px] bg-[var(--tone-primary)] py-1 text-[var(--tone-ink-on-primary)]">
            {isZh ? "同意" : "Approve"}
          </span>
        </div>
      </div>
    </div>
  );
}

/**
 * Visual 3: Mini white-label workspace window with brand swatches and ownership lock.
 */
export function BrandOwnVisual({ locale }: { locale: Locale }) {
  const isZh = locale === "zh";
  return (
    <div
      aria-hidden="true"
      className="relative flex h-[176px] w-full items-center justify-center overflow-hidden border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-5 select-none"
    >
      <div className="w-full max-w-[244px] overflow-hidden rounded-[12px] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] shadow-[var(--tone-shadow-card)]">
        {/* Mini title bar */}
        <div className="flex items-center justify-between border-b border-[var(--tone-border-subtle)] px-3 py-2">
          <div className="flex items-center gap-2">
            <span className="inline-flex h-4 w-4 items-center justify-center rounded-[4px] bg-[var(--tone-accent)]">
              <span className="h-1.5 w-1.5 rounded-full bg-[var(--tone-ink-on-accent)]" />
            </span>
            <span className="text-[12px] font-semibold text-[var(--tone-ink)]">
              {isZh ? "你的品牌" : "Your Brand"}
            </span>
          </div>

          <div className="flex items-center gap-1">
            <span className="h-2.5 w-2.5 rounded-full bg-[var(--tone-primary)]" />
            <span className="h-2.5 w-2.5 rounded-full bg-[var(--tone-accent)]" />
            <span className="h-2.5 w-2.5 rounded-full bg-[var(--tone-success)]" />
          </div>
        </div>

        {/* Mini workspace skeleton */}
        <div className="grid grid-cols-[54px_1fr] gap-2.5 p-3">
          <div className="space-y-2 border-r border-[var(--tone-border-subtle)] pr-2.5">
            <span className="block h-2 w-full rounded-full bg-[var(--tone-ink-secondary)]" />
            <span className="block h-2 w-4/5 rounded-full bg-[var(--tone-border-strong)]" />
            <span className="block h-2 w-3/4 rounded-full bg-[var(--tone-border)]" />
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="h-2 w-14 rounded-full bg-[var(--tone-ink-secondary)]" />
              <span className="rounded-[4px] bg-[var(--tone-bg-subtle)] px-1.5 py-0.5 text-[12px] font-medium text-[var(--tone-success)]">
                {isZh ? "私有" : "Private"}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-1.5 pt-0.5">
              <div className="h-9 rounded-[6px] bg-[var(--tone-bg-subtle)]" />
              <div className="h-9 rounded-[6px] bg-[var(--tone-bg-subtle)]" />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

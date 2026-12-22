import { Bot, FolderKanban, ShieldCheck, Table2 } from "lucide-react";

import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { toneCn } from "@/lib/tone-cn";

import { FdbaseMark } from "./FdbaseMark";

/**
 * Commercial editorial brand panel for LoginView (Tone UI v1.3).
 * Pairs bespoke Light Sand & Dark Obsidian 3D architectural hardware monolith artwork
 * with the FDBase Triple-Concentric Dual-Arc vector lockup and concise capability pills.
 */
export function LoginBrandPanel({
  brandName,
  locale,
  macDesktop = false,
  className,
}: {
  brandName: string;
  locale: "zh-CN" | "en";
  macDesktop?: boolean;
  className?: string;
}) {
  const isZh = locale === "zh-CN";
  const pillars = [
    { icon: FolderKanban, label: isZh ? "资料库" : "Vault" },
    { icon: Table2, label: isZh ? "业务表" : "AI Base" },
    { icon: Bot, label: isZh ? "AI 员工" : "Agents" },
  ];

  return (
    <div
      className={toneCn(
        "relative hidden overflow-hidden rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] lg:flex lg:min-h-[468px] lg:flex-col lg:justify-between",
        className,
      )}
    >
      <img
        src="/brand-hero-light.jpg"
        alt=""
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 h-full w-full object-cover object-center select-none dark:hidden"
      />
      <img
        src="/brand-hero-dark.jpg"
        alt=""
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 hidden h-full w-full object-cover object-center select-none dark:block"
      />

      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-gradient-to-b from-[var(--tone-bg-surface)]/55 via-transparent to-[var(--tone-bg-surface)]/75"
      />

      <div
        className={toneCn(
          "relative z-10 flex items-center justify-between px-6 pb-6",
          macDesktop ? "desktop-drag-region pt-10" : "pt-6",
        )}
      >
        <div className="flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)] shadow-[var(--tone-shadow-xs)]">
            <FdbaseMark size={20} />
          </div>
          <span className="text-[length:var(--tone-text-base)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
            {brandName}
          </span>
        </div>
        <span className="tone-glass-floating inline-flex items-center gap-1.5 rounded-[var(--tone-radius-pill)] px-2.5 py-1 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-secondary)]">
          <ShieldCheck className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          FDBase
        </span>
      </div>

      <div className="relative z-10 p-6">
        <div className="flex flex-wrap items-center gap-2">
          {pillars.map(({ icon: Icon, label }) => (
            <span
              key={label}
              className="tone-glass-floating inline-flex items-center gap-1.5 rounded-[var(--tone-radius-pill)] px-3 py-1.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]"
            >
              <Icon
                className="h-3.5 w-3.5 text-[var(--tone-ink-secondary)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              {label}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

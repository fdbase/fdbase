import { Bot, FolderKanban, ShieldCheck, Table2 } from "lucide-react";

import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { toneCn } from "@/lib/tone-cn";

import { FdbaseMark } from "./FdbaseMark";

/**
 * Architectural SVG illustration for each step of the Setup Wizard.
 * Uses pure --tone-* semantic CSS variables for crisp Light (#ffffff) / Dark (#0a0a0b) parity.
 */
export function SetupStepIllustration({
  step,
  className,
}: {
  step: 1 | 2 | 3;
  className?: string;
}) {
  if (step === 1) {
    return (
      <svg
        viewBox="0 0 420 112"
        fill="none"
        aria-hidden="true"
        className={toneCn("h-[104px] w-full", className)}
      >
        <rect
          x="1"
          y="1"
          width="418"
          height="110"
          rx="16"
          fill="var(--tone-bg-surface)"
          stroke="var(--tone-border)"
        />
        <g opacity="0.45" stroke="var(--tone-border)">
          <line x1="84" y1="12" x2="84" y2="100" strokeDasharray="2 4" />
          <line x1="210" y1="12" x2="210" y2="100" strokeDasharray="2 4" />
          <line x1="336" y1="12" x2="336" y2="100" strokeDasharray="2 4" />
          <line x1="20" y1="56" x2="400" y2="56" strokeDasharray="2 4" />
        </g>

        {/* Left module: File Vault */}
        <g>
          <rect
            x="40"
            y="28"
            width="88"
            height="56"
            rx="12"
            fill="var(--tone-bg-subtle)"
            stroke="var(--tone-border-strong)"
          />
          <rect
            x="52"
            y="40"
            width="24"
            height="18"
            rx="4"
            fill="var(--tone-bg-surface)"
            stroke="var(--tone-border-strong)"
          />
          <path
            d="M52 45h10l2.5-3h9.5"
            stroke="var(--tone-ink-secondary)"
            strokeWidth="1.35"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <line
            x1="84"
            y1="45"
            x2="114"
            y2="45"
            stroke="var(--tone-ink-secondary)"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
          <line
            x1="84"
            y1="53"
            x2="106"
            y2="53"
            stroke="var(--tone-border-strong)"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
          <rect x="52" y="66" width="64" height="6" rx="3" fill="var(--tone-bg-muted)" />
        </g>

        {/* Connector Left -> Core */}
        <path
          d="M128 56H172"
          stroke="var(--tone-border-strong)"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
        <circle cx="150" cy="56" r="3" fill="var(--tone-ink)" />

        {/* Center Core: FDBase Triple-Concentric Dual-Arc Monolith */}
        <g>
          <circle cx="210" cy="56" r="40" stroke="var(--tone-border)" strokeDasharray="3 4" />
          <rect
            x="180"
            y="26"
            width="60"
            height="60"
            rx="16"
            fill="var(--tone-bg-surface)"
            stroke="var(--tone-border-strong)"
          />
          <g transform="translate(193 39) scale(0.10625)">
            <g transform="translate(-96 -96)">
              <path
                d="M 106 160 C 106 130.18 130.18 106 160 106 L 352 106 C 381.82 106 406 130.18 406 160 L 406 224 L 352 224 A 128 128 0 0 0 224 352 L 224 406 L 160 406 C 130.18 406 106 381.82 106 352 Z"
                fill="var(--tone-ink)"
              />
              <path
                d="M 268 352 A 84 84 0 0 1 352 268 L 406 268 L 406 352 C 406 381.82 381.82 406 352 406 L 268 406 Z"
                fill="var(--tone-accent-solid)"
              />
            </g>
          </g>
        </g>

        {/* Connector Core -> Right */}
        <path
          d="M248 56H292"
          stroke="var(--tone-border-strong)"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
        <circle cx="270" cy="56" r="3" fill="var(--tone-ink)" />

        {/* Right module: AI Base + Agent */}
        <g>
          <rect
            x="292"
            y="28"
            width="88"
            height="56"
            rx="12"
            fill="var(--tone-bg-subtle)"
            stroke="var(--tone-border-strong)"
          />
          <rect
            x="304"
            y="40"
            width="64"
            height="8"
            rx="3"
            fill="var(--tone-bg-surface)"
            stroke="var(--tone-border)"
          />
          <rect x="304" y="53" width="40" height="7" rx="3" fill="var(--tone-bg-muted)" />
          <rect x="348" y="53" width="20" height="7" rx="3" fill="var(--tone-ink)" opacity="0.82" />
          <rect x="304" y="65" width="52" height="7" rx="3" fill="var(--tone-bg-muted)" />
          <circle cx="364" cy="68.5" r="3.5" fill="var(--tone-success)" />
        </g>
      </svg>
    );
  }

  if (step === 2) {
    return (
      <svg
        viewBox="0 0 420 112"
        fill="none"
        aria-hidden="true"
        className={toneCn("h-[104px] w-full", className)}
      >
        <rect
          x="1"
          y="1"
          width="418"
          height="110"
          rx="16"
          fill="var(--tone-bg-surface)"
          stroke="var(--tone-border)"
        />
        <circle cx="210" cy="56" r="44" stroke="var(--tone-border)" strokeDasharray="3 4" />
        <circle cx="210" cy="56" r="31" stroke="var(--tone-border-strong)" opacity="0.7" />
        <path d="M54 56H158" stroke="var(--tone-border)" strokeWidth="1.5" strokeLinecap="round" />
        <path d="M262 56H366" stroke="var(--tone-border)" strokeWidth="1.5" strokeLinecap="round" />

        <rect
          x="54"
          y="44"
          width="68"
          height="24"
          rx="12"
          fill="var(--tone-bg-subtle)"
          stroke="var(--tone-border-strong)"
        />
        <circle cx="70" cy="56" r="3" fill="var(--tone-ink)" />
        <circle cx="82" cy="56" r="3" fill="var(--tone-ink)" />
        <circle cx="94" cy="56" r="3" fill="var(--tone-ink)" />
        <circle cx="106" cy="56" r="3" fill="var(--tone-ink-muted)" />

        <path
          d="M210 27L233 36V54.5C233 68.5 223.2 80.3 210 85C196.8 80.3 187 68.5 187 54.5V36L210 27Z"
          fill="var(--tone-primary)"
          stroke="var(--tone-border-strong)"
          strokeWidth="1.5"
        />
        <circle cx="210" cy="52" r="5" stroke="var(--tone-ink-on-primary)" strokeWidth="1.8" />
        <path
          d="M210 57V65"
          stroke="var(--tone-ink-on-primary)"
          strokeWidth="1.8"
          strokeLinecap="round"
        />

        <rect
          x="298"
          y="44"
          width="68"
          height="24"
          rx="12"
          fill="var(--tone-bg-subtle)"
          stroke="var(--tone-border-strong)"
        />
        <circle
          cx="314"
          cy="56"
          r="5"
          fill="var(--tone-success-soft)"
          stroke="var(--tone-success)"
          strokeWidth="1.3"
        />
        <path
          d="M311.5 56L313.3 57.8L316.8 54.2"
          stroke="var(--tone-success)"
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <line
          x1="326"
          y1="56"
          x2="352"
          y2="56"
          stroke="var(--tone-ink-secondary)"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  return (
    <svg
      viewBox="0 0 420 112"
      fill="none"
      aria-hidden="true"
      className={toneCn("h-[104px] w-full", className)}
    >
      <rect
        x="1"
        y="1"
        width="418"
        height="110"
        rx="16"
        fill="var(--tone-bg-surface)"
        stroke="var(--tone-border)"
      />
      <path d="M116 32C154 32 158 56 184 56" stroke="var(--tone-border-strong)" strokeWidth="1.5" />
      <path d="M116 56H184" stroke="var(--tone-ink)" strokeWidth="1.5" />
      <path d="M116 80C154 80 158 56 184 56" stroke="var(--tone-border-strong)" strokeWidth="1.5" />
      <path d="M236 56H304" stroke="var(--tone-ink)" strokeWidth="1.6" strokeLinecap="round" />

      <rect
        x="44"
        y="21"
        width="72"
        height="22"
        rx="11"
        fill="var(--tone-bg-subtle)"
        stroke="var(--tone-border-strong)"
      />
      <circle cx="58" cy="32" r="3" fill="var(--tone-ink-secondary)" />
      <line
        x1="68"
        y1="32"
        x2="102"
        y2="32"
        stroke="var(--tone-ink-muted)"
        strokeWidth="1.8"
        strokeLinecap="round"
      />

      <rect
        x="44"
        y="45"
        width="72"
        height="22"
        rx="11"
        fill="var(--tone-bg-selected)"
        stroke="var(--tone-ink)"
        strokeWidth="1.2"
      />
      <circle cx="58" cy="56" r="3.2" fill="var(--tone-success)" />
      <line
        x1="68"
        y1="56"
        x2="102"
        y2="56"
        stroke="var(--tone-ink)"
        strokeWidth="1.8"
        strokeLinecap="round"
      />

      <rect
        x="44"
        y="69"
        width="72"
        height="22"
        rx="11"
        fill="var(--tone-bg-subtle)"
        stroke="var(--tone-border-strong)"
      />
      <circle cx="58" cy="80" r="3" fill="var(--tone-ink-muted)" />
      <line
        x1="68"
        y1="80"
        x2="96"
        y2="80"
        stroke="var(--tone-border-strong)"
        strokeWidth="1.8"
        strokeLinecap="round"
      />

      <circle cx="210" cy="56" r="34" stroke="var(--tone-border)" strokeDasharray="3 4" />
      <rect x="184" y="30" width="52" height="52" rx="14" fill="var(--tone-primary)" />
      <path
        d="M210 42L213.8 52.2L224 56L213.8 59.8L210 70L206.2 59.8L196 56L206.2 52.2L210 42Z"
        fill="var(--tone-ink-on-primary)"
      />

      <rect
        x="304"
        y="30"
        width="72"
        height="52"
        rx="12"
        fill="var(--tone-bg-subtle)"
        stroke="var(--tone-border-strong)"
      />
      <rect x="316" y="42" width="32" height="6" rx="3" fill="var(--tone-ink)" opacity="0.85" />
      <rect x="316" y="53" width="48" height="5" rx="2.5" fill="var(--tone-border-strong)" />
      <rect x="316" y="63" width="38" height="5" rx="2.5" fill="var(--tone-border-strong)" />
    </svg>
  );
}

/**
 * Commercial editorial brand panel for LoginView.
 * Pairs our bespoke Tone UI v1.1 3D architectural hardware monolith artwork (Light Sand & Dark Obsidian)
 * with the FDBase Triple-Concentric Dual-Arc vector lockup and concise capability icon pills.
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
      {/* Bespoke Tone UI v1.1 Light Sand & Dark Obsidian 3D Hardware Monolith Artwork */}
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

      {/* Delicate edge scrims for guaranteed AAA legibility */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 bg-gradient-to-b from-[var(--tone-bg-surface)]/55 via-transparent to-[var(--tone-bg-surface)]/75"
      />

      {/* Top brand lockup */}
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

      {/* Bottom concise capability icon pills */}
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

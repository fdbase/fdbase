import * as React from "react";

import {
  type FileIconKind,
  type FileIconStatus,
  type FolderIconVariant,
  type ResolvedFileKind,
  resolveFileKind,
} from "@/components/spaces/file-kind";
import { toneCn } from "@/lib/tone-cn";

export {
  resolveFileKind,
  type FileIconKind,
  type FileIconStatus,
  type FolderIconVariant,
  type ResolvedFileKind,
};

export interface FileTypeIconProps extends Omit<React.SVGAttributes<SVGSVGElement>, "children"> {
  fileName?: string;
  mimeType?: string;
  kind?: FileIconKind;
  isDir?: boolean;
  folderVariant?: FolderIconVariant;
  size?: "sm" | "md" | "lg" | number;
  status?: FileIconStatus | null;
  showIndexedBadge?: boolean;
  label?: string;
}

const SIZE_MAP = {
  sm: 16,
  md: 20,
  lg: 36,
} as const;

function resolvePixelSize(size: FileTypeIconProps["size"]): number {
  if (typeof size === "number" && Number.isFinite(size) && size > 0) return size;
  if (size && size in SIZE_MAP) return SIZE_MAP[size as keyof typeof SIZE_MAP];
  return 16;
}

function renderStatusBadge(
  status: FileIconStatus | null | undefined,
  showIndexedBadge: boolean,
  isLarge: boolean,
) {
  if (!status) return null;
  if (status === "indexed" && !showIndexedBadge) return null;

  const cx = isLarge ? 32.5 : 15.75;
  const cy = isLarge ? 32.5 : 15.75;
  const r = isLarge ? 5.75 : 3.25;
  const ringSw = isLarge ? 2.2 : 1.5;

  if (status === "pending" || status === "queued" || status === "parsing") {
    const arcR = isLarge ? 3.5 : 2;
    return (
      <g data-slot="file-status-badge" data-status={status}>
        <circle
          cx={cx}
          cy={cy}
          r={r}
          fill="var(--tone-bg-surface)"
          stroke="var(--tone-bg-surface)"
          strokeWidth={ringSw}
        />
        <g
          className="motion-safe:animate-spin"
          style={{ transformBox: "fill-box", transformOrigin: "center" }}
        >
          <circle
            cx={cx}
            cy={cy}
            r={arcR}
            fill="none"
            stroke="var(--tone-border-strong)"
            strokeWidth={isLarge ? 1.5 : 1.15}
            opacity={0.35}
          />
          <path
            d={`M ${cx} ${cy - arcR} A ${arcR} ${arcR} 0 1 1 ${cx - arcR} ${cy}`}
            fill="none"
            stroke="var(--tone-accent)"
            strokeWidth={isLarge ? 1.65 : 1.25}
            strokeLinecap="round"
          />
        </g>
      </g>
    );
  }

  if (status === "indexed") {
    return (
      <g data-slot="file-status-badge" data-status="indexed">
        <circle
          cx={cx}
          cy={cy}
          r={r}
          fill="var(--tone-success)"
          stroke="var(--tone-bg-surface)"
          strokeWidth={ringSw}
        />
        <path
          d={
            isLarge
              ? `M ${cx - 2.3} ${cy + 0.1} L ${cx - 0.6} ${cy + 1.8} L ${cx + 2.5} ${cy - 1.6}`
              : `M ${cx - 1.3} ${cy + 0.1} L ${cx - 0.3} ${cy + 1.1} L ${cx + 1.4} ${cy - 1}`
          }
          fill="none"
          stroke="var(--tone-bg-surface)"
          strokeWidth={isLarge ? 1.6 : 1.2}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
    );
  }

  if (status === "partial") {
    return (
      <g data-slot="file-status-badge" data-status="partial">
        <circle
          cx={cx}
          cy={cy}
          r={r}
          fill="var(--tone-warning)"
          stroke="var(--tone-bg-surface)"
          strokeWidth={ringSw}
        />
        <path
          d={isLarge ? `M ${cx} ${cy - 2.4} V ${cy + 0.4}` : `M ${cx} ${cy - 1.4} V ${cy + 0.2}`}
          stroke="var(--tone-bg-surface)"
          strokeWidth={isLarge ? 1.6 : 1.2}
          strokeLinecap="round"
        />
        <circle
          cx={cx}
          cy={isLarge ? cy + 2.3 : cy + 1.4}
          r={isLarge ? 0.85 : 0.6}
          fill="var(--tone-bg-surface)"
        />
      </g>
    );
  }

  if (status === "failed") {
    const d = isLarge ? 2 : 1.15;
    return (
      <g data-slot="file-status-badge" data-status="failed">
        <circle
          cx={cx}
          cy={cy}
          r={r}
          fill="var(--tone-danger)"
          stroke="var(--tone-bg-surface)"
          strokeWidth={ringSw}
        />
        <path
          d={`M ${cx - d} ${cy - d} L ${cx + d} ${cy + d} M ${cx + d} ${cy - d} L ${cx - d} ${cy + d}`}
          stroke="var(--tone-bg-surface)"
          strokeWidth={isLarge ? 1.6 : 1.2}
          strokeLinecap="round"
        />
      </g>
    );
  }

  if (status === "locked") {
    return (
      <g data-slot="file-status-badge" data-status="locked">
        <circle
          cx={cx}
          cy={cy}
          r={r}
          fill="var(--tone-bg-subtle)"
          stroke="var(--tone-bg-surface)"
          strokeWidth={ringSw}
        />
        <rect
          x={cx - (isLarge ? 2.3 : 1.35)}
          y={cy - (isLarge ? 0.4 : 0.2)}
          width={isLarge ? 4.6 : 2.7}
          height={isLarge ? 3.4 : 2}
          rx={isLarge ? 0.9 : 0.5}
          fill="none"
          stroke="var(--tone-ink-secondary)"
          strokeWidth={isLarge ? 1.25 : 0.95}
        />
        <path
          d={
            isLarge
              ? `M ${cx - 1.4} ${cy - 0.4} V ${cy - 1.8} a 1.4 1.4 0 0 1 2.8 0 V ${cy - 0.4}`
              : `M ${cx - 0.85} ${cy - 0.2} V ${cy - 1.1} a 0.85 0.85 0 0 1 1.7 0 V ${cy - 0.2}`
          }
          fill="none"
          stroke="var(--tone-ink-secondary)"
          strokeWidth={isLarge ? 1.2 : 0.9}
        />
      </g>
    );
  }

  if (status === "cloud-uncached") {
    return (
      <g data-slot="file-status-badge" data-status="cloud-uncached">
        <circle
          cx={cx}
          cy={cy}
          r={r}
          fill="var(--tone-bg-surface)"
          stroke="var(--tone-accent-ink)"
          strokeWidth={isLarge ? 1.35 : 1}
        />
        <path
          d={
            isLarge
              ? `M ${cx} ${cy - 2.3} V ${cy + 1.8} M ${cx - 1.8} ${cy + 0.2} L ${cx} ${cy + 2.1} L ${cx + 1.8} ${cy + 0.2}`
              : `M ${cx} ${cy - 1.3} V ${cy + 1.1} M ${cx - 1.1} ${cy + 0.1} L ${cx} ${cy + 1.25} L ${cx + 1.1} ${cy + 0.1}`
          }
          fill="none"
          stroke="var(--tone-accent-ink)"
          strokeWidth={isLarge ? 1.4 : 1.05}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </g>
    );
  }

  return null;
}

function renderFolderSm(variant: FolderIconVariant) {
  const isOpen = variant === "open";
  const isEmpty = variant === "empty";
  return (
    <>
      {/* Backplate with horizontal ear */}
      <path
        d="M2.25 4.75a1.5 1.5 0 0 1 1.5-1.5h3.55c.44 0 .86.19 1.15.52l.95 1.08h6.85a1.5 1.5 0 0 1 1.5 1.5v8.65a1.5 1.5 0 0 1-1.5 1.5H3.75a1.5 1.5 0 0 1-1.5-1.5V4.75Z"
        fill="var(--tone-bg-subtle)"
        stroke="var(--tone-border-strong)"
        strokeWidth={1.25}
        strokeLinejoin="round"
      />
      {variant === "pinned" && (
        <path
          d="M3.6 3.25h3.6"
          stroke="var(--tone-accent)"
          strokeWidth={1.65}
          strokeLinecap="round"
        />
      )}
      {isOpen ? (
        <>
          <path
            d="M4.5 6.4h11v1.7h-11z"
            fill="var(--tone-bg-surface)"
            stroke="var(--tone-border)"
            strokeWidth={0.9}
          />
          <path
            d="M2.25 8.15h15.5l-1.15 7.2a1.4 1.4 0 0 1-1.38 1.15H4.78a1.4 1.4 0 0 1-1.38-1.15L2.25 8.15Z"
            fill="var(--tone-bg-surface)"
            stroke="var(--tone-border-strong)"
            strokeWidth={1.25}
            strokeLinejoin="round"
          />
        </>
      ) : (
        <path
          d="M2.25 7.25h15.5v7.75a1.5 1.5 0 0 1-1.5 1.5H3.75a1.5 1.5 0 0 1-1.5-1.5V7.25Z"
          fill="var(--tone-bg-surface)"
          stroke="var(--tone-border-strong)"
          strokeWidth={1.25}
          strokeLinejoin="round"
        />
      )}
      {isEmpty && (
        <rect
          x="5.5"
          y="9.75"
          width="9"
          height="4.25"
          rx="1"
          fill="none"
          stroke="var(--tone-border-strong)"
          strokeWidth={1}
          strokeDasharray="2 1.75"
          opacity={0.7}
        />
      )}
      {variant === "git" && (
        <g stroke="var(--tone-info-ink)" strokeWidth={1.25} strokeLinecap="round" fill="none">
          <circle cx="7.75" cy="10.2" r="1" />
          <circle cx="7.75" cy="13.9" r="1" />
          <circle cx="12.25" cy="10.8" r="1" />
          <path d="M7.75 11.2v1.7M8.75 13.3c1.6-.2 2.9-.7 3.25-1.6" />
        </g>
      )}
      {variant === "cloud" && (
        <path
          d="M7.2 13.9h5.45a1.65 1.65 0 0 0 .2-3.28 2.45 2.45 0 0 0-4.65-.62 1.8 1.8 0 0 0-1 3.9Z"
          fill="none"
          stroke="var(--tone-accent-ink)"
          strokeWidth={1.2}
          strokeLinejoin="round"
        />
      )}
      {variant === "shared" && (
        <g stroke="var(--tone-ai-ink)" strokeWidth={1.2} fill="none">
          <circle cx="8.6" cy="11.9" r="1.75" />
          <circle cx="11.4" cy="11.9" r="1.75" />
        </g>
      )}
    </>
  );
}

function renderFolderLg(variant: FolderIconVariant) {
  const isOpen = variant === "open";
  const isEmpty = variant === "empty";
  return (
    <>
      <path
        d="M4.5 9.5a3 3 0 0 1 3-3h7.1c.9 0 1.75.4 2.35 1.05l1.9 2.15H32.5a3 3 0 0 1 3 3v17.3a3 3 0 0 1-3 3h-25a3 3 0 0 1-3-3V9.5Z"
        fill="var(--tone-bg-subtle)"
        stroke="var(--tone-border-strong)"
        strokeWidth={1.5}
        strokeLinejoin="round"
      />
      {variant === "pinned" && (
        <path
          d="M7.2 6.5h7.3"
          stroke="var(--tone-accent)"
          strokeWidth={2.4}
          strokeLinecap="round"
        />
      )}
      {isOpen ? (
        <>
          <rect
            x="9"
            y="12.5"
            width="22"
            height="4"
            rx="1"
            fill="var(--tone-bg-surface)"
            stroke="var(--tone-border)"
            strokeWidth={1.2}
          />
          <path
            d="M4.5 16.5h31l-2.3 14.2a2.6 2.6 0 0 1-2.55 2.3H9.35a2.6 2.6 0 0 1-2.55-2.3L4.5 16.5Z"
            fill="var(--tone-bg-surface)"
            stroke="var(--tone-border-strong)"
            strokeWidth={1.5}
            strokeLinejoin="round"
          />
        </>
      ) : (
        <path
          d="M4.5 14.5h31V30a3 3 0 0 1-3 3h-25a3 3 0 0 1-3-3V14.5Z"
          fill="var(--tone-bg-surface)"
          stroke="var(--tone-border-strong)"
          strokeWidth={1.5}
          strokeLinejoin="round"
        />
      )}
      {isEmpty && (
        <rect
          x="11"
          y="19.5"
          width="18"
          height="8.5"
          rx="2"
          fill="none"
          stroke="var(--tone-border-strong)"
          strokeWidth={1.25}
          strokeDasharray="3.5 2.5"
          opacity={0.7}
        />
      )}
      {variant === "git" && (
        <g stroke="var(--tone-info-ink)" strokeWidth={1.6} strokeLinecap="round" fill="none">
          <circle cx="15.5" cy="20.4" r="1.9" />
          <circle cx="15.5" cy="27.8" r="1.9" />
          <circle cx="24.5" cy="21.6" r="1.9" />
          <path d="M15.5 22.3v3.6M17.4 26.8c3.2-.4 5.7-1.4 6.5-3.3" />
        </g>
      )}
      {variant === "cloud" && (
        <path
          d="M14.4 27.8h10.9a3.3 3.3 0 0 0 .4-6.56 4.9 4.9 0 0 0-9.3-1.24 3.6 3.6 0 0 0-2 7.8Z"
          fill="none"
          stroke="var(--tone-accent-ink)"
          strokeWidth={1.6}
          strokeLinejoin="round"
        />
      )}
      {variant === "shared" && (
        <g stroke="var(--tone-ai-ink)" strokeWidth={1.6} fill="none">
          <circle cx="17.2" cy="23.8" r="3.4" />
          <circle cx="22.8" cy="23.8" r="3.4" />
        </g>
      )}
    </>
  );
}

function renderFileGlyphSm(resolved: ResolvedFileKind) {
  const { kind, accentVar, subVariant } = resolved;
  switch (kind) {
    case "pdf":
      return (
        <>
          <path
            d="M6.2 10.2h7.6"
            stroke="var(--tone-border-strong)"
            strokeWidth={1.1}
            strokeLinecap="round"
          />
          <rect x="5.8" y="13.2" width="8.4" height="2" rx="0.8" fill={accentVar} />
        </>
      );
    case "word":
      return (
        <g stroke={accentVar} strokeWidth={1.2} strokeLinecap="round">
          <path d="M6 9.4h7.5" />
          <path d="M6 12h6.2" opacity={0.85} />
          <path d="M6 14.5h4.5" opacity={0.7} />
        </g>
      );
    case "markdown":
      return (
        <g stroke={accentVar} strokeWidth={1.2} strokeLinecap="round">
          <path d="M7.3 9.3 6.6 14.5M10 9.3l-.7 5.2M5.8 10.8h5.3M5.4 13.1h5.3" />
        </g>
      );
    case "spreadsheet":
      return (
        <g stroke={accentVar} strokeWidth={1.1} fill="none">
          <rect x="6" y="9.2" width="7.8" height="5.6" rx="0.8" />
          <path d="M6 12h7.8M9.9 9.2v5.6" />
        </g>
      );
    case "presentation":
      return (
        <g stroke={accentVar} strokeWidth={1.15} fill="none" strokeLinecap="round">
          <rect x="5.9" y="9.2" width="8.2" height="5.4" rx="0.9" />
          <path d="M8.5 13.2v-1.7M11.3 13.2v-2.6" />
        </g>
      );
    case "code":
      return (
        <g
          stroke={accentVar}
          strokeWidth={1.25}
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        >
          <path d="M7.8 9.8 5.8 12l2 2.2" />
          <path d="M12.2 9.8 14.2 12l-2 2.2" />
          <path d="M10.6 9.4 9.4 14.6" />
        </g>
      );
    case "data-config":
      if (subVariant === "sql") {
        return (
          <g stroke={accentVar} strokeWidth={1.15} fill="none">
            <ellipse cx="10" cy="9.7" rx="3.4" ry="1.15" />
            <path d="M6.6 9.7v4.3c0 .65 1.52 1.15 3.4 1.15s3.4-.5 3.4-1.15V9.7" />
            <path d="M6.6 11.9c0 .65 1.52 1.15 3.4 1.15s3.4-.5 3.4-1.15" />
          </g>
        );
      }
      return (
        <g stroke={accentVar} strokeWidth={1.2} strokeLinecap="round" fill="none">
          <path d="M8.2 9.2c-.9 0-1.2.45-1.2 1.15v.55c0 .55-.35.9-.9.9.55 0 .9.35.9.9v.55c0 .7.3 1.15 1.2 1.15" />
          <path d="M11.8 9.2c.9 0 1.2.45 1.2 1.15v.55c0 .55.35.9.9.9-.55 0-.9.35-.9.9v.55c0 .7-.3 1.15-1.2 1.15" />
        </g>
      );
    case "shell":
      return (
        <g
          stroke={accentVar}
          strokeWidth={1.25}
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        >
          <path d="M6.4 9.9 8.8 12 6.4 14.1" />
          <path d="M10.2 14.1h3.2" />
        </g>
      );
    case "image":
      return (
        <g
          stroke={accentVar}
          strokeWidth={1.15}
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        >
          <rect x="5.9" y="9.1" width="8.2" height="5.8" rx="1" />
          <circle cx="8.1" cy="11" r="0.7" fill={accentVar} stroke="none" />
          <path d="M6.4 14.2 9.1 11.8l1.6 1.4 1.3-1.2 1.7 2.2" />
        </g>
      );
    case "audio":
      return (
        <g stroke={accentVar} strokeWidth={1.35} strokeLinecap="round">
          <path d="M7.5 11.1v2.1M10 9.4v5.5M12.5 10.6v3.1" />
        </g>
      );
    case "video":
      return (
        <path
          d="M8.3 9.5 13 12l-4.7 2.5V9.5Z"
          fill={accentVar}
          fillOpacity={0.22}
          stroke={accentVar}
          strokeWidth={1.2}
          strokeLinejoin="round"
        />
      );
    case "archive":
      return (
        <g stroke={accentVar} strokeWidth={1.2} strokeLinecap="round">
          <path d="M10 8.8v6.2" strokeDasharray="1.4 1.4" />
          <path d="M8.3 11.4h3.4" />
        </g>
      );
    case "sqpkg":
      return (
        <g stroke={accentVar} strokeWidth={1.15} strokeLinejoin="round" fill="none">
          <path d="M10 8.9 13.1 10.6v3.3L10 15.6l-3.1-1.7v-3.3L10 8.9Z" />
          <path d="M6.9 10.6 10 12.2l3.1-1.6M10 12.2v3.4" />
        </g>
      );
    default:
      return (
        <path
          d="M6.8 12h6.4"
          stroke="var(--tone-ink-faint)"
          strokeWidth={1.2}
          strokeLinecap="round"
        />
      );
  }
}

function renderFileGlyphLg(resolved: ResolvedFileKind) {
  const { kind, accentVar, subVariant } = resolved;
  switch (kind) {
    case "pdf":
      return (
        <g strokeLinecap="round">
          <path
            d="M11 13.5h11M11 17.5h16M11 21.2h8M21.5 21.2h5.5"
            stroke="var(--tone-border-strong)"
            strokeWidth={1.5}
          />
          <rect x="11" y="13" width="6.5" height="1.5" rx="0.7" fill={accentVar} />
        </g>
      );
    case "word":
      return (
        <g strokeLinecap="round">
          <rect x="11" y="12.5" width="10" height="2.4" rx="1" fill={accentVar} />
          <path d="M11 18h16M11 21.5h14" stroke="var(--tone-border-strong)" strokeWidth={1.5} />
        </g>
      );
    case "markdown":
      return (
        <g strokeLinecap="round">
          <path
            d="M13 12.5 11.8 19.2M16.6 12.5l-1.2 6.7M10.8 14.6h7.2M10.4 17.4h7.2"
            stroke={accentVar}
            strokeWidth={1.6}
          />
          <path
            d="M21 15h6.5M21 18.5h5.5M11 22h15"
            stroke="var(--tone-border-strong)"
            strokeWidth={1.45}
          />
        </g>
      );
    case "spreadsheet":
      return (
        <g fill="none">
          <rect
            x="11"
            y="12.5"
            width="17"
            height="10.5"
            rx="1.5"
            stroke="var(--tone-border-strong)"
            strokeWidth={1.35}
          />
          <path d="M11 15.8h17" stroke={accentVar} strokeWidth={2.2} />
          <path
            d="M11 19.3h17M16.7 12.5v10.5M22.3 12.5v10.5"
            stroke="var(--tone-border-strong)"
            strokeWidth={1.15}
          />
        </g>
      );
    case "presentation":
      return (
        <g fill="none">
          <rect
            x="11"
            y="12.5"
            width="17"
            height="10.5"
            rx="1.6"
            stroke="var(--tone-border-strong)"
            strokeWidth={1.4}
          />
          <rect x="14.2" y="17.8" width="2.4" height="3.2" rx="0.5" fill={accentVar} />
          <rect
            x="18.3"
            y="15.4"
            width="2.4"
            height="5.6"
            rx="0.5"
            fill={accentVar}
            fillOpacity={0.7}
          />
          <rect
            x="22.4"
            y="16.8"
            width="2.4"
            height="4.2"
            rx="0.5"
            fill={accentVar}
            fillOpacity={0.45}
          />
        </g>
      );
    case "code":
      return (
        <g strokeLinecap="round" strokeLinejoin="round" fill="none">
          <path
            d="M14.5 13.5 11.2 17l3.3 3.5M23.5 13.5 26.8 17l-3.3 3.5M20.3 12.8 17.7 21.2"
            stroke={accentVar}
            strokeWidth={1.65}
          />
        </g>
      );
    case "data-config":
      if (subVariant === "sql") {
        return (
          <g stroke={accentVar} strokeWidth={1.5} fill="none">
            <ellipse cx="19.5" cy="14" rx="5.5" ry="2" />
            <path d="M14 14v7.5c0 1.1 2.46 2 5.5 2s5.5-.9 5.5-2V14" />
            <path d="M14 17.8c0 1.1 2.46 2 5.5 2s5.5-.9 5.5-2" />
          </g>
        );
      }
      return (
        <g strokeLinecap="round">
          <path
            d="M12 13.5h5.5M14.5 17.5h11M14.5 21.2h8"
            stroke="var(--tone-border-strong)"
            strokeWidth={1.5}
          />
          <circle cx="12" cy="17.5" r="1.15" fill={accentVar} />
          <circle cx="12" cy="21.2" r="1.15" fill={accentVar} />
        </g>
      );
    case "shell":
      return (
        <g strokeLinecap="round" strokeLinejoin="round" fill="none">
          <path d="M11.5 13.8 15.2 17l-3.7 3.2" stroke={accentVar} strokeWidth={1.7} />
          <path
            d="M17.2 20.2h8.8M17.2 14.6h6.5"
            stroke="var(--tone-border-strong)"
            strokeWidth={1.5}
          />
        </g>
      );
    case "image":
      return (
        <g
          stroke={accentVar}
          strokeWidth={1.45}
          strokeLinecap="round"
          strokeLinejoin="round"
          fill="none"
        >
          <rect x="11" y="12.5" width="17" height="10.5" rx="1.6" />
          <circle cx="15" cy="15.8" r="1.35" fill={accentVar} stroke="none" />
          <path d="M12.2 21.8 17 17.4l3 2.5 2.4-2.2 4.2 4.1" />
        </g>
      );
    case "audio":
      return (
        <g stroke={accentVar} strokeWidth={1.8} strokeLinecap="round">
          <path d="M13 16.4v3.2M16.2 14.4v7.2M19.5 12.6v10.8M22.8 14.8v6.4M26 16.6v2.8" />
        </g>
      );
    case "video":
      return (
        <g stroke={accentVar} strokeWidth={1.45} strokeLinejoin="round" fill="none">
          <circle cx="19.5" cy="17.8" r="5.5" />
          <path d="M18.2 15.3 22.4 17.8l-4.2 2.5v-5Z" fill={accentVar} fillOpacity={0.22} />
        </g>
      );
    case "archive":
      return (
        <g stroke={accentVar} strokeWidth={1.6} strokeLinecap="round">
          <path d="M19.5 11.5v11.5" strokeDasharray="2.4 2.4" />
          <rect x="16.5" y="15.6" width="6" height="3.8" rx="1" fill="var(--tone-bg-surface)" />
        </g>
      );
    case "sqpkg":
      return (
        <g stroke={accentVar} strokeWidth={1.55} strokeLinejoin="round" fill="none">
          <path d="M19.5 12 25 15.1v6.2L19.5 24.4 14 21.3v-6.2L19.5 12Z" />
          <path d="M14 15.1 19.5 18.2 25 15.1M19.5 18.2v6.2" />
        </g>
      );
    default:
      return (
        <path
          d="M12.5 16.5h14M12.5 20.5h9.5"
          stroke="var(--tone-ink-faint)"
          strokeWidth={1.5}
          strokeLinecap="round"
        />
      );
  }
}

export const FileTypeIcon = React.memo(function FileTypeIcon({
  fileName = "",
  mimeType = "",
  kind: explicitKind,
  isDir = false,
  folderVariant,
  size = "sm",
  status = null,
  showIndexedBadge = false,
  label,
  className,
  "aria-hidden": ariaHidden,
  ...svgProps
}: FileTypeIconProps) {
  const px = resolvePixelSize(size);
  const isLarge = px > 24;
  const isFolder = isDir || folderVariant !== undefined;
  const resolvedFolderVariant: FolderIconVariant = folderVariant ?? "closed";
  const resolved = isFolder ? null : resolveFileKind(fileName, mimeType, explicitKind);
  const isUncached = status === "cloud-uncached";

  const viewBox = isLarge ? "0 0 40 40" : "0 0 20 20";

  return (
    <svg
      width={px}
      height={px}
      viewBox={viewBox}
      fill="none"
      aria-label={label}
      role={label ? "img" : undefined}
      aria-hidden={label ? ariaHidden : (ariaHidden ?? true)}
      data-slot="file-type-icon"
      data-file-kind={isFolder ? `folder:${resolvedFolderVariant}` : resolved?.kind}
      data-file-size={isLarge ? "lg" : "sm"}
      className={toneCn("shrink-0 select-none", isUncached && "opacity-75", className)}
      {...svgProps}
    >
      {isFolder ? (
        isLarge ? (
          renderFolderLg(resolvedFolderVariant)
        ) : (
          renderFolderSm(resolvedFolderVariant)
        )
      ) : resolved && resolved.kind === "fdb-table" ? (
        isLarge ? (
          <>
            <rect
              x="5"
              y="6"
              width="30"
              height="28"
              rx="4.5"
              fill="var(--tone-bg-surface)"
              stroke="var(--tone-border-strong)"
              strokeWidth={1.5}
            />
            <path
              d="M5 10.5a4.5 4.5 0 0 1 4.5-4.5h21a4.5 4.5 0 0 1 4.5 4.5v2.5H5v-2.5Z"
              fill={resolved.accentVar}
              fillOpacity={0.2}
            />
            <path
              d="M5 13h30M15.5 13v21M5 20h30M5 27h30"
              stroke="var(--tone-border-strong)"
              strokeWidth={1.25}
            />
            <circle cx="10.25" cy="16.5" r="1.25" fill={resolved.accentVar} />
            <circle cx="10.25" cy="23.5" r="1.25" fill={resolved.accentVar} fillOpacity={0.65} />
            <rect x="7" y="25.5" width="22" height="10" rx="2.5" fill={resolved.accentVar} />
            <g transform="scale(0.5)">
              <text
                x="36"
                y="65.6"
                textAnchor="middle"
                fill="var(--tone-bg-surface)"
                fontSize="14"
                fontWeight="600"
                fontFamily="var(--tone-font-sans)"
              >
                BASE
              </text>
            </g>
          </>
        ) : (
          <>
            <rect
              x="2.5"
              y="3.25"
              width="15"
              height="13.5"
              rx="2.4"
              fill="var(--tone-bg-surface)"
              stroke="var(--tone-border-strong)"
              strokeWidth={1.25}
            />
            <path
              d="M2.5 5.65a2.4 2.4 0 0 1 2.4-2.4h10.2a2.4 2.4 0 0 1 2.4 2.4V7H2.5V5.65Z"
              fill={resolved.accentVar}
              fillOpacity={0.22}
            />
            <path
              d="M2.5 7h15M7.8 7v9.75M2.5 11.8h15"
              stroke="var(--tone-border-strong)"
              strokeWidth={1.1}
            />
            <path
              d="M4.6 5.2h10.8"
              stroke={resolved.accentVar}
              strokeWidth={1.3}
              strokeLinecap="round"
            />
          </>
        )
      ) : resolved ? (
        isLarge ? (
          <>
            {/* 40x40 Vertical Paper Sheet with Dog-Ear Fold */}
            <path
              d="M8.5 3.5h15.5l9.5 9.5v21.5a2.5 2.5 0 0 1-2.5 2.5H8.5A2.5 2.5 0 0 1 6 34.5V6a2.5 2.5 0 0 1 2.5-2.5Z"
              fill="var(--tone-bg-surface)"
              stroke="var(--tone-border-strong)"
              strokeWidth={1.5}
              strokeLinejoin="round"
            />
            <path
              d="M24 3.5 33.5 13h-7.5a2 2 0 0 1-2-2V3.5Z"
              fill={resolved.accentVar}
              fillOpacity={0.2}
              stroke={resolved.accentVar}
              strokeWidth={1.35}
              strokeLinejoin="round"
            />
            {renderFileGlyphLg(resolved)}
            {resolved.badgeLabel && (
              <g data-slot="file-format-pill">
                <rect
                  x="4"
                  y="26"
                  width={resolved.badgeLabel.length >= 4 ? 23.5 : 20}
                  height="10"
                  rx="2.5"
                  fill={resolved.accentVar}
                />
                <g transform="scale(0.5)">
                  <text
                    x={resolved.badgeLabel.length >= 4 ? 31.5 : 28}
                    y="66.6"
                    textAnchor="middle"
                    fill="var(--tone-bg-surface)"
                    fontSize="13.6"
                    fontWeight="600"
                    fontFamily="var(--tone-font-sans)"
                  >
                    {resolved.badgeLabel}
                  </text>
                </g>
              </g>
            )}
          </>
        ) : (
          <>
            {/* 20x20 High-density Vertical Paper Sheet with Dog-Ear Fold */}
            <path
              d="M4.5 1.75h7.25L16.5 6.5v10.25a1.5 1.5 0 0 1-1.5 1.5H4.5a1.5 1.5 0 0 1-1.5-1.5V3.25a1.5 1.5 0 0 1 1.5-1.5Z"
              fill="var(--tone-bg-surface)"
              stroke="var(--tone-border-strong)"
              strokeWidth={1.25}
              strokeLinejoin="round"
            />
            <path
              d="M11.75 1.75 16.5 6.5h-3.5a1.25 1.25 0 0 1-1.25-1.25V1.75Z"
              fill={resolved.accentVar}
              fillOpacity={0.2}
              stroke={resolved.accentVar}
              strokeWidth={1.15}
              strokeLinejoin="round"
            />
            {renderFileGlyphSm(resolved)}
          </>
        )
      ) : null}

      {renderStatusBadge(status, showIndexedBadge, isLarge)}
    </svg>
  );
});

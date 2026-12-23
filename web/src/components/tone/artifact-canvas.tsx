"use client";

/* @tone-ui-primitive */

import { ToneDiffViewer, type ToneDiffHunk } from "@/components/tone/diff-viewer";
import { ToneBadge } from "@/components/ui/badge";
import { ToneCodeBlock, type ToneCodeLanguage } from "@/components/ui/code-block";
import { ToneCopyButton } from "@/components/ui/copy-button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneSegmentedControl } from "@/components/ui/segmented-control";
import { ToneSelect } from "@/components/ui/select";
import { ToneSpinner } from "@/components/ui/spinner";
import { ToneTooltip } from "@/components/ui/tooltip";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale, triggerToneSound } from "@/lib/tone-format";
import {
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_EXIT,
  TONE_EASE_OUT,
  TONE_INSTANT_TRANSITION,
  TONE_REDUCED_TRANSITION,
} from "@/lib/tone-motion";
import { useModalStack } from "@/lib/tone-portal";
import { triggerToneHaptic, useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import {
  Code2,
  Download,
  Eye,
  FileDiff,
  ListTree,
  Maximize2,
  Minimize2,
  Monitor,
  Smartphone,
  X,
} from "lucide-react";
import { AnimatePresence, m as motion } from "motion/react";
import * as React from "react";

export type ToneArtifactViewMode = "preview" | "code" | "diff" | "outline";

export type ToneArtifactViewport = "desktop" | "mobile";

export interface ToneArtifactOutlineItem {
  id: string;
  label: string;
  level?: 1 | 2 | 3;
  meta?: string;
}

export interface ToneArtifactVersion {
  id: string;
  label: string;
  timestamp?: string;
  summary?: string;
  preview?: React.ReactNode;
  code?: string;
  language?: string;
  filename?: string;
  hunks?: ReadonlyArray<ToneDiffHunk>;
  outline?: ReadonlyArray<ToneArtifactOutlineItem>;
}

export interface ToneArtifactCanvasProps {
  title: string;
  typeLabel?: string;
  subtitle?: string;
  versions?: ReadonlyArray<ToneArtifactVersion>;
  activeVersionId?: string;
  defaultVersionId?: string;
  onVersionChange?: (versionId: string) => void;
  viewMode?: ToneArtifactViewMode;
  defaultViewMode?: ToneArtifactViewMode;
  onViewModeChange?: (mode: ToneArtifactViewMode) => void;
  viewport?: ToneArtifactViewport;
  defaultViewport?: ToneArtifactViewport;
  onViewportChange?: (viewport: ToneArtifactViewport) => void;
  preview?: React.ReactNode;
  code?: string;
  language?: string;
  filename?: string;
  hunks?: ReadonlyArray<ToneDiffHunk>;
  outline?: ReadonlyArray<ToneArtifactOutlineItem>;
  onSelectOutline?: (item: ToneArtifactOutlineItem) => void;
  streaming?: boolean;
  fullscreen?: boolean;
  onFullscreenChange?: (fullscreen: boolean) => void;
  onDownload?: (content: string, filename: string) => void;
  onClose?: () => void;
  locale?: ToneLocale;
  className?: string;
}

const TONE_CODE_LANGUAGES = new Set<ToneCodeLanguage>([
  "tsx",
  "ts",
  "jsx",
  "js",
  "css",
  "bash",
  "sh",
  "json",
  "text",
]);

function resolveToneCodeLanguage(lang?: string): ToneCodeLanguage {
  if (!lang) return "text";
  const normalized = lang.toLowerCase();
  if (normalized === "typescript") return "ts";
  if (normalized === "javascript") return "js";
  if (normalized === "shell") return "sh";
  if (TONE_CODE_LANGUAGES.has(normalized as ToneCodeLanguage)) {
    return normalized as ToneCodeLanguage;
  }
  return "text";
}

export function ToneArtifactCanvas({
  title,
  typeLabel,
  subtitle,
  versions,
  activeVersionId: controlledVersionId,
  defaultVersionId,
  onVersionChange,
  viewMode: controlledViewMode,
  defaultViewMode = "preview",
  onViewModeChange,
  viewport: controlledViewport,
  defaultViewport = "desktop",
  onViewportChange,
  preview,
  code,
  language,
  filename,
  hunks,
  outline,
  onSelectOutline,
  streaming = false,
  fullscreen: controlledFullscreen,
  onFullscreenChange,
  onDownload,
  onClose,
  locale: localeProp,
  className = "",
}: ToneArtifactCanvasProps) {
  const activeLocale = useToneLocale(localeProp);
  const isZh = isToneZhLocale(activeLocale);
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";

  const [internalVersionId, setInternalVersionId] = React.useState<string>(
    () => defaultVersionId ?? versions?.[versions.length - 1]?.id ?? "",
  );
  const [internalViewMode, setInternalViewMode] =
    React.useState<ToneArtifactViewMode>(defaultViewMode);
  const [internalViewport, setInternalViewport] =
    React.useState<ToneArtifactViewport>(defaultViewport);
  const [internalFullscreen, setInternalFullscreen] = React.useState(false);

  const activeVersion = React.useMemo<ToneArtifactVersion | null>(() => {
    if (!versions || versions.length === 0) return null;
    const id = controlledVersionId ?? internalVersionId;
    return versions.find((v) => v.id === id) ?? versions[versions.length - 1] ?? null;
  }, [versions, controlledVersionId, internalVersionId]);

  const effectivePreview = activeVersion?.preview ?? preview;
  const effectiveCode = activeVersion?.code ?? code;
  const effectiveLanguage = activeVersion?.language ?? language;
  const effectiveFilename = activeVersion?.filename ?? filename ?? `${title}.txt`;
  const effectiveHunks = activeVersion?.hunks ?? hunks;
  const effectiveOutline = activeVersion?.outline ?? outline;

  const availableModes = React.useMemo<ToneArtifactViewMode[]>(() => {
    const modes: ToneArtifactViewMode[] = [];
    if (effectivePreview !== undefined) modes.push("preview");
    if (effectiveCode !== undefined) modes.push("code");
    if (effectiveHunks && effectiveHunks.length > 0) modes.push("diff");
    if (effectiveOutline && effectiveOutline.length > 0) modes.push("outline");
    return modes.length > 0 ? modes : ["preview", "code"];
  }, [effectivePreview, effectiveCode, effectiveHunks, effectiveOutline]);

  const currentViewMode = controlledViewMode ?? internalViewMode;
  const activeViewMode: ToneArtifactViewMode = availableModes.includes(currentViewMode)
    ? currentViewMode
    : availableModes[0]!;

  const activeViewport = controlledViewport ?? internalViewport;
  const isFullscreen = controlledFullscreen ?? internalFullscreen;

  const setViewMode = (next: ToneArtifactViewMode) => {
    if (controlledViewMode === undefined) setInternalViewMode(next);
    triggerToneHaptic("selection");
    triggerToneSound("tick");
    onViewModeChange?.(next);
  };

  const setViewport = (next: ToneArtifactViewport) => {
    if (controlledViewport === undefined) setInternalViewport(next);
    triggerToneHaptic("selection");
    triggerToneSound("tick");
    onViewportChange?.(next);
  };

  const setVersionId = (next: string) => {
    if (controlledVersionId === undefined) setInternalVersionId(next);
    triggerToneHaptic("selection");
    triggerToneSound("pop");
    onVersionChange?.(next);
  };

  const toggleFullscreen = () => {
    const next = !isFullscreen;
    if (controlledFullscreen === undefined) setInternalFullscreen(next);
    triggerToneHaptic("selection");
    triggerToneSound("tick");
    onFullscreenChange?.(next);
  };

  const handleDownload = () => {
    const contentToSave = effectiveCode ?? "";
    triggerToneHaptic("selection");
    triggerToneSound("confirm");
    if (onDownload) {
      onDownload(contentToSave, effectiveFilename);
      return;
    }
    if (typeof window === "undefined" || !contentToSave) return;
    const blob = new Blob([contentToSave], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = effectiveFilename;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const exitFullscreen = React.useCallback(() => {
    if (controlledFullscreen === undefined) setInternalFullscreen(false);
    onFullscreenChange?.(false);
  }, [controlledFullscreen, onFullscreenChange]);

  useModalStack(isFullscreen, exitFullscreen, "modal");

  const modeOptions = React.useMemo(
    () =>
      availableModes.map((m) => ({
        value: m,
        label:
          m === "preview"
            ? isZh
              ? "预览"
              : "Preview"
            : m === "code"
              ? isZh
                ? "代码"
                : "Code"
              : m === "diff"
                ? "Diff"
                : isZh
                  ? "大纲"
                  : "Outline",
        icon:
          m === "preview" ? (
            <Eye size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          ) : m === "code" ? (
            <Code2 size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          ) : m === "diff" ? (
            <FileDiff size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          ) : (
            <ListTree size={12} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          ),
      })),
    [availableModes, isZh],
  );

  const versionOptions = React.useMemo(
    () =>
      (versions ?? []).map((v) => ({
        value: v.id,
        label: v.timestamp ? `${v.label} · ${v.timestamp}` : v.label,
      })),
    [versions],
  );

  const toolbarContent = (
    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 sm:px-3.5">
      {/* Left: Title + Type Badge + Streaming Indicator */}
      <div className="flex max-w-full min-w-0 items-center gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <h3
              style={{ fontSize: "var(--tone-text-caption)" }}
              className="truncate font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]"
            >
              {title}
            </h3>
            {typeLabel && <ToneBadge tone="neutral">{typeLabel}</ToneBadge>}
            {streaming && (
              <span
                style={{ fontSize: "var(--tone-text-sm)" }}
                className="inline-flex shrink-0 items-center gap-1.5 font-medium text-[var(--tone-ink-secondary)]"
              >
                <ToneSpinner
                  size="sm"
                  role="presentation"
                  aria-hidden="true"
                  className="h-3 w-3 shrink-0"
                />
                <span className="tone-shimmer-text">{isZh ? "生成中" : "Streaming"}</span>
              </span>
            )}
          </div>
          {(subtitle || activeVersion?.summary) && (
            <p
              style={{ fontSize: "var(--tone-text-caption)" }}
              className="mt-0.5 truncate text-[var(--tone-ink-muted)]"
            >
              {activeVersion?.summary ?? subtitle}
            </p>
          )}
        </div>
      </div>

      {/* Right: Version Picker + View Switcher + Viewport + Utility Actions */}
      <div className="flex max-w-full min-w-0 flex-wrap items-center gap-2">
        {versionOptions.length > 0 && activeVersion && (
          <ToneSelect
            size="sm"
            value={activeVersion.id}
            onValueChange={setVersionId}
            options={versionOptions}
            ariaLabel={isZh ? "选择版本" : "Select version"}
            className="w-auto max-w-full min-w-[104px]"
          />
        )}

        <ToneSegmentedControl<ToneArtifactViewMode>
          ariaLabel={isZh ? "画布视图模式" : "Canvas view mode"}
          size="sm"
          value={activeViewMode}
          onChange={setViewMode}
          options={modeOptions}
        />

        {activeViewMode === "preview" && (
          <ToneSegmentedControl<ToneArtifactViewport>
            ariaLabel={isZh ? "视口宽度" : "Viewport width"}
            size="sm"
            value={activeViewport}
            onChange={setViewport}
            locale={localeProp}
            options={[
              {
                value: "desktop",
                label: isZh ? "桌面" : "Desktop",
                icon: <Monitor size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
              },
              {
                value: "mobile",
                label: isZh ? "移动" : "Mobile",
                icon: <Smartphone size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />,
              },
            ]}
          />
        )}

        <div className="flex items-center gap-1 border-s border-[var(--tone-border-subtle)] ps-1.5">
          {effectiveCode && (
            <ToneCopyButton
              value={effectiveCode}
              label={isZh ? "复制" : "Copy"}
              copiedLabel={isZh ? "已复制" : "Copied"}
              variant="ghost"
              size="sm"
            />
          )}

          {(effectiveCode || onDownload) && (
            <ToneTooltip content={isZh ? "下载" : "Download"}>
              <button
                type="button"
                onClick={handleDownload}
                aria-label={isZh ? "下载 Artifact" : "Download artifact"}
                className="tone-focus inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[var(--tone-radius-md)] text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] [@media(hover:none),(pointer:coarse)]:h-11 [@media(hover:none),(pointer:coarse)]:w-11"
              >
                <Download size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </button>
            </ToneTooltip>
          )}

          <ToneTooltip
            content={
              isFullscreen ? (isZh ? "退出全屏" : "Exit fullscreen") : isZh ? "全屏" : "Fullscreen"
            }
          >
            <button
              type="button"
              onClick={toggleFullscreen}
              aria-label={
                isFullscreen
                  ? isZh
                    ? "退出全屏"
                    : "Exit fullscreen"
                  : isZh
                    ? "全屏查看"
                    : "Enter fullscreen"
              }
              className="tone-focus inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[var(--tone-radius-md)] text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] [@media(hover:none),(pointer:coarse)]:h-11 [@media(hover:none),(pointer:coarse)]:w-11"
            >
              {isFullscreen ? (
                <Minimize2 size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              ) : (
                <Maximize2 size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              )}
            </button>
          </ToneTooltip>

          {onClose && (
            <ToneTooltip content={isZh ? "关闭" : "Close"}>
              <button
                type="button"
                onClick={() => {
                  triggerToneSound("tick");
                  onClose();
                }}
                aria-label={isZh ? "关闭画布" : "Close canvas"}
                className="tone-focus inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-[var(--tone-radius-md)] text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] [@media(hover:none),(pointer:coarse)]:h-11 [@media(hover:none),(pointer:coarse)]:w-11"
              >
                <X size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              </button>
            </ToneTooltip>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <div
      data-slot="tone-artifact-canvas"
      data-tone-artifact-canvas="true"
      data-streaming={streaming ? "true" : "false"}
      className={toneCn(
        "tone-card flex flex-col overflow-hidden",
        isFullscreen && "fixed inset-4 z-[var(--tone-z-modal)] shadow-[var(--tone-shadow-lg)]",
        className,
      )}
    >
      {/* Top Toolbar */}
      <div className="border-b border-[var(--tone-border)] bg-[var(--tone-bg-subtle)]">
        {toolbarContent}
      </div>

      {/* Streaming Shimmer Bar */}
      {streaming && (
        <div
          aria-hidden="true"
          className="relative h-[2px] w-full overflow-hidden bg-[var(--tone-accent-soft)]"
        >
          <motion.div
            initial={reduced ? { x: "0%" } : { x: "-100%" }}
            animate={reduced ? { x: "0%" } : { x: "200%" }}
            transition={
              motionMode === "instant"
                ? TONE_INSTANT_TRANSITION
                : reduced
                  ? TONE_REDUCED_TRANSITION
                  : { duration: 1.4, repeat: Number.POSITIVE_INFINITY, ease: "linear" }
            }
            className="h-full w-1/2 bg-[var(--tone-accent)]"
          />
        </div>
      )}

      {/* Canvas Body */}
      <div
        className={toneCn(
          "tone-scrollbar min-h-[260px] flex-1 overflow-auto bg-[var(--tone-bg-recessed)] p-4",
          isFullscreen && "max-h-none",
        )}
      >
        <AnimatePresence mode="wait" initial={false}>
          <motion.div
            key={`${activeVersion?.id ?? "base"}-${activeViewMode}`}
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={
              reduced
                ? {
                    opacity: 0,
                    transition: resolveToneTransition(TONE_REDUCED_TRANSITION, motionMode),
                  }
                : {
                    opacity: 0,
                    y: -4,
                    transition: { duration: TONE_DURATIONS.micro, ease: TONE_EASE_EXIT },
                  }
            }
            transition={resolveToneTransition(
              { duration: TONE_DURATIONS.pageEnter, ease: TONE_EASE_OUT },
              motionMode,
            )}
            className="h-full"
          >
            {activeViewMode === "preview" && (
              <div
                className={toneCn(
                  "mx-auto w-full",
                  activeViewport === "mobile" ? "max-w-[390px]" : "max-w-none",
                )}
              >
                {activeViewport === "mobile" ? (
                  <div className="overflow-hidden rounded-[var(--tone-radius-xl)] border border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] shadow-[var(--tone-shadow-md)]">
                    <div className="flex items-center justify-between border-b border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] px-4 py-2">
                      <span
                        style={{
                          fontFamily: "var(--tone-font-mono)",
                          fontSize: "var(--tone-text-sm)",
                        }}
                        className="tone-tabular text-[var(--tone-ink-muted)]"
                      >
                        390px
                      </span>
                      <span
                        aria-hidden="true"
                        className="h-1.5 w-14 rounded-[var(--tone-radius-pill)] bg-[var(--tone-border-strong)]"
                      />
                      <span
                        style={{
                          fontFamily: "var(--tone-font-mono)",
                          fontSize: "var(--tone-text-sm)",
                        }}
                        className="text-[var(--tone-ink-muted)]"
                      >
                        iOS
                      </span>
                    </div>
                    <div className="p-4">
                      {effectivePreview ?? (
                        <p
                          style={{ fontSize: "var(--tone-text-caption)" }}
                          className="py-8 text-center text-[var(--tone-ink-muted)]"
                        >
                          {isZh ? "暂无可预览内容" : "No preview content available"}
                        </p>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-4 shadow-[var(--tone-shadow-xs)]">
                    {effectivePreview ?? (
                      <p
                        style={{ fontSize: "var(--tone-text-caption)" }}
                        className="py-8 text-center text-[var(--tone-ink-muted)]"
                      >
                        {isZh ? "暂无可预览内容" : "No preview content available"}
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}

            {activeViewMode === "code" && (
              <ToneCodeBlock
                title={effectiveFilename}
                code={effectiveCode ?? ""}
                language={resolveToneCodeLanguage(effectiveLanguage)}
                showLineNumbers
                locale={localeProp}
              />
            )}

            {activeViewMode === "diff" && effectiveHunks && effectiveHunks.length > 0 && (
              <ToneDiffViewer
                filename={effectiveFilename}
                language={effectiveLanguage}
                hunks={effectiveHunks}
                locale={localeProp}
              />
            )}

            {activeViewMode === "outline" && effectiveOutline && effectiveOutline.length > 0 && (
              <div className="rounded-[var(--tone-radius-xl)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] p-2">
                <ul className="space-y-0.5">
                  {effectiveOutline.map((item) => {
                    const indent = ((item.level ?? 1) - 1) * 16;
                    return (
                      <li key={item.id}>
                        <button
                          type="button"
                          onClick={() => {
                            triggerToneHaptic("selection");
                            triggerToneSound("tick");
                            onSelectOutline?.(item);
                          }}
                          style={{ paddingInlineStart: `${10 + indent}px` }}
                          className="tone-focus flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--tone-radius-md)] px-2.5 py-2 text-start transition-colors duration-[var(--tone-dur-micro)] hover:bg-[var(--tone-bg-hover)] [@media(hover:none),(pointer:coarse)]:min-h-[44px]"
                        >
                          <span
                            style={{ fontSize: "var(--tone-text-caption)" }}
                            className={toneCn(
                              "truncate",
                              (item.level ?? 1) === 1
                                ? "font-semibold text-[var(--tone-ink)]"
                                : "text-[var(--tone-ink-secondary)]",
                            )}
                          >
                            {item.label}
                          </span>
                          {item.meta && (
                            <span
                              style={{
                                fontFamily: "var(--tone-font-mono)",
                                fontSize: "var(--tone-text-sm)",
                              }}
                              className="tone-tabular shrink-0 text-[var(--tone-ink-muted)]"
                            >
                              {item.meta}
                            </span>
                          )}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </div>
            )}
          </motion.div>
        </AnimatePresence>
      </div>
    </div>
  );
}

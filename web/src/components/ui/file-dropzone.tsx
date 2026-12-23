"use client";
/* @tone-ui-primitive */

import { AlertCircle, CheckCircle2, Clock, RotateCcw } from "lucide-react";
import { m as motion } from "motion/react";
import * as React from "react";
import { useDropzone } from "react-dropzone";
import { toneCn } from "@/lib/tone-cn";
import { isToneZhLocale, type ToneLocale } from "@/lib/tone-format";
import {
  TONE_ICON_STROKE,
  ToneFileIcon,
  ToneIconTrash,
  ToneIconUpload,
} from "@/components/ui/icons";
import { resolveToneTransition, TONE_SPRING_SNAPPY } from "@/lib/tone-motion";
import { useToneLocale, useToneMotionMode } from "@/lib/tone-runtime";
import { ToneAnimatedItem, ToneAnimatedList } from "@/components/ui/animated-list";
import { useToneFieldContext, useToneFormError } from "@/components/ui/field";
import { ToneCollapse } from "@/components/ui/presence";
import { ToneProgress } from "@/components/ui/progress";

/**
 * 5. ToneFileDropzone — Drag-over spring frame + popLayout upload queue with File[] delivery,
 * validation rejection feedback, upload state machine, retry, and thumbnail preview.
 */
export type ToneUploadFileStatus = "queued" | "uploading" | "done" | "error";

export interface ToneUploadFile {
  id: string;
  name: string;
  size: string;
  progress: number;
  status?: ToneUploadFileStatus;
  error?: string;
  previewUrl?: string;
}

export interface ToneRejectedFile {
  file: File;
  reason: "accept" | "maxSize" | "maxFiles";
}

function fileMatchesAccept(file: File, accept?: string): boolean {
  if (!accept || !accept.trim()) return true;
  const rules = accept
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (rules.length === 0) return true;
  const lowerName = file.name.toLowerCase();
  const lowerType = (file.type || "").toLowerCase();
  return rules.some((rule) => {
    if (rule === "*" || rule === "*/*") return true;
    if (rule.startsWith(".")) return lowerName.endsWith(rule);
    if (rule.endsWith("/*")) return lowerType.startsWith(rule.slice(0, -1));
    return lowerType === rule;
  });
}

function formatAcceptLabel(accept: string, isZh: boolean): string {
  return accept
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((rule) => {
      const lower = rule.toLowerCase();
      if (lower === "image/*") return isZh ? "图片" : "Images";
      if (lower === "video/*") return isZh ? "视频" : "Videos";
      if (lower === "audio/*") return isZh ? "音频" : "Audio";
      if (lower === "application/pdf") return "PDF";
      if (lower.startsWith(".")) return lower.slice(1).toUpperCase();
      if (lower.includes("/")) return lower.split("/")[1]?.toUpperCase() || rule.toUpperCase();
      return rule.toUpperCase();
    })
    .join(" / ");
}

function formatMaxBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

export interface ToneFileDropzoneProps extends Omit<
  React.HTMLAttributes<HTMLDivElement>,
  "onDrop"
> {
  files: ReadonlyArray<ToneUploadFile>;
  onAddFiles?: (names: string[]) => void;
  onFiles?: (names: string[]) => void;
  onFilesSelected?: (files: File[]) => void;
  onReject?: (rejected: ToneRejectedFile[]) => void;
  onRemoveFile: (id: string) => void;
  onRetryFile?: (id: string) => void;
  accept?: string;
  maxSizeBytes?: number;
  maxFiles?: number;
  multiple?: boolean;
  disabled?: boolean;
  error?: string | boolean | null;
  id?: string;
  name?: string;
  hint?: string;
  locale?: ToneLocale;
  className?: string;
}

function resolveToneUploadFileStatus(file: ToneUploadFile): ToneUploadFileStatus {
  if (file.status) return file.status;
  if (file.error) return "error";
  if (file.progress >= 100) return "done";
  if (file.progress > 0) return "uploading";
  return "queued";
}

export const ToneFileDropzone = React.forwardRef<HTMLDivElement, ToneFileDropzoneProps>(
  function ToneFileDropzone(
    {
      files,
      onAddFiles,
      onFiles,
      onFilesSelected,
      onReject,
      onRemoveFile,
      onRetryFile,
      accept,
      maxSizeBytes,
      maxFiles,
      multiple = true,
      disabled: disabledProp,
      error,
      id: idProp,
      name,
      hint,
      locale: localeProp,
      className = "",
      "aria-labelledby": ariaLabelledbyProp,
      "aria-describedby": ariaDescribedbyProp,
      ...rest
    },
    ref,
  ) {
    const locale = useToneLocale(localeProp);
    const isZh = isToneZhLocale(locale);
    const motionMode = useToneMotionMode();
    const reduced = motionMode !== "normal";
    const dragSpringTx = resolveToneTransition(TONE_SPRING_SNAPPY, motionMode);
    const fieldCtx = useToneFieldContext();
    const resolvedName = name ?? fieldCtx?.name;
    const formError = useToneFormError(resolvedName);
    const effectiveDisabled = Boolean(disabledProp ?? fieldCtx?.disabled);
    const autoId = React.useId();
    const effectiveId = idProp ?? fieldCtx?.controlId;
    const errorId = `${effectiveId ?? autoId}-err`;
    const [rejectMessage, setRejectMessage] = React.useState<string | null>(null);

    const inheritedError = fieldCtx ? null : formError;
    const externalError =
      typeof error === "string" && error.length > 0
        ? error
        : error === false
          ? null
          : inheritedError;
    const displayedError = externalError ?? rejectMessage;
    const lastErrorRef = React.useRef<string | null>(displayedError);
    if (displayedError) lastErrorRef.current = displayedError;
    const hasError = Boolean(error) || Boolean(fieldCtx?.invalid) || Boolean(displayedError);

    const dispatchFiles = React.useCallback(
      (rawList: File[]) => {
        if (effectiveDisabled || rawList.length === 0) return;
        const valid: File[] = [];
        const rejected: ToneRejectedFile[] = [];
        const remainingSlots =
          maxFiles !== undefined ? Math.max(0, maxFiles - files.length) : Number.POSITIVE_INFINITY;

        for (const file of rawList) {
          if (!fileMatchesAccept(file, accept)) {
            rejected.push({ file, reason: "accept" });
            continue;
          }
          if (maxSizeBytes !== undefined && file.size > maxSizeBytes) {
            rejected.push({ file, reason: "maxSize" });
            continue;
          }
          if (valid.length >= remainingSlots) {
            rejected.push({ file, reason: "maxFiles" });
            continue;
          }
          valid.push(file);
          if (!multiple) break;
        }

        if (rejected.length > 0) {
          onReject?.(rejected);
          const first = rejected[0]!;
          const msg =
            first.reason === "accept"
              ? isZh
                ? `不支持的文件格式：${first.file.name}`
                : `Unsupported file type: ${first.file.name}`
              : first.reason === "maxSize"
                ? isZh
                  ? `${first.file.name} 超过大小上限 (${formatMaxBytes(maxSizeBytes!)})`
                  : `${first.file.name} exceeds ${formatMaxBytes(maxSizeBytes!)}`
                : isZh
                  ? `最多仅支持上传 ${maxFiles} 个文件`
                  : `Maximum ${maxFiles} files allowed`;
          setRejectMessage(msg);
        } else {
          setRejectMessage(null);
        }

        if (valid.length === 0) return;
        onFilesSelected?.(valid);
        const names = valid.map((f) => f.name);
        onAddFiles?.(names);
        onFiles?.(names);
      },
      [
        effectiveDisabled,
        maxFiles,
        files.length,
        accept,
        maxSizeBytes,
        multiple,
        onReject,
        isZh,
        onFilesSelected,
        onAddFiles,
        onFiles,
      ],
    );

    const { getRootProps, getInputProps, isDragActive } = useDropzone({
      disabled: effectiveDisabled,
      multiple,
      useFsAccessApi: false,
      noDragEventsBubbling: true,
      onDrop: (acceptedFiles) => {
        dispatchFiles(acceptedFiles);
      },
    });
    const dragging = isDragActive && !effectiveDisabled;
    const {
      onDrag: _dropzoneOnDrag,
      onDragStart: _dropzoneOnDragStart,
      onDragEnd: _dropzoneOnDragEnd,
      onAnimationStart: _dropzoneOnAnimationStart,
      ...rootProps
    } = getRootProps();
    const inputProps = getInputProps({
      id: effectiveId,
      name: resolvedName,
      accept,
      multiple,
      disabled: effectiveDisabled,
      tabIndex: -1,
      "aria-hidden": true,
      className: "hidden",
      onClick: (e) => e.stopPropagation(),
      onChange: (e) => {
        dispatchFiles(Array.from(e.target.files ?? []));
        e.target.value = "";
      },
    });

    const resolvedHint =
      hint ??
      (() => {
        const parts: string[] = [];
        if (accept) parts.push(formatAcceptLabel(accept, isZh));
        if (maxSizeBytes !== undefined) {
          parts.push(
            isZh ? `最大 ${formatMaxBytes(maxSizeBytes)}` : `max ${formatMaxBytes(maxSizeBytes)}`,
          );
        }
        if (maxFiles !== undefined) {
          parts.push(isZh ? `最多 ${maxFiles} 个` : `up to ${maxFiles} files`);
        }
        if (parts.length > 0) return parts.join(" · ");
        return isZh ? "支持任意格式文件" : "Any file type supported";
      })();

    return (
      <div ref={ref} className={toneCn("space-y-2.5", className)} {...rest}>
        <input {...inputProps} />
        <motion.div
          {...rootProps}
          role="button"
          tabIndex={effectiveDisabled ? -1 : 0}
          aria-disabled={effectiveDisabled || undefined}
          aria-invalid={hasError || undefined}
          aria-labelledby={ariaLabelledbyProp ?? fieldCtx?.labelId}
          aria-describedby={
            [ariaDescribedbyProp, fieldCtx?.describedBy, displayedError ? errorId : undefined]
              .filter(Boolean)
              .join(" ") || undefined
          }
          data-dragging={dragging ? "true" : "false"}
          animate={reduced ? undefined : { scale: dragging ? 1.01 : 1 }}
          transition={dragSpringTx}
          className={toneCn(
            "tone-dropzone tone-focus flex flex-col items-center justify-center gap-1.5 px-4 py-5 text-center",
            hasError && "border-[var(--tone-danger)]",
            effectiveDisabled
              ? "cursor-not-allowed opacity-[var(--tone-opacity-disabled,0.45)]"
              : "cursor-pointer",
          )}
        >
          <span className="flex h-9 w-9 items-center justify-center rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink)]">
            <ToneIconUpload size={16} hovered={dragging} />
          </span>
          <div className="text-[length:var(--tone-text-caption)] font-medium text-[var(--tone-ink)]">
            {dragging
              ? isZh
                ? "松开即可上传"
                : "Release to upload"
              : isZh
                ? "拖拽文件到此处，或点击选择"
                : "Drop files here or click to browse"}
          </div>
          <div className="text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
            {resolvedHint}
          </div>
        </motion.div>

        <ToneCollapse open={Boolean(displayedError)} unmountOnExit>
          <p
            id={errorId}
            role="alert"
            className="flex items-center gap-1.5 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-danger-ink)]"
          >
            <AlertCircle
              size={12}
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
              className="shrink-0"
            />
            <span>{displayedError ?? lastErrorRef.current}</span>
          </p>
        </ToneCollapse>

        <ToneAnimatedList className="space-y-1.5">
          {files.map((file) => {
            const status = resolveToneUploadFileStatus(file);
            return (
              <ToneAnimatedItem
                key={file.id}
                className={toneCn(
                  "flex items-center gap-2.5 rounded-[var(--tone-radius-lg)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-3 py-2",
                  status === "error" && "border-[var(--tone-danger-border)]",
                )}
              >
                {file.previewUrl ? (
                  <img
                    src={file.previewUrl}
                    alt={file.name}
                    className="h-8 w-8 shrink-0 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] object-cover"
                  />
                ) : (
                  <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] text-[var(--tone-ink-muted)]">
                    {status === "error" ? (
                      <AlertCircle
                        size={14}
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                        className="text-[var(--tone-danger)]"
                      />
                    ) : status === "done" ? (
                      <CheckCircle2
                        size={14}
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                        className="text-[var(--tone-success)]"
                      />
                    ) : status === "queued" ? (
                      <Clock size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                    ) : (
                      <ToneFileIcon
                        fileName={file.name}
                        aria-hidden="true"
                        className="h-4 w-4 shrink-0"
                      />
                    )}
                  </span>
                )}
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex items-center justify-between gap-2 text-[length:var(--tone-text-sm)]">
                    <span className="truncate font-medium text-[var(--tone-ink)]">{file.name}</span>
                    <span className="tone-tabular shrink-0 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                      {status === "uploading"
                        ? `${file.progress}%`
                        : status === "queued"
                          ? isZh
                            ? "等待中"
                            : "Queued"
                          : status === "error"
                            ? isZh
                              ? "失败"
                              : "Failed"
                            : file.size}
                    </span>
                  </div>
                  {status === "uploading" && <ToneProgress value={file.progress} size="sm" />}
                  {status === "error" && file.error && (
                    <p className="truncate text-[length:var(--tone-text-sm)] text-[var(--tone-danger-ink)]">
                      {file.error}
                    </p>
                  )}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {status === "error" && onRetryFile && (
                    <button
                      type="button"
                      disabled={effectiveDisabled}
                      aria-label={isZh ? `重试 ${file.name}` : `Retry ${file.name}`}
                      onClick={() => onRetryFile(file.id)}
                      className="tone-pressable tone-focus inline-flex cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] p-1 text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] disabled:cursor-not-allowed disabled:opacity-[var(--tone-opacity-disabled,0.45)] [@media(hover:none),(pointer:coarse)]:p-2.5"
                    >
                      <RotateCcw size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={effectiveDisabled}
                    aria-label={isZh ? `移除 ${file.name}` : `Remove ${file.name}`}
                    onClick={() => onRemoveFile(file.id)}
                    className="tone-pressable tone-focus inline-flex cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] p-1 text-[var(--tone-ink-muted)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)] disabled:cursor-not-allowed disabled:opacity-[var(--tone-opacity-disabled,0.45)] [@media(hover:none),(pointer:coarse)]:p-2.5"
                  >
                    <ToneIconTrash size={13} />
                  </button>
                </div>
              </ToneAnimatedItem>
            );
          })}
        </ToneAnimatedList>
      </div>
    );
  },
);

ToneFileDropzone.displayName = "ToneFileDropzone";

export const FileDropzone = ToneFileDropzone;
export type FileDropzoneProps = ToneFileDropzoneProps;
export type UploadFile = ToneUploadFile;
export type UploadFileStatus = ToneUploadFileStatus;
export type RejectedFile = ToneRejectedFile;

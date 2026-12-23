"use client";
/* @tone-ui-primitive */

import { Bot, Cpu, FileText, Paperclip, Plug, Square, Terminal, Volume2, X } from "lucide-react";
import { AnimatePresence, m as motion } from "motion/react";
import * as React from "react";
import { toneCn } from "@/lib/tone-cn";
import type { ToneLocale } from "@/lib/tone-format";
import { TONE_ICON_STROKE, ToneFileIcon, ToneIconSend } from "@/components/ui/icons";
import {
  resolveToneTransition,
  TONE_DURATIONS,
  TONE_EASE_OUT,
  TONE_SPRING_SNAPPY,
} from "@/lib/tone-motion";
import { useModalStack } from "@/lib/tone-portal";
import {
  isImeComposing,
  ToneGlassSurfaceProvider,
  useIsomorphicLayoutEffect,
  useToneLocale,
  useToneMotionMode,
} from "@/lib/tone-runtime";
import { useToneVisualViewport } from "@/lib/tone-visual-viewport";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import {
  ToneModelSwitcher,
  type ToneModelOption,
  type ToneModelParams,
} from "@/components/ui/model-switcher";
import { ToneCollapse } from "@/components/ui/presence";
import { ToneProgressRing } from "@/components/ui/progress-ring";

export interface ToneMentionChip {
  id: string;
  label: string;
  kind: "file" | "skill" | "command" | "plugin" | "agent";
}

export interface TonePromptAttachment {
  id: string;
  name: string;
  kind?: "image" | "file" | "audio";
  previewUrl?: string;
  size?: string;
}

export interface ToneSlashCommand {
  id: string;
  command: string;
  label: string;
  description?: string;
  group?: string;
  icon?: React.ReactNode;
}

export function TonePromptComposer({
  value,
  onChange,
  onSubmit,
  onStop,
  streaming = false,
  placeholder,
  mentions = [],
  onRemoveMention,
  attachments = [],
  onAddAttachment,
  onFilesAdded,
  onPasteFiles,
  accept,
  onRemoveAttachment,
  slashCommands = [],
  mentionCandidates = [],
  onSelectSlashCommand,
  onSelectMention,
  onEditLastMessage,
  models,
  model,
  onModelChange,
  modelParams,
  onModelParamsChange,
  contextPercent,
  contextLabel,
  showContext = true,
  toolbarLeading,
  toolbarTrailing,
  statusSlot,
  stickyKeyboard = true,
  locale: localeProp,
  className = "",
}: {
  value: string;
  onChange: (val: string) => void;
  onSubmit: () => void;
  onStop?: () => void;
  streaming?: boolean;
  placeholder?: string;
  mentions?: ReadonlyArray<ToneMentionChip>;
  onRemoveMention?: (id: string) => void;
  attachments?: ReadonlyArray<TonePromptAttachment>;
  onAddAttachment?: () => void;
  /** Optional handler invoked for dropped, pasted, or file-picker selected files. */
  onFilesAdded?: (files: File[]) => void;
  /** Backwards-compatible alias for pasted files. */
  onPasteFiles?: (files: File[]) => void;
  /** Optional `accept` attribute for the built-in hidden `<input type="file">`. */
  accept?: string;
  onRemoveAttachment?: (id: string) => void;
  slashCommands?: ReadonlyArray<ToneSlashCommand>;
  mentionCandidates?: ReadonlyArray<ToneMentionChip>;
  onSelectSlashCommand?: (command: ToneSlashCommand) => void;
  onSelectMention?: (mention: ToneMentionChip) => void;
  /** Called when pressing ArrowUp in an empty composer to recall the last sent user prompt. */
  onEditLastMessage?: () => void;
  models?: ReadonlyArray<ToneModelOption>;
  model?: string;
  onModelChange?: (m: string) => void;
  modelParams?: ToneModelParams;
  onModelParamsChange?: (next: ToneModelParams) => void;
  /** Optional context window usage percentage (0–100). Hidden when omitted. */
  contextPercent?: number;
  contextLabel?: string;
  showContext?: boolean;
  /** Optional compact controls placed after the attachment button and before the model switcher. */
  toolbarLeading?: React.ReactNode;
  /** Optional compact controls placed after the model switcher inside the composer toolbar. */
  toolbarTrailing?: React.ReactNode;
  /** Optional subtle status indicator placed next to the submit button. */
  statusSlot?: React.ReactNode;
  stickyKeyboard?: boolean;
  locale?: ToneLocale;
  className?: string;
}) {
  const locale = useToneLocale(localeProp);
  const isZh = locale === "zh" || locale === "zh-tw";
  const motionMode = useToneMotionMode();
  const reduced = motionMode !== "normal";
  const { keyboardInset } = useToneVisualViewport({ enabled: stickyKeyboard });
  const composerId = React.useId();
  const listboxId = `${composerId}-menu`;
  const textareaRef = React.useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const [caretPos, setCaretPos] = React.useState(value.length);
  const [menuDismissedAt, setMenuDismissedAt] = React.useState<string | null>(null);
  const [activeMenuIdx, setActiveMenuIdx] = React.useState(0);
  const [isDragOver, setIsDragOver] = React.useState(false);
  const clampedCtx =
    contextPercent !== undefined && Number.isFinite(contextPercent)
      ? Math.min(100, Math.max(0, contextPercent))
      : null;
  const resolvedPlaceholder =
    placeholder ??
    (isZh ? "输入任务、/ 命令或 @ 引用文件..." : "Ask, type / command, or @mention...");

  useIsomorphicLayoutEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 44), 200)}px`;
  }, [value]);

  const activeTrigger = React.useMemo(() => {
    const clampedCaret = Math.min(caretPos, value.length);
    const before = value.slice(0, clampedCaret);
    const match = before.match(/(?:^|\s)([/@])([^\s/@]*)$/);
    if (!match) return null;
    const triggerChar = match[1] as "/" | "@";
    const queryText = match[2] ?? "";
    const tokenStart = clampedCaret - queryText.length - 1;
    const key = `${tokenStart}:${triggerChar}${queryText}`;
    if (menuDismissedAt === key) return null;
    if (triggerChar === "/" && slashCommands.length > 0) {
      const q = queryText.toLowerCase();
      const items = slashCommands.filter(
        (cmd) =>
          cmd.command.toLowerCase().includes(q) ||
          cmd.label.toLowerCase().includes(q) ||
          (cmd.description ?? "").toLowerCase().includes(q),
      );
      if (items.length === 0) return null;
      return { kind: "slash" as const, tokenStart, tokenEnd: clampedCaret, key, items };
    }
    if (triggerChar === "@" && mentionCandidates.length > 0) {
      const q = queryText.toLowerCase();
      const items = mentionCandidates.filter(
        (m) => m.label.toLowerCase().includes(q) || m.kind.toLowerCase().includes(q),
      );
      if (items.length === 0) return null;
      return { kind: "mention" as const, tokenStart, tokenEnd: clampedCaret, key, items };
    }
    return null;
  }, [caretPos, value, menuDismissedAt, slashCommands, mentionCandidates]);

  React.useEffect(() => {
    setActiveMenuIdx(0);
  }, [activeTrigger?.key]);

  const commitTriggerSelection = (index: number) => {
    if (!activeTrigger) return;
    const before = value.slice(0, activeTrigger.tokenStart);
    const after = value.slice(activeTrigger.tokenEnd);
    if (activeTrigger.kind === "slash") {
      const cmd = activeTrigger.items[index];
      if (!cmd) return;
      const inserted = onSelectSlashCommand ? "" : `/${cmd.command} `;
      const nextVal = `${before}${inserted}${after}`;
      onChange(nextVal);
      setCaretPos(before.length + inserted.length);
      onSelectSlashCommand?.(cmd);
    } else {
      const mention = activeTrigger.items[index];
      if (!mention) return;
      const inserted = onSelectMention ? "" : `@${mention.label} `;
      const nextVal = `${before}${inserted}${after}`;
      onChange(nextVal);
      setCaretPos(before.length + inserted.length);
      onSelectMention?.(mention);
    }
    setMenuDismissedAt(null);
    window.requestAnimationFrame(() => textareaRef.current?.focus());
  };

  const renderMentionKindIcon = (kind: ToneMentionChip["kind"]) => {
    const IconComp =
      kind === "file"
        ? FileText
        : kind === "skill"
          ? Cpu
          : kind === "plugin"
            ? Plug
            : kind === "agent"
              ? Bot
              : Terminal;
    return (
      <IconComp
        size={12}
        strokeWidth={TONE_ICON_STROKE}
        absoluteStrokeWidth
        aria-hidden="true"
        className="shrink-0 text-[var(--tone-ink-muted)]"
      />
    );
  };

  const dismissActiveTrigger = React.useCallback(() => {
    if (activeTrigger) setMenuDismissedAt(activeTrigger.key);
  }, [activeTrigger]);

  useModalStack(Boolean(activeTrigger), dismissActiveTrigger, "floating");

  const activeOptionId = activeTrigger ? `${listboxId}-opt-${activeMenuIdx}` : undefined;
  const canSend = streaming ? Boolean(onStop) : value.trim().length > 0 || attachments.length > 0;
  const canAttach = Boolean(onAddAttachment || onFilesAdded);

  const emitFiles = React.useCallback(
    (list: FileList | null | undefined) => {
      if (!onFilesAdded || !list || list.length === 0) return;
      onFilesAdded(Array.from(list));
    },
    [onFilesAdded],
  );

  return (
    <div
      data-slot="tone-prompt-composer"
      data-drag-over={isDragOver ? "true" : undefined}
      onDragOver={
        onFilesAdded
          ? (e) => {
              e.preventDefault();
              if (!isDragOver) setIsDragOver(true);
            }
          : undefined
      }
      onDragLeave={
        onFilesAdded
          ? (e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setIsDragOver(false);
              }
            }
          : undefined
      }
      onDrop={
        onFilesAdded
          ? (e) => {
              e.preventDefault();
              setIsDragOver(false);
              emitFiles(e.dataTransfer?.files);
            }
          : undefined
      }
      style={
        keyboardInset > 0
          ? { transform: "translate3d(0, calc(var(--tone-keyboard-inset, 0px) * -1), 0)" }
          : undefined
      }
      className={toneCn(
        "tone-card relative overflow-visible p-3.5 transition-[border-color,box-shadow,transform] duration-[var(--tone-dur-micro)] focus-within:border-[var(--tone-control-accent)] focus-within:shadow-[var(--tone-shadow-input-focus)]",
        isDragOver && "border-[var(--tone-accent)] ring-1 ring-[var(--tone-ring)]",
        className,
      )}
    >
      {onFilesAdded && (
        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept={accept}
          tabIndex={-1}
          aria-hidden="true"
          className="hidden"
          onChange={(e) => {
            emitFiles(e.currentTarget.files);
            e.currentTarget.value = "";
          }}
        />
      )}
      {/* Floating / Slash Command & @ Mention Completion Menu */}
      <AnimatePresence>
        {activeTrigger && (
          <motion.div
            key={`trigger-${activeTrigger.kind}`}
            id={listboxId}
            role="listbox"
            aria-label={
              activeTrigger.kind === "slash"
                ? isZh
                  ? "斜杠命令"
                  : "Slash commands"
                : isZh
                  ? "引用候选项"
                  : "Mention suggestions"
            }
            data-tone-glass-host=""
            data-tone-glass-surface="true"
            data-tone-glass-overlay="true"
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: 6, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={reduced ? { opacity: 0 } : { opacity: 0, y: 4, scale: 0.98 }}
            transition={resolveToneTransition(
              {
                ...TONE_SPRING_SNAPPY,
                opacity: { duration: TONE_DURATIONS.control, ease: TONE_EASE_OUT },
              },
              motionMode,
            )}
            className="tone-glass-floating absolute inset-x-0 bottom-full z-[var(--tone-z-popover)] mb-2 overflow-hidden rounded-[var(--tone-radius-lg)] border"
          >
            <ToneGlassSurfaceProvider tier="floating">
              <div className="tone-scrollbar relative z-10 max-h-56 overflow-y-auto rounded-[inherit] p-1.5">
                <div className="px-2 py-1 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)]">
                  {activeTrigger.kind === "slash"
                    ? isZh
                      ? "命令 (/)"
                      : "Commands (/)"
                    : isZh
                      ? "引用 (@)"
                      : "Mentions (@)"}
                </div>
                {activeTrigger.kind === "slash"
                  ? activeTrigger.items.map((cmd, idx) => {
                      const active = idx === activeMenuIdx;
                      const prevGroup = idx > 0 ? activeTrigger.items[idx - 1]?.group : undefined;
                      const showGroupHeader = Boolean(cmd.group && cmd.group !== prevGroup);
                      return (
                        <React.Fragment key={cmd.id}>
                          {showGroupHeader && (
                            <div className="px-2 pt-1.5 pb-0.5 text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink-faint)]">
                              {cmd.group}
                            </div>
                          )}
                          <button
                            id={`${listboxId}-opt-${idx}`}
                            type="button"
                            data-slot="composer-option"
                            role="option"
                            tabIndex={-1}
                            aria-selected={active}
                            onMouseEnter={() => setActiveMenuIdx(idx)}
                            onMouseDown={(e) => {
                              e.preventDefault();
                              commitTriggerSelection(idx);
                            }}
                            className={toneCn(
                              "flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--tone-radius-md)] px-2.5 py-1.5 text-start transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] [@media(hover:none),(pointer:coarse)]:min-h-[44px]",
                              active
                                ? "tone-nav-item-active"
                                : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)]",
                            )}
                          >
                            <span className="flex min-w-0 items-center gap-2">
                              {cmd.icon && (
                                <span className="shrink-0 text-[var(--tone-ink-muted)]">
                                  {cmd.icon}
                                </span>
                              )}
                              <span
                                style={{ fontFamily: "var(--tone-font-mono)" }}
                                className="shrink-0 text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]"
                              >
                                /{cmd.command}
                              </span>
                              <span className="truncate text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                                {cmd.description ?? cmd.label}
                              </span>
                            </span>
                          </button>
                        </React.Fragment>
                      );
                    })
                  : activeTrigger.items.map((m, idx) => {
                      const active = idx === activeMenuIdx;
                      return (
                        <button
                          key={m.id}
                          id={`${listboxId}-opt-${idx}`}
                          type="button"
                          data-slot="composer-option"
                          role="option"
                          tabIndex={-1}
                          aria-selected={active}
                          onMouseEnter={() => setActiveMenuIdx(idx)}
                          onMouseDown={(e) => {
                            e.preventDefault();
                            commitTriggerSelection(idx);
                          }}
                          className={toneCn(
                            "flex w-full cursor-pointer items-center justify-between gap-2 rounded-[var(--tone-radius-md)] px-2.5 py-1.5 text-start transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] [@media(hover:none),(pointer:coarse)]:min-h-[44px]",
                            active
                              ? "tone-nav-item-active"
                              : "text-[var(--tone-ink-secondary)] hover:bg-[var(--tone-bg-hover)]",
                          )}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            {renderMentionKindIcon(m.kind)}
                            <span
                              style={{ fontFamily: "var(--tone-font-mono)" }}
                              className="truncate text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink)]"
                            >
                              {m.label}
                            </span>
                          </span>
                          <span className="shrink-0 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                            {m.kind}
                          </span>
                        </button>
                      );
                    })}
              </div>
            </ToneGlassSurfaceProvider>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Multimodal Attachments Bar */}
      <ToneCollapse open={attachments.length > 0} unmountOnExit>
        <div className="mb-2 flex flex-wrap items-center gap-2">
          <AnimatePresence mode="popLayout" initial={false}>
            {attachments.map((att) => (
              <motion.div
                key={att.id}
                layout={reduced ? false : "position"}
                initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.9 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.9 }}
                transition={resolveToneTransition(TONE_SPRING_SNAPPY, motionMode)}
                className="group relative inline-flex max-w-[200px] items-center gap-2 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-1 pe-2 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-secondary)]"
              >
                {att.kind === "image" && att.previewUrl ? (
                  <img
                    src={att.previewUrl}
                    alt={att.name}
                    className="h-7 w-7 shrink-0 rounded-[var(--tone-radius-sm)] object-cover"
                  />
                ) : (
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-muted)]">
                    {att.kind === "audio" ? (
                      <Volume2 size={13} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                    ) : (
                      <ToneFileIcon
                        fileName={att.name}
                        aria-hidden="true"
                        className="h-4 w-4 shrink-0"
                      />
                    )}
                  </span>
                )}
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium text-[var(--tone-ink)]">{att.name}</div>
                  {att.size && (
                    <div className="tone-tabular text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                      {att.size}
                    </div>
                  )}
                </div>
                {onRemoveAttachment && (
                  <button
                    type="button"
                    data-slot="composer-chip-remove"
                    aria-label={isZh ? `移除附件 ${att.name}` : `Remove attachment ${att.name}`}
                    onClick={() => onRemoveAttachment(att.id)}
                    className="tone-focus tone-touch-target inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:bg-[var(--tone-bg-hover)] hover:text-[var(--tone-ink)]"
                  >
                    <X size={11} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                  </button>
                )}
              </motion.div>
            ))}
          </AnimatePresence>
        </div>
      </ToneCollapse>

      <ToneCollapse open={mentions.length > 0} unmountOnExit>
        <div className="mb-2 flex flex-wrap items-center gap-1.5">
          <AnimatePresence mode="popLayout" initial={false}>
            {mentions.map((m) => (
              <motion.span
                key={m.id}
                layout={reduced ? false : "position"}
                initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.9 }}
                animate={{ opacity: 1, scale: 1 }}
                exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.9 }}
                transition={resolveToneTransition(TONE_SPRING_SNAPPY, motionMode)}
                className="inline-flex"
              >
                <ToneBadge
                  tone="neutral"
                  style={{ fontFamily: "var(--tone-font-mono)" }}
                  className="gap-1.5 pe-1.5"
                >
                  {renderMentionKindIcon(m.kind)}
                  <span>{m.label}</span>
                  {onRemoveMention && (
                    <button
                      type="button"
                      data-slot="composer-chip-remove"
                      aria-label={isZh ? `移除 ${m.label}` : `Remove ${m.label}`}
                      onClick={() => onRemoveMention(m.id)}
                      className="tone-focus tone-touch-target inline-flex h-4 w-4 cursor-pointer items-center justify-center rounded-[var(--tone-radius-sm)] text-[var(--tone-ink-muted)] transition-colors duration-[var(--tone-dur-micro)] ease-[var(--tone-ease-out)] hover:text-[var(--tone-ink)] [@media(hover:none),(pointer:coarse)]:-my-1 [@media(hover:none),(pointer:coarse)]:-me-1 [@media(hover:none),(pointer:coarse)]:h-6 [@media(hover:none),(pointer:coarse)]:w-6"
                    >
                      <X size={11} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                    </button>
                  )}
                </ToneBadge>
              </motion.span>
            ))}
          </AnimatePresence>
        </div>
      </ToneCollapse>

      <textarea
        ref={textareaRef}
        rows={2}
        role="combobox"
        aria-label={resolvedPlaceholder}
        aria-expanded={Boolean(activeTrigger)}
        aria-controls={activeTrigger ? listboxId : undefined}
        aria-activedescendant={activeOptionId}
        aria-autocomplete="list"
        value={value}
        onChange={(e) => {
          onChange(e.target.value);
          setCaretPos(e.target.selectionStart ?? e.target.value.length);
          setMenuDismissedAt(null);
        }}
        onSelect={(e) => {
          setCaretPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length);
        }}
        onPaste={
          onFilesAdded || onPasteFiles
            ? (e) => {
                const files = e.clipboardData?.files;
                if (files && files.length > 0) {
                  const arr = Array.from(files);
                  if (onPasteFiles) {
                    e.preventDefault();
                    onPasteFiles(arr);
                  } else {
                    emitFiles(files);
                  }
                }
              }
            : undefined
        }
        onKeyDown={(e) => {
          if (isImeComposing(e)) return;
          if (!activeTrigger && e.key === "ArrowUp" && !value && onEditLastMessage) {
            e.preventDefault();
            onEditLastMessage();
            return;
          }
          if (activeTrigger) {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setActiveMenuIdx((prev) => (prev + 1) % activeTrigger.items.length);
              return;
            }
            if (e.key === "ArrowUp") {
              e.preventDefault();
              setActiveMenuIdx(
                (prev) => (prev - 1 + activeTrigger.items.length) % activeTrigger.items.length,
              );
              return;
            }
            if (e.key === "Enter" || e.key === "Tab") {
              e.preventDefault();
              commitTriggerSelection(activeMenuIdx);
              return;
            }
            if (e.key === "Escape") {
              e.preventDefault();
              setMenuDismissedAt(activeTrigger.key);
              return;
            }
          }
          if (e.key === "Escape" && streaming && onStop) {
            e.preventDefault();
            onStop();
            return;
          }
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            if (!streaming && (value.trim() || attachments.length > 0)) onSubmit();
          }
        }}
        placeholder={resolvedPlaceholder}
        style={{ fontFamily: "var(--tone-font-sans)" }}
        className="tone-input-focus tone-scrollbar tone-field-autosize max-h-[200px] min-h-[44px] w-full resize-none overflow-y-auto bg-transparent text-[16px] leading-relaxed text-[var(--tone-ink)] outline-none placeholder:text-[var(--tone-ink-faint)] sm:text-[length:var(--tone-text-base)]"
      />

      <div className="mt-2 flex items-end justify-between gap-1.5 pt-1">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
          {canAttach && (
            <ToneButton
              variant="ghost"
              size="icon-sm"
              className="tone-touch-target"
              onClick={() => {
                if (onAddAttachment) {
                  onAddAttachment();
                } else if (fileInputRef.current) {
                  fileInputRef.current.click();
                }
              }}
              aria-label={isZh ? "添加附件" : "Add attachment"}
              title={isZh ? "添加附件" : "Add attachment"}
            >
              <Paperclip size={14} strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            </ToneButton>
          )}
          {toolbarLeading}
          {models && model && onModelChange && (
            <ToneModelSwitcher
              size="sm"
              side="top"
              triggerVariant="ghost"
              models={models}
              value={model}
              onValueChange={onModelChange}
              params={modelParams}
              onParamsChange={onModelParamsChange}
              locale={locale}
              ariaLabel={isZh ? "选择模型" : "Select model"}
            />
          )}
          {toolbarTrailing}
          {showContext && clampedCtx !== null && (
            <span
              title={
                contextLabel
                  ? `${contextLabel} ${clampedCtx}%`
                  : isZh
                    ? `上下文 ${clampedCtx}%`
                    : `Context ${clampedCtx}%`
              }
              className="tone-tabular inline-flex shrink-0 items-center gap-1.5 rounded-[var(--tone-radius-sm)] px-1.5 py-1 text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-muted)] sm:px-2"
            >
              <ToneProgressRing
                value={clampedCtx}
                size="xs"
                tone={clampedCtx > 80 ? "warning" : "accent"}
                label={
                  contextLabel
                    ? `${contextLabel} ${clampedCtx}%`
                    : isZh
                      ? `上下文 ${clampedCtx}%`
                      : `Context ${clampedCtx}%`
                }
                locale={locale}
              />
              <span className="hidden sm:inline">
                {contextLabel ? `${contextLabel} ${clampedCtx}%` : `${clampedCtx}%`}
              </span>
              <span className="sm:hidden">{clampedCtx}%</span>
            </span>
          )}
        </div>

        <div className="ms-auto flex shrink-0 items-center gap-1.5">
          {statusSlot}
          <ToneButton
            variant="primary"
            size="icon-sm"
            className="tone-touch-target"
            onClick={streaming ? onStop : onSubmit}
            disabled={!canSend}
            aria-label={streaming ? (isZh ? "停止" : "Stop") : isZh ? "发送" : "Send"}
          >
            <AnimatePresence mode="popLayout" initial={false}>
              {streaming ? (
                <motion.span
                  key="stop"
                  initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.78 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.78 }}
                  transition={resolveToneTransition(
                    { duration: TONE_DURATIONS.micro, ease: TONE_EASE_OUT },
                    motionMode,
                  )}
                  className="inline-flex items-center justify-center"
                >
                  <Square
                    size={12}
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                    fill="currentColor"
                  />
                </motion.span>
              ) : (
                <motion.span
                  key="send"
                  initial={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.78 }}
                  animate={{ opacity: 1, scale: 1 }}
                  exit={reduced ? { opacity: 0 } : { opacity: 0, scale: 0.78 }}
                  transition={resolveToneTransition(
                    { duration: TONE_DURATIONS.micro, ease: TONE_EASE_OUT },
                    motionMode,
                  )}
                  className="inline-flex items-center justify-center"
                >
                  <ToneIconSend size={14} />
                </motion.span>
              )}
            </AnimatePresence>
          </ToneButton>
        </div>
      </div>
    </div>
  );
}

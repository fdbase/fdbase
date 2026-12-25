import {
  Check,
  ChevronDown,
  Cpu,
  ExternalLink,
  FileText,
  Image as ImageIcon,
  LocateFixed,
  Paperclip,
  RefreshCw,
  Search,
  Sparkles,
  Upload,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";

import { api } from "@/api";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneInputGroup, ToneInputGroupAddon } from "@/components/ui/input-group";
import { TonePopover } from "@/components/ui/popover";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneSpinner } from "@/components/ui/spinner";
import { toneToast } from "@/components/ui/toaster";
import { apiData, type OrgUserSummary } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { hasSourceAnchor } from "@/lib/tables-ux";
import { toneCn } from "@/lib/tone-cn";
import type { CellSource, TableField, TableRecord } from "@/types";
import { extractAiProvenanceSummary } from "./table-ai-fill-utils";
import { formatCellValue, normalizeCellSource } from "./table-format";
import {
  buildVfsAttachmentUri,
  formatAttachmentSize,
  getUserInitials,
  isImageAttachment,
  normalizeAttachmentFieldValues,
  normalizeUserFieldValues,
  parseAiFieldConfig,
  resolveAttachmentDownloadUrl,
  type AttachmentFieldItem,
  type UserFieldValue,
} from "./table-rich-fields";

const cachedUsersByScope = new Map<string, OrgUserSummary[]>();

export function UserFieldEditor({
  spaceSlug,
  field,
  value,
  disabled,
  id,
  onChange,
}: {
  spaceSlug?: string;
  field: TableField;
  value: unknown;
  disabled: boolean;
  id?: string;
  onChange: (nextValue: unknown) => void;
}) {
  const { toneLocale, t } = useI18n();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const scopeKey = spaceSlug?.trim() ? `space:${spaceSlug.trim()}` : "org";
  const cachedForScope = cachedUsersByScope.get(scopeKey);
  const [users, setUsers] = useState<OrgUserSummary[]>(() => cachedForScope ?? []);
  const [loadedScope, setLoadedScope] = useState<string | null>(() =>
    cachedForScope ? scopeKey : null,
  );

  const allowMultiple = field.options?.multiple !== false;
  const selected = useMemo(() => normalizeUserFieldValues(value), [value]);
  const selectedIdSet = useMemo(() => new Set(selected.map((u) => u.id)), [selected]);
  const shouldLoadUsers =
    (open || selected.length > 0) && !cachedForScope && loadedScope !== scopeKey;
  const effectiveUsers = cachedForScope ?? users;
  const loading = shouldLoadUsers;

  useEffect(() => {
    if (!shouldLoadUsers) return;
    let active = true;
    const controller = new AbortController();
    const fetchDirectory = async (): Promise<OrgUserSummary[]> => {
      const cleanSpace = spaceSlug?.trim();
      if (cleanSpace) {
        try {
          return await apiData.listSpaceMentionableUsers(
            cleanSpace,
            { limit: 200 },
            { signal: controller.signal },
          );
        } catch {
          // Fallback to org users only if mentionable-users is unavailable; never fail noisily on 403.
        }
      }
      try {
        return await apiData.listOrgUsers();
      } catch {
        return [];
      }
    };
    void fetchDirectory()
      .then((list) => {
        if (!active) return;
        const normalized = Array.isArray(list) ? list : [];
        cachedUsersByScope.set(scopeKey, normalized);
        setUsers(normalized);
      })
      .finally(() => {
        if (active) setLoadedScope(scopeKey);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [scopeKey, shouldLoadUsers, spaceSlug]);

  const userMap = useMemo(() => {
    const map = new Map<string, OrgUserSummary>();
    for (const u of effectiveUsers) map.set(u.id, u);
    return map;
  }, [effectiveUsers]);

  const filteredUsers = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return effectiveUsers;
    return effectiveUsers.filter(
      (u) =>
        u.display_name.toLowerCase().includes(q) ||
        u.username.toLowerCase().includes(q) ||
        (u.email ?? "").toLowerCase().includes(q),
    );
  }, [effectiveUsers, query]);

  function commitSelection(nextList: UserFieldValue[]) {
    if (allowMultiple) {
      onChange(nextList);
    } else {
      onChange(nextList[0] ?? null);
    }
  }

  function toggleUser(user: OrgUserSummary) {
    if (selectedIdSet.has(user.id)) {
      commitSelection(selected.filter((item) => item.id !== user.id));
    } else {
      const nextItem: UserFieldValue = {
        id: user.id,
        display_name: user.display_name || user.username,
        username: user.username,
        email: user.email,
      };
      if (allowMultiple) {
        commitSelection([...selected, nextItem]);
      } else {
        commitSelection([nextItem]);
        setOpen(false);
      }
    }
  }

  return (
    <TonePopover
      open={open}
      onOpenChange={(next) => {
        if (disabled) return;
        setOpen(next);
        if (!next) setQuery("");
      }}
      align="start"
      locale={toneLocale}
      className="w-72 max-w-[calc(100vw-1.5rem)] p-2.5"
      trigger={
        <ToneButton
          id={id}
          variant="secondary"
          disabled={disabled}
          aria-expanded={open}
          className="h-auto min-h-9 w-full flex-wrap justify-between gap-1.5 px-2.5 py-1.5 text-left text-[length:var(--tone-text-sm)] font-normal shadow-none"
        >
          <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
            {selected.length === 0 ? (
              <span className="text-[var(--tone-ink-faint)]">
                {t("tables.richField.userPlaceholder")}
              </span>
            ) : (
              selected.map((u) => {
                const resolved = userMap.get(u.id);
                const label =
                  resolved?.display_name ||
                  u.display_name ||
                  resolved?.username ||
                  u.username ||
                  u.id;
                return (
                  <span
                    key={u.id}
                    className="inline-flex max-w-full items-center gap-1.5 rounded-[var(--tone-radius-pill)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] py-0.5 pr-2 pl-1 text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]"
                  >
                    <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[var(--tone-accent-soft)] text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-accent)]">
                      {getUserInitials(label).charAt(0)}
                    </span>
                    <span className="max-w-[140px] truncate">{label}</span>
                  </span>
                );
              })
            )}
          </span>
          <ChevronDown
            className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
            strokeWidth={TONE_ICON_STROKE}
            absoluteStrokeWidth
          />
        </ToneButton>
      }
    >
      <div className="space-y-2">
        <ToneInputGroup size="sm">
          <ToneInputGroupAddon align="inline-start">
            <Search className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
          </ToneInputGroupAddon>
          <ToneInput
            size="sm"
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("tables.richField.userSearchPlaceholder")}
          />
        </ToneInputGroup>

        <div className="tone-scrollbar max-h-52 space-y-0.5 overflow-y-auto">
          {loading ? (
            <div className="flex items-center justify-center gap-2 py-4 text-[length:var(--tone-text-xs)] text-[var(--tone-ink-muted)]">
              <ToneSpinner size="sm" />
              {t("tables.richField.userLoading")}
            </div>
          ) : filteredUsers.length === 0 ? (
            <p className="px-2 py-3 text-center text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
              {t("tables.richField.userEmpty")}
            </p>
          ) : (
            filteredUsers.map((u) => {
              const checked = selectedIdSet.has(u.id);
              const label = u.display_name || u.username;
              return (
                <ToneButton
                  key={u.id}
                  variant="ghost"
                  size="sm"
                  onClick={() => toggleUser(u)}
                  className={toneCn(
                    "h-auto w-full justify-between gap-2 px-2 py-1.5 text-left font-normal",
                    checked && "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]",
                  )}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--tone-accent-soft)] text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-accent)]">
                      {getUserInitials(label)}
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[length:var(--tone-text-xs)] font-medium text-[var(--tone-ink)]">
                        {label}
                      </span>
                      {u.email && (
                        <span className="block truncate text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                          {u.email}
                        </span>
                      )}
                    </span>
                  </span>
                  {checked && (
                    <Check
                      className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink)]"
                      strokeWidth={TONE_ICON_STROKE}
                      absoluteStrokeWidth
                    />
                  )}
                </ToneButton>
              );
            })
          )}
        </div>

        {selected.length > 0 && (
          <div className="flex justify-end border-t border-[var(--tone-border-subtle)] pt-1.5">
            <ToneButton type="button" variant="ghost" size="xs" onClick={() => commitSelection([])}>
              {t("tables.editor.clearSelection")}
            </ToneButton>
          </div>
        )}
      </div>
    </TonePopover>
  );
}

export function AttachmentFieldEditor({
  spaceSlug,
  field,
  value,
  disabled,
  id,
  onChange,
}: {
  spaceSlug?: string;
  field: TableField;
  value: unknown;
  disabled: boolean;
  id?: string;
  onChange: (nextValue: AttachmentFieldItem[]) => void;
}) {
  const { t } = useI18n();
  const [uploading, setUploading] = useState(false);
  const [dragActive, setDragActive] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const items = useMemo(() => normalizeAttachmentFieldValues(value), [value]);
  const allowMultiple = field.options?.multiple !== false;

  async function handleFiles(fileList: FileList | File[]) {
    const files = Array.from(fileList);
    if (files.length === 0 || disabled || uploading) return;
    const targetSpace = spaceSlug?.trim();
    if (!targetSpace) {
      toneToast.error(t("tables.richField.attachmentNoSpace"));
      return;
    }
    setUploading(true);
    try {
      const uploaded: AttachmentFieldItem[] = [];
      for (const file of allowMultiple ? files : files.slice(0, 1)) {
        const safeName = file.name.replace(/[/\\]/g, "_");
        const relPath = `attachments/${Date.now()}-${safeName}`;
        const init = await api.initUpload(targetSpace, {
          path: relPath,
          size_bytes: file.size,
          mime_type: file.type || "application/octet-stream",
        });
        await api.uploadPart(targetSpace, init.upload_id, 1, file);
        const done = await api.completeUpload(targetSpace, init.upload_id);
        const resolvedPath = done.rel_path || done.file?.rel_path || relPath;
        uploaded.push({
          id: resolvedPath,
          name: file.name,
          uri: buildVfsAttachmentUri(targetSpace, resolvedPath),
          path: resolvedPath,
          mime_type: file.type || undefined,
          size_bytes: file.size,
        });
      }
      onChange(allowMultiple ? [...items, ...uploaded] : uploaded);
      toneToast.success(t("tables.richField.attachmentUploaded", { count: uploaded.length }));
    } catch (err) {
      toneToast.error(formatHumanError(err, t, "tables.richField.attachmentUploadFailed").message);
    } finally {
      setUploading(false);
    }
  }

  return (
    <div className="space-y-2">
      {items.length > 0 && (
        <div className="space-y-1.5">
          {items.map((item) => {
            const downloadUrl = resolveAttachmentDownloadUrl(item, spaceSlug);
            const isImg = isImageAttachment(item);
            return (
              <div
                key={`${item.id}-${item.uri}`}
                className="flex items-center justify-between gap-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2.5 py-1.5 text-[length:var(--tone-text-xs)]"
              >
                <div className="flex min-w-0 items-center gap-2">
                  {isImg && downloadUrl ? (
                    <img
                      src={downloadUrl}
                      alt={item.name}
                      className="h-8 w-8 shrink-0 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border-subtle)] object-cover"
                    />
                  ) : (
                    <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-[var(--tone-radius-sm)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-muted)]">
                      {isImg ? (
                        <ImageIcon
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      ) : (
                        <FileText
                          className="h-3.5 w-3.5"
                          strokeWidth={TONE_ICON_STROKE}
                          absoluteStrokeWidth
                        />
                      )}
                    </span>
                  )}
                  <div className="min-w-0">
                    <div className="truncate font-medium text-[var(--tone-ink)]">{item.name}</div>
                    {item.size_bytes !== undefined && (
                      <div className="tone-tabular text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                        {formatAttachmentSize(item.size_bytes)}
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-1">
                  {downloadUrl && (
                    <ToneButton
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t("tables.richField.attachmentPreview")}
                      render={<a href={downloadUrl} target="_blank" rel="noopener noreferrer" />}
                      className="h-6 w-6"
                    >
                      <ExternalLink
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  )}
                  {!disabled && (
                    <ToneButton
                      type="button"
                      variant="ghost"
                      size="icon-sm"
                      aria-label={t("common.delete")}
                      onClick={() => onChange(items.filter((x) => x.uri !== item.uri))}
                      className="h-6 w-6 text-[var(--tone-ink-muted)] hover:text-[var(--tone-danger-ink)]"
                    >
                      <X
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                    </ToneButton>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {!disabled && (
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setDragActive(true);
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragActive(false);
            if (e.dataTransfer.files?.length) {
              void handleFiles(e.dataTransfer.files);
            }
          }}
          className={toneCn(
            "flex items-center justify-between gap-2 rounded-[var(--tone-radius-md)] border border-dashed px-3 py-2 text-[length:var(--tone-text-xs)] transition-colors duration-[var(--tone-dur-micro)]",
            dragActive
              ? "border-[var(--tone-accent)] bg-[var(--tone-accent-soft)]/40 text-[var(--tone-ink)]"
              : "border-[var(--tone-border-strong)] bg-[var(--tone-bg-surface)] text-[var(--tone-ink-muted)]",
          )}
        >
          <span className="flex min-w-0 items-center gap-1.5 truncate">
            {uploading ? (
              <ToneSpinner size="xs" />
            ) : (
              <Paperclip
                className="h-3.5 w-3.5 shrink-0"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
            )}
            <span className="truncate">
              {uploading
                ? t("tables.richField.attachmentUploading")
                : t("tables.richField.attachmentDropHint")}
            </span>
          </span>
          <input
            ref={fileInputRef}
            id={id}
            type="file"
            multiple={allowMultiple}
            className="hidden"
            onChange={(e) => {
              if (e.target.files?.length) {
                void handleFiles(e.target.files);
              }
              e.target.value = "";
            }}
          />
          <ToneButton
            type="button"
            variant="secondary"
            size="xs"
            disabled={uploading}
            onClick={() => fileInputRef.current?.click()}
            className="shrink-0 gap-1"
          >
            <Upload className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("tables.richField.attachmentUploadBtn")}
          </ToneButton>
        </div>
      )}
    </div>
  );
}

export function AiFieldPreview({
  field,
  value,
  record,
  provenance,
  running = false,
  disabled = false,
  onRunAiCell,
  onInspectSource,
}: {
  field: TableField;
  value: unknown;
  record?: TableRecord | null;
  provenance?: CellSource | null;
  running?: boolean;
  disabled?: boolean;
  onRunAiCell?: () => Promise<void> | void;
  onInspectSource?: (source: CellSource) => void;
}) {
  const { locale, t } = useI18n();
  const aiCfg = useMemo(() => parseAiFieldConfig(field), [field]);
  const mergedSrc = useMemo(() => {
    const recSrc = normalizeCellSource(record?.cell_sources?.[field.field_key]);
    const provSrc = normalizeCellSource(provenance);
    if (recSrc && provSrc) return { ...recSrc, ...provSrc };
    return provSrc ?? recSrc;
  }, [field.field_key, provenance, record?.cell_sources]);
  const provSummary = useMemo(() => extractAiProvenanceSummary(mergedSrc), [mergedSrc]);
  const hasValue = value !== null && value !== undefined && value !== "";
  const formatted = !hasValue
    ? "—"
    : formatCellValue(
        field,
        value,
        record ?? ({ id: "", auto_number: 0, data: {}, data_version: 0 } as TableRecord),
        locale,
      );

  return (
    <div
      data-testid={`ai-field-preview-${field.field_key}`}
      className="space-y-2 rounded-[var(--tone-radius-md)] border border-[var(--tone-border-subtle)] bg-[var(--tone-bg-subtle)] p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <ToneBadge tone="info" size="sm">
            <Cpu className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            {t("tables.richField.aiBadge")}
          </ToneBadge>
          {provSummary.model && (
            <ToneBadge tone="neutral" size="sm" className="font-mono">
              {provSummary.model}
            </ToneBadge>
          )}
          {provSummary.confidencePct !== undefined && (
            <ToneBadge tone={provSummary.confidenceTone} size="sm" className="tone-tabular">
              {provSummary.confidencePct}%
            </ToneBadge>
          )}
          {provSummary.citations.length > 0 && (
            <ToneBadge tone="neutral" size="sm" className="tone-tabular">
              {t("tables.aiFill.provenanceCitations", { count: provSummary.citations.length })}
            </ToneBadge>
          )}
        </div>
        <div className="flex items-center gap-1">
          {onRunAiCell && !record?.locked && (
            <ToneButton
              type="button"
              variant="secondary"
              size="xs"
              disabled={disabled || running}
              loading={running}
              onClick={() => void onRunAiCell()}
              className="h-6 gap-1 px-2"
            >
              {hasValue ? (
                <RefreshCw className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              ) : (
                <Sparkles className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              )}
              {running
                ? t("tables.aiFill.running")
                : hasValue
                  ? t("tables.aiFill.recalcCell")
                  : t("tables.aiFill.runCell")}
            </ToneButton>
          )}
          {hasSourceAnchor(mergedSrc) && mergedSrc && onInspectSource && (
            <ToneButton
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => onInspectSource(mergedSrc)}
              className="h-6 gap-1 px-1.5 text-[var(--tone-info-ink)]"
            >
              <LocateFixed className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
              {t("tables.vtable.inspectSource")}
            </ToneButton>
          )}
        </div>
      </div>

      {running ? (
        <div className="space-y-1.5 py-1" aria-busy="true">
          <ToneSkeleton className="h-4 w-4/5" />
          <ToneSkeleton className="h-3.5 w-3/5" />
        </div>
      ) : (
        <div className="tn-prose-cjk text-[length:var(--tone-text-sm)] text-[var(--tone-ink)]">
          {formatted}
        </div>
      )}

      {provSummary.citations.length > 0 && (
        <div className="flex flex-wrap items-center gap-1 pt-0.5">
          {provSummary.citations.slice(0, 4).map((cit, idx) => (
            <span
              key={`${cit.label}-${idx}`}
              title={cit.quote || cit.uri || cit.label}
              className="inline-flex max-w-[200px] items-center gap-1 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)] px-1.5 py-0.5 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-secondary)]"
            >
              <FileText
                className="h-2.5 w-2.5 shrink-0 text-[var(--tone-ink-muted)]"
                strokeWidth={TONE_ICON_STROKE}
                absoluteStrokeWidth
              />
              <span className="truncate">{cit.label}</span>
            </span>
          ))}
        </div>
      )}

      {(aiCfg.input_fields.length > 0 || aiCfg.prompt || provSummary.generatedAt) && (
        <div className="space-y-0.5 border-t border-[var(--tone-border-subtle)] pt-1.5 text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
          {aiCfg.input_fields.length > 0 && (
            <div className="truncate">
              {t("tables.richField.aiInputsHint", { fields: aiCfg.input_fields.join(", ") })}
            </div>
          )}
          {aiCfg.prompt && <div className="line-clamp-2">{aiCfg.prompt}</div>}
          {provSummary.generatedAt && (
            <div className="tone-tabular">
              {t("tables.aiFill.provenanceGeneratedAt", {
                time: new Date(provSummary.generatedAt).toLocaleString(locale),
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

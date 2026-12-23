import {
  CheckSquare,
  Cpu,
  FileSpreadsheet,
  FileText,
  Image as ImageIcon,
  Search,
  Square,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { api, isAbortError } from "@/api";
import { ToneAlert } from "@/components/ui/alert";
import { ToneBadge } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneInputGroup, ToneInputGroupAddon } from "@/components/ui/input-group";
import { ToneLabel } from "@/components/ui/label";
import { ToneCollapse } from "@/components/ui/presence";
import {
  TonePromptComposer,
  type ToneMentionChip,
  type ToneSlashCommand,
} from "@/components/ui/prompt-composer";
import { ToneSegmentedControl, type ToneSegmentedOption } from "@/components/ui/segmented-control";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import { ToneSheet } from "@/components/ui/sheet";
import { ToneSkeleton } from "@/components/ui/skeleton";
import { ToneStatefulButton, type ToneStatefulButtonStatus } from "@/components/ui/stateful-button";
import { ToneTextarea } from "@/components/ui/textarea";
import { ToneThinkingShimmer } from "@/components/ui/thinking-shimmer";
import { toneToast } from "@/components/ui/toaster";
import { ToneTransitionPanel } from "@/components/ui/transition-panel";
import { apiData, type TableAiExtractResponse } from "@/lib/api-data";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import { toneCn } from "@/lib/tone-cn";
import type { TableField } from "@/types";
import { isFormulaField } from "./table-format";

export interface TablesAiExtractSheetProps {
  open: boolean;
  spaceSlug: string;
  tableId: string;
  tableName: string;
  fields: TableField[];
  onClose: () => void;
  onProposalCreated: (proposal: TableAiExtractResponse) => void;
}

interface VaultFileChoice {
  rel_path: string;
  name: string;
  size_bytes: number;
}

async function listExtractableFiles(
  spaceSlug: string,
  signal?: AbortSignal,
): Promise<VaultFileChoice[]> {
  const out: VaultFileChoice[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: "", depth: 0 }];
  const visited = new Set<string>([""]);
  const maxDirs = 24;
  const maxDepth = 3;

  while (queue.length > 0 && visited.size <= maxDirs) {
    const current = queue.shift()!;
    const res = await api
      .listSpaceFiles(spaceSlug, current.dir, signal ? { signal } : undefined)
      .catch(() => ({ items: [] }));
    for (const entry of res.items ?? []) {
      if (entry.is_dir) {
        if (current.depth < maxDepth && !visited.has(entry.rel_path) && visited.size < maxDirs) {
          visited.add(entry.rel_path);
          queue.push({ dir: entry.rel_path, depth: current.depth + 1 });
        }
      } else {
        out.push({
          rel_path: entry.rel_path,
          name: entry.name,
          size_bytes: entry.size_bytes,
        });
      }
    }
  }
  return out;
}

function renderFileIcon(name: string) {
  const lower = name.toLowerCase();
  if (lower.endsWith(".csv") || lower.endsWith(".xlsx") || lower.endsWith(".xls")) {
    return (
      <FileSpreadsheet
        className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
        strokeWidth={TONE_ICON_STROKE}
        absoluteStrokeWidth
      />
    );
  }
  if (
    lower.endsWith(".png") ||
    lower.endsWith(".jpg") ||
    lower.endsWith(".jpeg") ||
    lower.endsWith(".webp")
  ) {
    return (
      <ImageIcon
        className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
        strokeWidth={TONE_ICON_STROKE}
        absoluteStrokeWidth
      />
    );
  }
  return (
    <FileText
      className="h-3.5 w-3.5 shrink-0 text-[var(--tone-ink-muted)]"
      strokeWidth={TONE_ICON_STROKE}
      absoluteStrokeWidth
    />
  );
}

export function TablesAiExtractSheet({
  open,
  spaceSlug,
  tableId,
  tableName,
  fields,
  onClose,
  onProposalCreated,
}: TablesAiExtractSheetProps) {
  const { toneLocale, t } = useI18n();
  const [sourceMode, setSourceMode] = useState<"vault" | "text">("vault");
  const [files, setFiles] = useState<VaultFileChoice[]>([]);
  const [loadedFilesKey, setLoadedFilesKey] = useState<string | null>(null);
  const [fileQuery, setFileQuery] = useState("");
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [rawText, setRawText] = useState("");
  const [instructions, setInstructions] = useState("");
  const [writeMode, setWriteMode] = useState<"insert" | "upsert">("insert");
  const [matchFieldKey, setMatchFieldKey] = useState("");
  const [extracting, setExtracting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeFilesKey = open && spaceSlug ? spaceSlug : null;
  const loadingFiles = activeFilesKey !== null && loadedFilesKey !== activeFilesKey;

  useEffect(() => {
    if (!activeFilesKey || !spaceSlug) return;
    let active = true;
    const controller = new AbortController();
    listExtractableFiles(spaceSlug, controller.signal)
      .then((list) => {
        if (active) setFiles(list);
      })
      .catch((err: unknown) => {
        if (active && !isAbortError(err)) setFiles([]);
      })
      .finally(() => {
        if (active) setLoadedFilesKey(activeFilesKey);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [activeFilesKey, spaceSlug]);

  const writableFields = useMemo(
    () => fields.filter((f) => !isFormulaField(f) && f.type !== "auto_number"),
    [fields],
  );

  const matchFieldOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => writableFields.map((f) => ({ value: f.field_key, label: `${f.name} (${f.field_key})` })),
    [writableFields],
  );

  const filteredFiles = useMemo(() => {
    const q = fileQuery.trim().toLowerCase();
    if (!q) return files.slice(0, 40);
    return files
      .filter((f) => f.rel_path.toLowerCase().includes(q) || f.name.toLowerCase().includes(q))
      .slice(0, 40);
  }, [fileQuery, files]);

  const sourceOptions = useMemo<ReadonlyArray<ToneSegmentedOption<"vault" | "text">>>(
    () => [
      { value: "vault", label: t("tables.extract.sourceVault") },
      { value: "text", label: t("tables.extract.sourceText") },
    ],
    [t],
  );

  const modeOptions = useMemo<ReadonlyArray<ToneSegmentedOption<"insert" | "upsert">>>(
    () => [
      { value: "insert", label: t("tables.extract.modeInsert") },
      { value: "upsert", label: t("tables.extract.modeUpsert") },
    ],
    [t],
  );

  const quickPrompts = useMemo(
    () => [
      t("tables.extract.quickPrompt1"),
      t("tables.extract.quickPrompt2"),
      t("tables.extract.quickPrompt3"),
    ],
    [t],
  );

  const slashCommands = useMemo<ReadonlyArray<ToneSlashCommand>>(
    () =>
      quickPrompts.map((prompt, idx) => ({
        id: `extract-prompt-${idx}`,
        command: `preset${idx + 1}`,
        label: prompt,
        description: t("tables.extract.instructionsLabel"),
      })),
    [quickPrompts, t],
  );

  const selectedFileMentions = useMemo<ReadonlyArray<ToneMentionChip>>(
    () =>
      selectedPaths.map((p) => ({
        id: p,
        label: p.split("/").pop() || p,
        kind: "file" as const,
      })),
    [selectedPaths],
  );

  const canSubmit =
    !extracting &&
    (sourceMode === "vault" ? selectedPaths.length > 0 : rawText.trim().length > 0) &&
    (writeMode === "insert" || Boolean(matchFieldKey));

  function togglePath(relPath: string) {
    setSelectedPaths((prev) =>
      prev.includes(relPath) ? prev.filter((p) => p !== relPath) : [...prev, relPath],
    );
    setError(null);
  }

  async function handleRunExtract() {
    if (!canSubmit || !tableId) return;
    setExtracting(true);
    setError(null);
    try {
      const res = await apiData.aiExtractToTable(tableId, {
        space_slug: spaceSlug,
        file_paths: sourceMode === "vault" ? selectedPaths : undefined,
        raw_text: sourceMode === "text" ? rawText.trim() : undefined,
        instructions: instructions.trim() || undefined,
        mode: writeMode,
        match_field_key: writeMode === "upsert" ? matchFieldKey : undefined,
      });
      const rowCount = (res.rows ?? res.items ?? []).length;
      toneToast.success(t("tables.extract.successToast", { count: rowCount }));
      onProposalCreated(res);
    } catch (err) {
      setError(formatHumanError(err, t, "tables.extract.failed").message);
    } finally {
      setExtracting(false);
    }
  }

  return (
    <ToneSheet
      open={open}
      onClose={() => {
        if (!extracting) onClose();
      }}
      closeDisabled={extracting}
      side="right"
      title={`${t("tables.extract.title")} · ${tableName}`}
      locale={toneLocale}
      className="w-full max-w-full sm:max-w-xl"
      footer={
        <>
          <ToneButton variant="secondary" size="sm" disabled={extracting} onClick={onClose}>
            {t("common.cancel")}
          </ToneButton>
          <ToneStatefulButton
            variant="primary"
            size="sm"
            locale={toneLocale}
            status={(extracting ? "loading" : error ? "error" : "idle") as ToneStatefulButtonStatus}
            disabled={!canSubmit}
            idleIcon={
              <Cpu className="h-3.5 w-3.5" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
            }
            idleLabel={t("tables.extract.submit")}
            loadingLabel={t("tables.extract.running")}
            errorLabel={t("tables.extract.submit")}
            onClick={() => void handleRunExtract()}
          />
        </>
      }
    >
      <div className="space-y-4">
        {error && (
          <ToneAlert
            tone="destructive"
            locale={toneLocale}
            title={toneLocale === "zh" ? "AI 抽取失败" : "AI extraction failed"}
            dismissible
            onDismiss={() => setError(null)}
          >
            {error}
          </ToneAlert>
        )}

        <ToneSegmentedControl
          size="sm"
          options={sourceOptions}
          value={sourceMode}
          onChange={(next) => {
            setSourceMode(next);
            setError(null);
          }}
          locale={toneLocale}
          aria-label={t("tables.extract.title")}
        />

        <ToneTransitionPanel activeKey={sourceMode} direction={sourceMode === "vault" ? -1 : 1}>
          {sourceMode === "vault" ? (
            <div className="space-y-2.5">
              {selectedPaths.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <ToneBadge tone="neutral" className="tone-tabular">
                    {t("tables.extract.selectedFiles", { count: selectedPaths.length })}
                  </ToneBadge>
                  {selectedPaths.map((p) => (
                    <span
                      key={p}
                      className="inline-flex max-w-full items-center gap-1 rounded-[var(--tone-radius-sm)] border border-[var(--tone-border)] bg-[var(--tone-bg-subtle)] px-2 py-0.5 text-[length:var(--tone-text-xs)] text-[var(--tone-ink)]"
                    >
                      <span className="max-w-[200px] truncate">{p.split("/").pop() || p}</span>
                      <ToneButton
                        variant="ghost"
                        size="icon-sm"
                        onClick={() => togglePath(p)}
                        aria-label={t("common.delete")}
                        className="h-4 w-4 text-[var(--tone-ink-muted)] hover:text-[var(--tone-ink)]"
                      >
                        <X className="h-3 w-3" strokeWidth={TONE_ICON_STROKE} absoluteStrokeWidth />
                      </ToneButton>
                    </span>
                  ))}
                </div>
              )}

              <ToneInputGroup size="sm">
                <ToneInputGroupAddon align="inline-start">
                  <Search
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                </ToneInputGroupAddon>
                <ToneInput
                  size="sm"
                  value={fileQuery}
                  onChange={(e) => setFileQuery(e.target.value)}
                  placeholder={t("tables.extract.searchFiles")}
                  aria-label={t("tables.extract.searchFiles")}
                />
              </ToneInputGroup>

              {loadingFiles ? (
                <div className="rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] p-3">
                  <ToneSkeleton variant="text" lines={4} />
                </div>
              ) : filteredFiles.length === 0 ? (
                <p className="rounded-[var(--tone-radius-md)] border border-dashed border-[var(--tone-border)] px-3 py-5 text-center text-[length:var(--tone-text-caption)] text-[var(--tone-ink-muted)]">
                  {t("tables.extract.noFiles")}
                </p>
              ) : (
                <div className="tone-scrollbar max-h-56 divide-y divide-[var(--tone-border-subtle)] overflow-y-auto rounded-[var(--tone-radius-md)] border border-[var(--tone-border)] bg-[var(--tone-bg-surface)]">
                  {filteredFiles.map((file) => {
                    const checked = selectedPaths.includes(file.rel_path);
                    return (
                      <ToneButton
                        key={file.rel_path}
                        variant="ghost"
                        size="sm"
                        onClick={() => togglePath(file.rel_path)}
                        className={toneCn(
                          "h-auto w-full justify-start gap-2.5 rounded-none px-3 py-2 text-left text-[length:var(--tone-text-sm)] font-normal",
                          checked
                            ? "bg-[var(--tone-bg-selected)] text-[var(--tone-ink)]"
                            : "text-[var(--tone-ink-secondary)]",
                        )}
                      >
                        {checked ? (
                          <CheckSquare
                            className="h-4 w-4 shrink-0 text-[var(--tone-ink)]"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        ) : (
                          <Square
                            className="h-4 w-4 shrink-0 text-[var(--tone-ink-faint)]"
                            strokeWidth={TONE_ICON_STROKE}
                            absoluteStrokeWidth
                          />
                        )}
                        {renderFileIcon(file.name)}
                        <span className="min-w-0 flex-1 truncate">{file.rel_path}</span>
                      </ToneButton>
                    );
                  })}
                </div>
              )}
            </div>
          ) : (
            <div className="space-y-1.5">
              <ToneLabel htmlFor="ai-extract-raw-text" required>
                {t("tables.extract.textLabel")}
              </ToneLabel>
              <ToneTextarea
                id="ai-extract-raw-text"
                rows={8}
                value={rawText}
                onChange={(e) => {
                  setRawText(e.target.value);
                  setError(null);
                }}
                placeholder={t("tables.extract.textPlaceholder")}
                className="tn-prose-cjk"
              />
            </div>
          )}
        </ToneTransitionPanel>

        {/* Instructions via TonePromptComposer */}
        <div className="space-y-2 border-t border-[var(--tone-border-subtle)] pt-3">
          <ToneLabel htmlFor="ai-extract-instructions" optionalLabel={t("common.optional")}>
            {t("tables.extract.instructionsLabel")}
          </ToneLabel>
          <TonePromptComposer
            value={instructions}
            onChange={setInstructions}
            onSubmit={() => {
              if (canSubmit) void handleRunExtract();
            }}
            streaming={extracting}
            placeholder={t("tables.extract.instructionsPlaceholder")}
            mentions={sourceMode === "vault" ? selectedFileMentions : []}
            onRemoveMention={(id) => togglePath(id)}
            slashCommands={slashCommands}
            onSelectSlashCommand={(cmd) =>
              setInstructions((prev) => (prev.trim() ? `${prev.trim()}；${cmd.label}` : cmd.label))
            }
            showContext={false}
            stickyKeyboard={false}
            statusSlot={
              extracting ? <ToneThinkingShimmer text={t("tables.extract.running")} /> : undefined
            }
            locale={toneLocale}
          />
          <div className="flex flex-wrap gap-1.5">
            {quickPrompts.map((prompt) => (
              <ToneButton
                key={prompt}
                variant="secondary"
                size="xs"
                onClick={() =>
                  setInstructions((prev) => (prev.trim() ? `${prev.trim()}；${prompt}` : prompt))
                }
                className="h-6 bg-[var(--tone-bg-subtle)] px-2 text-[length:var(--tone-text-xs)] font-normal text-[var(--tone-ink-secondary)] shadow-none hover:text-[var(--tone-ink)]"
              >
                + {prompt}
              </ToneButton>
            ))}
          </div>
        </div>

        {/* Write Mode */}
        <div className="space-y-2.5 border-t border-[var(--tone-border-subtle)] pt-3">
          <ToneLabel>{t("tables.extract.modeLabel")}</ToneLabel>
          <ToneSegmentedControl
            size="sm"
            options={modeOptions}
            value={writeMode}
            onChange={setWriteMode}
            locale={toneLocale}
            aria-label={t("tables.extract.modeLabel")}
          />
          <ToneCollapse open={writeMode === "upsert"} unmountOnExit>
            <div className="space-y-1.5">
              <ToneLabel htmlFor="ai-extract-match-key" required>
                {t("tables.extract.matchKeyLabel")}
              </ToneLabel>
              <ToneSelect
                id="ai-extract-match-key"
                size="sm"
                locale={toneLocale}
                value={matchFieldKey}
                options={matchFieldOptions}
                placeholder={t("tables.extract.matchKeyPlaceholder")}
                onValueChange={setMatchFieldKey}
              />
            </div>
          </ToneCollapse>
        </div>
      </div>
    </ToneSheet>
  );
}

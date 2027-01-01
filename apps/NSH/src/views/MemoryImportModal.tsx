/**
 * MemoryImportModal — M7 External Tool One-Click Memory Migration Wizard:
 * - Read-only scan of `~/.claude/projects/ * /memory/*.md`, `CLAUDE.md`, `AGENTS.md`
 *   via `nativeBridge.scanExternalMemories` (graceful fallback when offline/unavailable)
 * - Groups preview by source & `topic_path`, highlights lines to be redacted or blocked in red,
 *   and displays oversized file truncation notices
 * - Batch writes confirmed entries with dedup / tombstone-skip / block summary report,
 *   supports cancel import and empty-directory guidance
 */
import { computed, effect, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { apiClient } from "../lib/api";
import { t } from "../lib/i18n";
import { nativeBridge } from "../lib/native";
import { pushToast } from "../lib/store";
import type {
  ExternalMemoryScanItem,
  MemoryEntry,
  MemoryImportReport,
} from "../lib/types";
import { G2, MOTION, ToneBadge, ToneButton, ToneDialog, ToneInput } from "../ui";
import {
  groupExternalImportItems,
  inspectImportContent,
  MAX_IMPORT_FILE_BYTES,
  normalizeMemoryFingerprint,
} from "./memory/memoryGovernance";

export interface MemoryImportModalProps {
  open: boolean;
  spaceId: string;
  existingEntries: readonly MemoryEntry[];
  onClose: () => void;
  onImported: () => void;
}

export function MemoryImportModal(props: MemoryImportModalProps): JSX.Element {
  const scanning = signal<boolean>(false);
  const importing = signal<boolean>(false);
  const fallbackMode = signal<boolean>(false);
  const scanWarning = signal<string | null>(null);
  const workspacePathInput = signal<string>("");
  const scannedItems = signal<ExternalMemoryScanItem[]>([]);
  const selectedIds = signal<Set<string>>(new Set());
  const report = signal<MemoryImportReport | null>(null);

  const normalizeScannedItem = (raw: ExternalMemoryScanItem): ExternalMemoryScanItem => {
    const hasRiskInfo = Array.isArray(raw.risk_lines) && raw.risk_lines.length > 0;
    if (hasRiskInfo || raw.blocked) {
      return raw;
    }
    const inspected = inspectImportContent(raw.raw_content || raw.sanitized_content);
    return {
      ...raw,
      sanitized_content: inspected.sanitizedContent,
      risk_lines: inspected.riskLines,
      blocked: inspected.blocked,
      truncated: raw.truncated || raw.size_bytes > MAX_IMPORT_FILE_BYTES,
    };
  };

  const runScan = async () => {
    scanning.set(true);
    report.set(null);
    scanWarning.set(null);
    fallbackMode.set(false);
    try {
      const roots: string[] = [];
      const customRoot = workspacePathInput().trim();
      if (customRoot) roots.push(customRoot);

      try {
        const trusted = await nativeBridge.trustList();
        for (const folder of trusted) {
          if (folder.path && !roots.includes(folder.path)) {
            roots.push(folder.path);
          }
        }
      } catch {
        // ignore trustList unavailable
      }

      if (typeof nativeBridge.scanExternalMemories !== "function") {
        throw new Error("bridge_unavailable");
      }

      const res = await nativeBridge.scanExternalMemories(roots);
      const normalized = (res.items ?? []).map(normalizeScannedItem);
      scannedItems.set(normalized);
      fallbackMode.set(res.bridge_mode === "fallback");
      scanWarning.set(res.warning ?? null);

      const initialSelected = new Set<string>();
      for (const item of normalized) {
        if (!item.blocked) initialSelected.add(item.id);
      }
      selectedIds.set(initialSelected);
    } catch {
      // Graceful fallback when native Rust scanner is not ready or offline
      fallbackMode.set(true);
      scanWarning.set(t("memory.import.fallbackNotice"));
      scannedItems.set([]);
      selectedIds.set(new Set());
    } finally {
      scanning.set(false);
    }
  };

  effect(() => {
    if (props.open) {
      void Promise.resolve().then(() => runScan());
    } else {
      void Promise.resolve().then(() => {
        report.set(null);
        scannedItems.set([]);
        selectedIds.set(new Set());
      });
    }
  });

  const grouped = computed(() => groupExternalImportItems(scannedItems()));

  const importableSelectedItems = computed(() =>
    scannedItems().filter((item) => !item.blocked && selectedIds().has(item.id)),
  );

  const scanStats = computed(() => {
    const items = scannedItems();
    let blocked = 0;
    let redacted = 0;
    for (const item of items) {
      if (item.blocked) blocked += 1;
      redacted += item.risk_lines.filter((r) => r.kind === "redacted").length;
    }
    return {
      total: items.length,
      importable: items.length - blocked,
      blocked,
      redacted,
    };
  });

  const toggleItemSelection = (id: string) => {
    selectedIds.update((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleCancel = () => {
    if (scannedItems().length > 0 && !report()) {
      pushToast({ title: t("memory.import.cancelledToast"), severity: "neutral", timeout: 2200 });
    }
    props.onClose();
  };

  const handleConfirmImport = async () => {
    const itemsToImport = importableSelectedItems();
    const blockedCount = scannedItems().filter((i) => i.blocked).length;
    const redactedLineCount = itemsToImport.reduce(
      (sum, item) => sum + item.risk_lines.filter((r) => r.kind === "redacted").length,
      0,
    );
    if (itemsToImport.length === 0) return;

    importing.set(true);
    try {
      let nativeHandled = false;
      if (typeof nativeBridge.executeExternalMemoryImport === "function") {
        try {
          const nativeReport = await nativeBridge.executeExternalMemoryImport({
            spaceId: props.spaceId,
            items: itemsToImport,
          });
          report.set({
            imported_count: nativeReport.imported_count,
            dedup_skipped_count: nativeReport.dedup_skipped_count,
            tombstone_skipped_count: nativeReport.tombstone_skipped_count,
            blocked_count: Math.max(nativeReport.blocked_count, blockedCount),
            redacted_line_count: Math.max(nativeReport.redacted_line_count, redactedLineCount),
            errors: nativeReport.errors,
          });
          nativeHandled = true;
        } catch {
          // Native bridge unavailable in headless test harness; fall through to HTTP batch import
        }
      }

      if (!nativeHandled) {
        const payload = itemsToImport.map((item) => ({
          content: item.sanitized_content.trim(),
          category: item.category,
          tier: item.tier,
          topic_path: item.topic_path,
          source_uri:
            item.source_uri ||
            `external://import/${item.source_kind}/${encodeURIComponent(item.title)}`,
          source_label: item.source_label || item.source_path,
        }));

        try {
          const res = await apiClient.batchImportMemory(props.spaceId, payload);
          report.set({
            imported_count: res.imported_count,
            dedup_skipped_count: res.dedup_skipped_count,
            tombstone_skipped_count: res.tombstone_skipped_count,
            blocked_count: Math.max(res.blocked_count, blockedCount),
            redacted_line_count: Math.max(res.redacted_line_count, redactedLineCount),
          });
        } catch {
          // Fallback to sequential createMemory with client-side fingerprint deduplication
          const existingFingerprints = new Set(
            props.existingEntries.map((e) => normalizeMemoryFingerprint(e.content)),
          );
          let importedCount = 0;
          let dedupSkipped = 0;
          for (const item of payload) {
            const fp = normalizeMemoryFingerprint(item.content);
            if (!fp || existingFingerprints.has(fp)) {
              dedupSkipped += 1;
              continue;
            }
            await apiClient.createMemory(props.spaceId, {
              content: item.content,
              category: item.category,
              tier: item.tier,
              topic_path: item.topic_path,
              source_uri: item.source_uri,
              source_label: item.source_label,
              author_kind: "import",
            });
            existingFingerprints.add(fp);
            importedCount += 1;
          }
          report.set({
            imported_count: importedCount,
            dedup_skipped_count: dedupSkipped,
            tombstone_skipped_count: 0,
            blocked_count: blockedCount,
            redacted_line_count: redactedLineCount,
          });
        }
      }

      props.onImported();
    } catch (err) {
      pushToast({
        title: err instanceof Error ? err.message : t("common.saveFailed"),
        severity: "danger",
      });
    } finally {
      importing.set(false);
    }
  };

  return (
    <ToneDialog
      open={props.open}
      title={t("memory.import.title")}
      description={t("memory.import.desc")}
      widthClass="w-[620px]"
      showCloseButton={true}
      testID="memory-import-dialog"
      onClose={handleCancel}
      footer={
        <View class="w-full border-t border-border pt-3 flex-row items-center justify-between gap-2">
          <ToneButton
            label={t("memory.import.scanBtn")}
            variant="ghost"
            size="sm"
            disabled={scanning() || importing()}
            testID="memory-import-rescan-btn"
            onPress={() => void runScan()}
          />
          <View class="flex-row items-center gap-2">
            <ToneButton
              label={report() ? t("memory.import.doneBtn") : t("common.cancel")}
              variant={report() ? "primary" : "ghost"}
              disabled={importing()}
              testID="memory-import-cancel-btn"
              onPress={handleCancel}
            />
            <If when={!report()}>
              <ToneButton
                label={t("memory.import.confirmBtn", {
                  count: String(importableSelectedItems().length),
                })}
                variant="primary"
                busy={importing()}
                disabled={scanning() || importableSelectedItems().length === 0}
                testID="memory-import-confirm-btn"
                onPress={() => void handleConfirmImport()}
              />
            </If>
          </View>
        </View>
      }
    >
      {/* Workspace directory input for CLAUDE.md / AGENTS.md scanning */}
      <View class="flex-row items-center gap-2">
        <ToneInput
          class="flex-1"
          value={workspacePathInput()}
          placeholder={t("memory.import.workspacePathPlaceholder")}
          testID="memory-import-path-input"
          onChange={(v) => workspacePathInput.set(v)}
          onSubmit={() => void runScan()}
        />
      </View>

      <If when={fallbackMode() || Boolean(scanWarning())}>
        <View
          testID="memory-import-fallback-banner"
          style={G2}
          class="rounded-[10px] bg-tint-field border border-border px-3 py-2"
        >
          <Text class="text-xs text-ink-secondary">
            {scanWarning() || t("memory.import.fallbackNotice")}
          </Text>
        </View>
      </If>

      {/* Compact Scan Summary Bar */}
      <If when={!scanning() && !report() && scannedItems().length > 0}>
        <View
          testID="memory-import-scan-summary"
          class="rounded-[8px] bg-tint-field/70 px-3 py-1.5 flex-row items-center justify-between gap-2"
        >
          <Text class="text-xs text-ink-secondary tabular-nums">
            {t("memory.import.scanSummary", {
              total: String(scanStats().total),
              importable: String(scanStats().importable),
              blocked: String(scanStats().blocked),
              redacted: String(scanStats().redacted),
            })}
          </Text>
        </View>
      </If>

      {/* Post-import Summary Report (5-column tabular-nums metric grid) */}
      <If when={Boolean(report())}>
        <View
          testID="memory-import-report"
          style={G2}
          class="rounded-[12px] bg-panel border border-border px-3.5 py-3 gap-2.5"
        >
          <Text class="text-sm font-semibold text-foreground">{t("memory.import.reportTitle")}</Text>
          <View class="flex-row items-stretch gap-2">
            <View class="flex-1 rounded-[8px] bg-surface border border-border/70 px-2 py-2 items-center gap-0.5">
              <Text class="text-base font-semibold text-foreground tabular-nums">
                {String(report()!.imported_count)}
              </Text>
              <Text class="text-[11px] text-ink-tertiary">{t("memory.import.statImported")}</Text>
            </View>
            <View class="flex-1 rounded-[8px] bg-surface border border-border/70 px-2 py-2 items-center gap-0.5">
              <Text class="text-base font-semibold text-foreground tabular-nums">
                {String(report()!.dedup_skipped_count)}
              </Text>
              <Text class="text-[11px] text-ink-tertiary">{t("memory.import.statDedup")}</Text>
            </View>
            <View class="flex-1 rounded-[8px] bg-surface border border-border/70 px-2 py-2 items-center gap-0.5">
              <Text class="text-base font-semibold text-foreground tabular-nums">
                {String(report()!.tombstone_skipped_count)}
              </Text>
              <Text class="text-[11px] text-ink-tertiary">{t("memory.import.statTombstone")}</Text>
            </View>
            <View class="flex-1 rounded-[8px] bg-surface border border-border/70 px-2 py-2 items-center gap-0.5">
              <Text class="text-base font-semibold text-destructive tabular-nums">
                {String(report()!.blocked_count)}
              </Text>
              <Text class="text-[11px] text-ink-tertiary">{t("memory.import.statBlocked")}</Text>
            </View>
            <View class="flex-1 rounded-[8px] bg-surface border border-border/70 px-2 py-2 items-center gap-0.5">
              <Text class="text-base font-semibold text-attention tabular-nums">
                {String(report()!.redacted_line_count)}
              </Text>
              <Text class="text-[11px] text-ink-tertiary">{t("memory.import.statRedacted")}</Text>
            </View>
          </View>
          <Text class="text-xs text-ink-secondary tabular-nums">
            {t("memory.import.reportStats", {
              imported: String(report()!.imported_count),
              dedup: String(report()!.dedup_skipped_count),
              tombstone: String(report()!.tombstone_skipped_count),
              blocked: String(report()!.blocked_count),
              redacted: String(report()!.redacted_line_count),
            })}
          </Text>
        </View>
      </If>

      {/* Scanning Loading State */}
      <If when={scanning()}>
        <View class="py-6 items-center">
          <Text class="text-sm text-ink-secondary">{t("memory.import.scanning")}</Text>
        </View>
      </If>

      {/* Empty Directory Guidance */}
      <If when={!scanning() && !report() && scannedItems().length === 0}>
        <View
          testID="memory-import-empty"
          style={G2}
          class="rounded-[12px] bg-surface border border-border px-4 py-6 items-center gap-1.5"
        >
          <Text class="text-sm font-medium text-foreground">{t("memory.import.emptyTitle")}</Text>
          <Text class="text-xs text-ink-tertiary">{t("memory.import.emptyDesc")}</Text>
        </View>
      </If>

      {/* Grouped Preview List */}
      <If when={!scanning() && !report() && grouped().length > 0}>
        <Scroll class="max-h-[330px]" contentClass="gap-3">
          <Each of={grouped()} key={(g) => g.groupKey}>
            {(group) => (
              <View
                testID={`memory-import-group-${group().groupKey}`}
                class="gap-1.5"
              >
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="text-xs font-semibold text-foreground">{group().sourceLabel}</Text>
                  <Text class="text-xs font-mono text-ink-tertiary">{group().topicPath}</Text>
                </View>

                <Each of={group().items} key={(item) => item.id}>
                  {(item) => {
                    const isChecked = () => !item().blocked && selectedIds().has(item().id);
                    const redactedCount = () =>
                      item().risk_lines.filter((r) => r.kind === "redacted").length;
                    return (
                      <View
                        testID={`memory-import-item-${item().id}`}
                        style={G2}
                        class={`rounded-[10px] border px-3 py-2.5 gap-1.5 ${
                          item().blocked
                            ? "bg-destructive/8 border-destructive/35"
                            : "bg-surface border-border"
                        }`}
                      >
                        <View class="flex-row items-center justify-between gap-2">
                          <Button
                            testID={`memory-import-toggle-${item().id}`}
                            disabled={item().blocked}
                            style={MOTION.press}
                            class="flex-row items-center gap-2 flex-1 min-w-0"
                            onPress={() => {
                              if (!item().blocked) toggleItemSelection(item().id);
                            }}
                          >
                            <View
                              class={`w-4 h-4 rounded-[4px] border items-center justify-center shrink-0 ${
                                item().blocked
                                  ? "border-destructive bg-destructive/15"
                                  : isChecked()
                                    ? "border-primary bg-primary"
                                    : "border-outline bg-background"
                              }`}
                            >
                              <If when={isChecked()}>
                                <Text class="text-[10px] font-bold text-primary-foreground">✓</Text>
                              </If>
                            </View>
                            <Text class="text-xs font-medium text-foreground truncate">
                              {item().title}
                            </Text>
                          </Button>

                          <View class="flex-row items-center gap-1.5 shrink-0">
                            <If when={item().truncated}>
                              <ToneBadge label="已截断" tone="warning" />
                            </If>
                            <If
                              when={item().blocked}
                              else={
                                <If
                                  when={redactedCount() > 0}
                                  else={
                                    <ToneBadge
                                      label={t("memory.import.safeBadge")}
                                      tone="success"
                                    />
                                  }
                                >
                                  <ToneBadge
                                    label={t("memory.import.redactedBadge", {
                                      count: String(redactedCount()),
                                    })}
                                    tone="danger"
                                  />
                                </If>
                              }
                            >
                              <ToneBadge
                                label={t("memory.import.blockedBadge")}
                                tone="danger"
                              />
                            </If>
                          </View>
                        </View>

                        <Text class="text-[11px] font-mono text-ink-tertiary truncate">
                          {item().source_path}
                        </Text>

                        <If when={item().truncated}>
                          <Text
                            testID={`memory-import-truncated-${item().id}`}
                            class="text-[11px] text-attention"
                          >
                            {item().truncation_notice || t("memory.import.truncatedNotice")}
                          </Text>
                        </If>

                        {/* Highlight risk lines (redacted / blocked) in crisp destructive tone */}
                        <If when={item().risk_lines.length > 0}>
                          <View
                            testID={`memory-import-risks-${item().id}`}
                            class="gap-1 pt-0.5"
                          >
                            <Each of={item().risk_lines} key={(r) => `${r.line_number}-${r.kind}`}>
                              {(risk) => (
                                <View
                                  style={G2}
                                  class="rounded-[6px] bg-destructive/12 border border-destructive/30 px-2.5 py-1 gap-0.5"
                                >
                                  <Text class="text-[11px] font-medium text-destructive tabular-nums">
                                    {risk().kind === "blocked"
                                      ? t("memory.import.riskLineBlocked", {
                                          line: String(risk().line_number),
                                        })
                                      : t("memory.import.riskLineRedacted", {
                                          line: String(risk().line_number),
                                        })}
                                  </Text>
                                  <Text class="text-[11px] font-mono text-destructive truncate">
                                    {risk().preview}
                                  </Text>
                                </View>
                              )}
                            </Each>
                          </View>
                        </If>
                      </View>
                    );
                  }}
                </Each>
              </View>
            )}
          </Each>
        </Scroll>
      </If>
    </ToneDialog>
  );
}

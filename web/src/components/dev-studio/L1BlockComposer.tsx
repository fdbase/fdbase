import { ArrowDown, ArrowUp, LayoutGrid, Plus, RotateCcw, Trash2 } from "lucide-react";
import { type KeyboardEvent, useMemo, useState } from "react";

import { ToneArtifactCanvas } from "@/components/tone/artifact-canvas";
import { ToneTokenMeter } from "@/components/tone/token-meter";
import { ToneAlert } from "@/components/ui/alert";
import {
  ToneApprovalCard,
  type ToneApprovalParameter,
  type ToneApprovalRiskLevel,
} from "@/components/ui/approval-card";
import { ToneBadge, type ToneBadgeTone } from "@/components/ui/badge";
import { ToneButton } from "@/components/ui/button";
import { ToneCallout } from "@/components/ui/callout";
import { ToneField } from "@/components/ui/field";
import { TONE_ICON_STROKE } from "@/components/ui/icons";
import { ToneInput } from "@/components/ui/input";
import { ToneKpiCard } from "@/components/ui/kpi-card";
import { ToneSelect, type ToneSelectOption } from "@/components/ui/select";
import {
  ToneTable,
  ToneTableBody,
  ToneTableCell,
  ToneTableHead,
  ToneTableHeader,
  ToneTableRow,
} from "@/components/ui/table";
import { type ToneTabItem, ToneTabs } from "@/components/ui/tabs";
import { ToneTextarea } from "@/components/ui/textarea";
import { toneToast } from "@/components/ui/toaster";
import { ToneToolbar, ToneToolbarButton } from "@/components/ui/toolbar";
import { useOpsT } from "@/lib/api-ops";
import { formatHumanError } from "@/lib/human-error";
import { useI18n } from "@/lib/i18n";
import type { DevAppItem } from "@/types";

export interface MetricStripItem {
  label: string;
  value: string;
  delta?: string;
  tone?: ToneBadgeTone;
  spark?: number[];
}

export interface MetricStripBlock {
  type: "MetricStrip";
  title?: string;
  items: MetricStripItem[];
}

export interface DataGridBlock {
  type: "DataGridBlock";
  title?: string;
  columns: string[];
  rows: Array<Array<string | number | boolean | null>>;
}

export interface ApprovalActionBlock {
  type: "ApprovalActionCard";
  title: string;
  riskLevel?: ToneApprovalRiskLevel;
  scope?: string[];
  parameters?: ToneApprovalParameter[];
}

export type ToneIRBlock = MetricStripBlock | DataGridBlock | ApprovalActionBlock;

export interface ToneBlocksDocument {
  schemaVersion?: string;
  title?: string;
  blocks: ToneIRBlock[];
}

function getPresetTradeDoc(locale: string): ToneBlocksDocument {
  if (locale === "zh") {
    return {
      schemaVersion: "1.0",
      title: "Q2 外贸报价与毛利看板",
      blocks: [
        {
          type: "MetricStrip",
          items: [
            {
              label: "有效报价单",
              value: "42",
              delta: "+14%",
              tone: "success",
              spark: [18, 22, 20, 29, 34, 38, 42],
            },
            {
              label: "平均毛利率",
              value: "23.4%",
              delta: "+1.8 百分点",
              tone: "info",
              spark: [19, 20, 21, 21.5, 22.1, 22.8, 23.4],
            },
            {
              label: "低毛利预警",
              value: "2",
              delta: "待复核",
              tone: "warning",
              spark: [5, 4, 4, 3, 2, 3, 2],
            },
          ],
        },
        {
          type: "DataGridBlock",
          title: "待处理客户报价",
          columns: ["报价单号", "客户名称", "金额 (USD)", "毛利率", "状态"],
          rows: [
            ["QT-2026-081", "北欧光伏设备", "$148,500", "24.2%", "就绪"],
            ["QT-2026-082", "海航船务集团", "$92,000", "16.8%", "预警"],
            ["QT-2026-083", "莱茵工业科技", "$210,400", "26.1%", "就绪"],
          ],
        },
        {
          type: "ApprovalActionCard",
          title: "审批海航船务集团低于红线毛利折扣",
          riskLevel: "medium",
          scope: ["报价/QT-2026-082", "毛利红线:18%"],
          parameters: [
            { key: "折扣比例", value: "6.5%" },
            { key: "折后毛利", value: "16.8%" },
          ],
        },
      ],
    };
  }
  return {
    schemaVersion: "1.0",
    title: "Q2 Export Quote & Margin Console",
    blocks: [
      {
        type: "MetricStrip",
        items: [
          {
            label: "Active Quotes",
            value: "42",
            delta: "+14%",
            tone: "success",
            spark: [18, 22, 20, 29, 34, 38, 42],
          },
          {
            label: "Avg Gross Margin",
            value: "23.4%",
            delta: "+1.8 pts",
            tone: "info",
            spark: [19, 20, 21, 21.5, 22.1, 22.8, 23.4],
          },
          {
            label: "Margin Floor Alerts",
            value: "2",
            delta: "Needs Review",
            tone: "warning",
            spark: [5, 4, 4, 3, 2, 3, 2],
          },
        ],
      },
      {
        type: "DataGridBlock",
        title: "Pending Customer Quotes",
        columns: ["Quote ID", "Customer", "Amount (USD)", "Margin", "Status"],
        rows: [
          ["QT-2026-081", "Nordic Solar GmbH", "$148,500", "24.2%", "ready"],
          ["QT-2026-082", "Apex Marine SG", "$92,000", "16.8%", "warning"],
          ["QT-2026-083", "Rhein Tech AG", "$210,400", "26.1%", "ready"],
        ],
      },
      {
        type: "ApprovalActionCard",
        title: "Approve Below-Floor Discount for Apex Marine SG",
        riskLevel: "medium",
        scope: ["quotes/QT-2026-082", "margin-floor:18%"],
        parameters: [
          { key: "discount_pct", value: "6.5%" },
          { key: "effective_margin", value: "16.8%" },
        ],
      },
    ],
  };
}

function getPresetOpsDoc(locale: string): ToneBlocksDocument {
  if (locale === "zh") {
    return {
      schemaVersion: "1.0",
      title: "生产发布与合规门禁",
      blocks: [
        {
          type: "MetricStrip",
          items: [
            {
              label: "托管应用",
              value: "8",
              delta: "全部健康",
              tone: "success",
              spark: [4, 5, 5, 6, 7, 8, 8],
            },
            {
              label: "P95 延迟",
              value: "42 ms",
              delta: "-11%",
              tone: "info",
              spark: [65, 58, 54, 50, 48, 45, 42],
            },
            {
              label: "安全拦截 (7天)",
              value: "3",
              delta: "0 越权",
              tone: "neutral",
              spark: [1, 0, 1, 0, 0, 1, 0],
            },
          ],
        },
        {
          type: "ApprovalActionCard",
          title: "发布 quote-dashboard v1.2.0 至生产环境",
          riskLevel: "high",
          scope: ["app:quote-dashboard", "schema:app_quote_dashboard"],
          parameters: [
            { key: "回滚版本", value: "v1.1.0" },
            { key: "规范巡检", value: "0 违规" },
          ],
        },
      ],
    };
  }
  return {
    schemaVersion: "1.0",
    title: "Production Release & Compliance Gate",
    blocks: [
      {
        type: "MetricStrip",
        items: [
          {
            label: "Hosted Apps",
            value: "8",
            delta: "All Healthy",
            tone: "success",
            spark: [4, 5, 5, 6, 7, 8, 8],
          },
          {
            label: "P95 Latency",
            value: "42 ms",
            delta: "-11%",
            tone: "info",
            spark: [65, 58, 54, 50, 48, 45, 42],
          },
          {
            label: "Security Blocks (7d)",
            value: "3",
            delta: "0 Breaches",
            tone: "neutral",
            spark: [1, 0, 1, 0, 0, 1, 0],
          },
        ],
      },
      {
        type: "ApprovalActionCard",
        title: "Promote quote-dashboard v1.2.0 to Production",
        riskLevel: "high",
        scope: ["app:quote-dashboard", "schema:app_quote_dashboard"],
        parameters: [
          { key: "rollback_target", value: "v1.1.0" },
          { key: "tone_audit", value: "0 violations" },
        ],
      },
    ],
  };
}

function resolveKpiDeltaTone(tone?: ToneBadgeTone): "success" | "danger" | "neutral" {
  if (tone === "destructive" || tone === "warning") return "danger";
  if (tone === "success" || tone === "info") return "success";
  return "neutral";
}

export interface L1BlockComposerProps {
  editingApp?: DevAppItem | null;
  initialDoc?: ToneBlocksDocument | null;
  onSaveAsApp: (doc: ToneBlocksDocument) => void;
  onPublishAppUpdate?: (app: DevAppItem, doc: ToneBlocksDocument) => void;
  onExitEditing?: () => void;
}

type ComposerMode = "visual" | "json";

export function L1BlockComposer({
  editingApp,
  initialDoc,
  onSaveAsApp,
  onPublishAppUpdate,
  onExitEditing,
}: L1BlockComposerProps) {
  const { toneLocale, t } = useI18n();
  const tOps = useOpsT();

  const [mode, setMode] = useState<ComposerMode>("visual");
  const [presetKey, setPresetKey] = useState<"trade" | "ops">("trade");
  const [customDoc, setCustomDoc] = useState<ToneBlocksDocument | null>(() => initialDoc ?? null);
  const [rawJsonDraft, setRawJsonDraft] = useState<string | null>(null);
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [removedBlock, setRemovedBlock] = useState<{ index: number; block: ToneIRBlock } | null>(
    null,
  );
  const [previewApprovals, setPreviewApprovals] = useState<
    Record<number, "pending" | "approved" | "rejected">
  >({});

  const doc = useMemo<ToneBlocksDocument>(() => {
    if (customDoc) return customDoc;
    return presetKey === "ops" ? getPresetOpsDoc(toneLocale) : getPresetTradeDoc(toneLocale);
  }, [customDoc, presetKey, toneLocale]);

  const jsonText = rawJsonDraft ?? JSON.stringify(doc, null, 2);

  const modeOptions = useMemo<ReadonlyArray<ToneTabItem<ComposerMode>>>(
    () => [
      { value: "visual", label: tOps("ops.devStudio.l1.modeVisual") },
      { value: "json", label: tOps("ops.devStudio.l1.modeJson") },
    ],
    [tOps],
  );

  const riskOptions = useMemo<ReadonlyArray<ToneSelectOption>>(
    () => [
      { value: "low", label: tOps("ops.workflows.risk.low") },
      { value: "medium", label: tOps("ops.workflows.risk.medium") },
      { value: "high", label: tOps("ops.workflows.risk.high") },
    ],
    [tOps],
  );

  function commitDoc(next: ToneBlocksDocument) {
    setCustomDoc(next);
    setRawJsonDraft(null);
    setJsonError(null);
  }

  function loadPreset(nextPreset: "trade" | "ops") {
    setPresetKey(nextPreset);
    setCustomDoc(null);
    setRawJsonDraft(null);
    setJsonError(null);
    setPreviewApprovals({});
  }

  function handleJsonChange(value: string) {
    setRawJsonDraft(value);
    try {
      const parsed = JSON.parse(value) as Partial<ToneBlocksDocument>;
      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.blocks)) {
        setJsonError(t("devStudio.l1.jsonBlocksRequired"));
        return;
      }
      setCustomDoc({
        schemaVersion: parsed.schemaVersion || "1.0",
        title: typeof parsed.title === "string" ? parsed.title : undefined,
        blocks: parsed.blocks as ToneIRBlock[],
      });
      setJsonError(null);
    } catch (err) {
      setJsonError(formatHumanError(err, t, "humanError.validation.generic").message);
    }
  }

  function updateBlock(index: number, nextBlock: ToneIRBlock) {
    const blocks = doc.blocks.map((b, i) => (i === index ? nextBlock : b));
    commitDoc({ ...doc, blocks });
  }

  function moveBlock(index: number, delta: -1 | 1) {
    const target = index + delta;
    if (target < 0 || target >= doc.blocks.length) return;
    const blocks = [...doc.blocks];
    const [moved] = blocks.splice(index, 1);
    blocks.splice(target, 0, moved);
    commitDoc({ ...doc, blocks });
  }

  function removeBlock(index: number) {
    const target = doc.blocks[index];
    if (!target) return;
    setRemovedBlock({ index, block: target });
    commitDoc({ ...doc, blocks: doc.blocks.filter((_, i) => i !== index) });
  }

  function undoRemoveBlock() {
    if (!removedBlock) return;
    const blocks = [...doc.blocks];
    const insertAt = Math.min(removedBlock.index, blocks.length);
    blocks.splice(insertAt, 0, removedBlock.block);
    commitDoc({ ...doc, blocks });
    setRemovedBlock(null);
  }

  function guardImeEnter(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter" && (e.nativeEvent.isComposing || e.keyCode === 229)) {
      e.preventDefault();
    }
  }

  function appendBlock(kind: ToneIRBlock["type"]) {
    const isZh = toneLocale === "zh";
    const block: ToneIRBlock =
      kind === "MetricStrip"
        ? {
            type: "MetricStrip",
            items: [
              { label: isZh ? "核心指标" : "Metric", value: "0", delta: "+0%", tone: "neutral" },
            ],
          }
        : kind === "DataGridBlock"
          ? {
              type: "DataGridBlock",
              title: isZh ? "业务明细" : "Records",
              columns: isZh ? ["编号", "名称", "状态"] : ["ID", "Name", "Status"],
              rows: [isZh ? ["REC-01", "示例项", "就绪"] : ["REC-01", "Item A", "ready"]],
            }
          : {
              type: "ApprovalActionCard",
              title: isZh ? "待审批事项" : "Review Action",
              riskLevel: "medium",
              scope: ["workspace"],
              parameters: [],
            };
    commitDoc({ ...doc, blocks: [...doc.blocks, block] });
  }

  return (
    <section
      id="l1-block-composer"
      className="min-w-0 max-w-full space-y-4 border-t border-[var(--tone-border)] pt-5"
    >
      <div className="flex min-w-0 flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div className="flex min-w-0 flex-wrap items-start gap-2.5">
          <h2 className="flex items-center gap-2 text-[length:var(--tone-text-base)] font-semibold tracking-[var(--tone-tracking-heading)] text-[var(--tone-ink)]">
            <LayoutGrid
              className="h-4 w-4 shrink-0 text-[var(--tone-ink-secondary)]"
              strokeWidth={TONE_ICON_STROKE}
              absoluteStrokeWidth
            />
            {t("devStudio.blocks.title")}
          </h2>
          {editingApp && (
            <ToneBadge tone="info" className="font-mono">
              {tOps("ops.devStudio.l1.editingBanner", { name: editingApp.name })}
            </ToneBadge>
          )}
          <div className="tone-no-scrollbar min-w-0 max-w-full overflow-x-auto">
            <ToneTabs
              size="sm"
              items={modeOptions}
              value={mode}
              onChange={setMode}
              aria-label={t("devStudio.blocks.title")}
              locale={toneLocale}
              rootClassName="max-w-full"
            />
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <ToneButton variant="ghost" size="xs" onClick={() => loadPreset("trade")}>
            {t("devStudio.blocks.presetTrade")}
          </ToneButton>
          <ToneButton variant="ghost" size="xs" onClick={() => loadPreset("ops")}>
            {t("devStudio.blocks.presetOps")}
          </ToneButton>
          {editingApp && onExitEditing && (
            <ToneButton variant="ghost" size="xs" onClick={onExitEditing}>
              {tOps("ops.devStudio.l1.exitEdit")}
            </ToneButton>
          )}
          {editingApp && onPublishAppUpdate ? (
            <>
              <ToneButton
                variant="ghost"
                size="xs"
                disabled={Boolean(jsonError) || doc.blocks.length === 0}
                onClick={() => onSaveAsApp(doc)}
              >
                {tOps("ops.devStudio.l1.saveAsNew")}
              </ToneButton>
              <ToneButton
                variant="secondary"
                size="xs"
                disabled={Boolean(jsonError) || doc.blocks.length === 0}
                onClick={() => onPublishAppUpdate(editingApp, doc)}
              >
                {tOps("ops.devStudio.l1.publishUpdate")}
              </ToneButton>
            </>
          ) : (
            <ToneButton
              variant="secondary"
              size="xs"
              disabled={Boolean(jsonError) || doc.blocks.length === 0}
              onClick={() => onSaveAsApp(doc)}
            >
              {t("devStudio.blocks.saveAsApp")}
            </ToneButton>
          )}
        </div>
      </div>

      <div className="grid min-w-0 gap-5 lg:grid-cols-12 lg:items-start">
        {/* Left Inspector / Editor */}
        <div className="min-w-0 space-y-3 lg:col-span-5">
          {mode === "visual" ? (
            <>
              <ToneField controlId="l1-doc-title" label={tOps("ops.devStudio.l1.docTitle")}>
                <ToneInput
                  id="l1-doc-title"
                  size="sm"
                  value={doc.title ?? ""}
                  onChange={(e) => commitDoc({ ...doc, title: e.target.value })}
                  onKeyDown={guardImeEnter}
                />
              </ToneField>

              <ToneToolbar
                wrap
                aria-label={t("devStudio.blocks.title")}
                locale={toneLocale}
                className="w-full max-w-full border-0 bg-[var(--tone-bg-subtle)] shadow-none"
              >
                <ToneToolbarButton onClick={() => appendBlock("MetricStrip")}>
                  <Plus
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {tOps("ops.devStudio.l1.addMetricStrip")}
                </ToneToolbarButton>
                <ToneToolbarButton onClick={() => appendBlock("DataGridBlock")}>
                  <Plus
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {tOps("ops.devStudio.l1.addDataGrid")}
                </ToneToolbarButton>
                <ToneToolbarButton onClick={() => appendBlock("ApprovalActionCard")}>
                  <Plus
                    className="h-3.5 w-3.5"
                    strokeWidth={TONE_ICON_STROKE}
                    absoluteStrokeWidth
                  />
                  {tOps("ops.devStudio.l1.addApprovalCard")}
                </ToneToolbarButton>
              </ToneToolbar>

              {removedBlock && (
                <ToneCallout
                  tone="neutral"
                  title={null}
                  action={
                    <ToneButton variant="secondary" size="xs" onClick={undoRemoveBlock}>
                      <RotateCcw
                        className="h-3.5 w-3.5"
                        strokeWidth={TONE_ICON_STROKE}
                        absoluteStrokeWidth
                      />
                      {t("devStudio.l1.undoRemove")}
                    </ToneButton>
                  }
                  locale={toneLocale}
                >
                  <span className="text-[length:var(--tone-text-xs)]">
                    {t("devStudio.l1.removedBlock", { type: removedBlock.block.type })}
                  </span>
                </ToneCallout>
              )}

              {doc.blocks.length === 0 ? (
                <p className="py-4 text-[length:var(--tone-text-sm)] text-[var(--tone-ink-muted)]">
                  {tOps("ops.devStudio.l1.noBlocks")}
                </p>
              ) : (
                <div className="space-y-2.5">
                  {doc.blocks.map((block, idx) => (
                    <div
                      key={`editor-${block.type}-${idx}`}
                      className="space-y-2.5 rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-subtle)] p-3"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-sans tone-tabular text-[length:var(--tone-text-xs)] font-semibold text-[var(--tone-ink)]">
                          {idx + 1}. {block.type}
                        </span>
                        <div className="flex items-center gap-1">
                          <ToneButton
                            variant="ghost"
                            size="icon-sm"
                            className="tone-touch-target"
                            disabled={idx === 0}
                            aria-label={`${tOps("ops.devStudio.l1.moveUp")} #${idx + 1}`}
                            onClick={() => moveBlock(idx, -1)}
                          >
                            <ArrowUp
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          </ToneButton>
                          <ToneButton
                            variant="ghost"
                            size="icon-sm"
                            className="tone-touch-target"
                            disabled={idx === doc.blocks.length - 1}
                            aria-label={`${tOps("ops.devStudio.l1.moveDown")} #${idx + 1}`}
                            onClick={() => moveBlock(idx, 1)}
                          >
                            <ArrowDown
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          </ToneButton>
                          <ToneButton
                            variant="ghost"
                            size="icon-sm"
                            className="tone-touch-target"
                            aria-label={`${tOps("ops.devStudio.l1.removeBlock")} #${idx + 1}`}
                            onClick={() => removeBlock(idx)}
                          >
                            <Trash2
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                          </ToneButton>
                        </div>
                      </div>

                      {block.type === "MetricStrip" && (
                        <div className="min-w-0 space-y-2">
                          {block.items.map((item, mIdx) => (
                            <div
                              key={mIdx}
                              className="grid min-w-0 grid-cols-2 gap-1.5 sm:grid-cols-12"
                            >
                              <div className="col-span-2 min-w-0 sm:col-span-5">
                                <ToneInput
                                  size="sm"
                                  value={item.label}
                                  placeholder={tOps("ops.devStudio.l1.metricLabel")}
                                  aria-label={tOps("ops.devStudio.l1.metricLabel")}
                                  onKeyDown={guardImeEnter}
                                  onChange={(e) => {
                                    const items = block.items.map((it, i) =>
                                      i === mIdx ? { ...it, label: e.target.value } : it,
                                    );
                                    updateBlock(idx, { ...block, items });
                                  }}
                                />
                              </div>
                              <div className="col-span-1 min-w-0 sm:col-span-3">
                                <ToneInput
                                  size="sm"
                                  value={item.value}
                                  placeholder={tOps("ops.devStudio.l1.metricValue")}
                                  aria-label={tOps("ops.devStudio.l1.metricValue")}
                                  onKeyDown={guardImeEnter}
                                  onChange={(e) => {
                                    const items = block.items.map((it, i) =>
                                      i === mIdx ? { ...it, value: e.target.value } : it,
                                    );
                                    updateBlock(idx, { ...block, items });
                                  }}
                                />
                              </div>
                              <div className="col-span-1 min-w-0 sm:col-span-4">
                                <ToneInput
                                  size="sm"
                                  value={item.delta ?? ""}
                                  placeholder={tOps("ops.devStudio.l1.metricDelta")}
                                  aria-label={tOps("ops.devStudio.l1.metricDelta")}
                                  onKeyDown={guardImeEnter}
                                  onChange={(e) => {
                                    const items = block.items.map((it, i) =>
                                      i === mIdx ? { ...it, delta: e.target.value } : it,
                                    );
                                    updateBlock(idx, { ...block, items });
                                  }}
                                />
                              </div>
                            </div>
                          ))}
                          <ToneButton
                            variant="ghost"
                            size="xs"
                            onClick={() =>
                              updateBlock(idx, {
                                ...block,
                                items: [
                                  ...block.items,
                                  {
                                    label: toneLocale === "zh" ? "指标" : "KPI",
                                    value: "0",
                                    delta: "",
                                    tone: "neutral",
                                  },
                                ],
                              })
                            }
                          >
                            <Plus
                              className="h-3.5 w-3.5"
                              strokeWidth={TONE_ICON_STROKE}
                              absoluteStrokeWidth
                            />
                            {tOps("ops.devStudio.l1.addMetric")}
                          </ToneButton>
                        </div>
                      )}

                      {block.type === "DataGridBlock" && (
                        <div className="space-y-2">
                          <ToneInput
                            size="sm"
                            value={block.title ?? ""}
                            placeholder={tOps("ops.devStudio.l1.gridTitle")}
                            aria-label={tOps("ops.devStudio.l1.gridTitle")}
                            onKeyDown={guardImeEnter}
                            onChange={(e) => updateBlock(idx, { ...block, title: e.target.value })}
                          />
                          <ToneInput
                            size="sm"
                            value={block.columns.join(", ")}
                            placeholder={tOps("ops.devStudio.l1.gridColumns")}
                            aria-label={tOps("ops.devStudio.l1.gridColumns")}
                            onKeyDown={guardImeEnter}
                            onChange={(e) => {
                              const columns = e.target.value
                                .split(",")
                                .map((s) => s.trim())
                                .filter(Boolean);
                              updateBlock(idx, { ...block, columns });
                            }}
                          />
                          <ToneTextarea
                            rows={3}
                            value={block.rows.map((r) => r.join(", ")).join("\n")}
                            placeholder={tOps("ops.devStudio.l1.gridRowsCsv")}
                            aria-label={tOps("ops.devStudio.l1.gridRowsCsv")}
                            className="font-mono! sm:text-[length:var(--tone-text-xs)]"
                            onChange={(e) => {
                              const rows = e.target.value
                                .split("\n")
                                .filter((line) => line.trim().length > 0)
                                .map((line) => line.split(",").map((cell) => cell.trim()));
                              updateBlock(idx, { ...block, rows });
                            }}
                          />
                        </div>
                      )}

                      {block.type === "ApprovalActionCard" && (
                        <div className="space-y-2">
                          <ToneInput
                            size="sm"
                            value={block.title}
                            placeholder={tOps("ops.devStudio.l1.approvalTitle")}
                            aria-label={tOps("ops.devStudio.l1.approvalTitle")}
                            onKeyDown={guardImeEnter}
                            onChange={(e) => updateBlock(idx, { ...block, title: e.target.value })}
                          />
                          <div className="grid gap-2 sm:grid-cols-2">
                            <ToneSelect
                              size="sm"
                              value={block.riskLevel || "medium"}
                              onValueChange={(v) =>
                                updateBlock(idx, {
                                  ...block,
                                  riskLevel: v as ToneApprovalRiskLevel,
                                })
                              }
                              options={riskOptions}
                              aria-label={tOps("ops.devStudio.l1.approvalRisk")}
                            />
                            <ToneInput
                              size="sm"
                              value={(block.scope ?? []).join(", ")}
                              placeholder={tOps("ops.devStudio.l1.approvalScope")}
                              aria-label={tOps("ops.devStudio.l1.approvalScope")}
                              onKeyDown={guardImeEnter}
                              onChange={(e) =>
                                updateBlock(idx, {
                                  ...block,
                                  scope: e.target.value
                                    .split(",")
                                    .map((s) => s.trim())
                                    .filter(Boolean),
                                })
                              }
                            />
                          </div>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </>
          ) : (
            <ToneField controlId="tone-ir-editor" label={t("devStudio.blocks.jsonLabel")}>
              <ToneTextarea
                id="tone-ir-editor"
                rows={18}
                value={jsonText}
                onChange={(e) => handleJsonChange(e.target.value)}
                className="tone-scrollbar min-h-[320px] font-mono! leading-relaxed sm:text-[length:var(--tone-text-xs)]"
              />
            </ToneField>
          )}
        </div>

        {/* Right Live Preview via Official ToneArtifactCanvas */}
        <div className="min-w-0 space-y-3 lg:col-span-7">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-[length:var(--tone-text-sm)] font-medium text-[var(--tone-ink-secondary)]">
              {t("devStudio.blocks.previewLabel")}
            </span>
            <ToneTokenMeter
              usedTokens={Math.max(1, Math.ceil(jsonText.length / 4))}
              maxTokens={8192}
              model="Tone IR"
              locale={toneLocale}
            />
          </div>

          {jsonError ? (
            <ToneAlert
              tone="destructive"
              title={toneLocale === "zh" ? "JSON 结构无效" : "Invalid JSON Schema"}
            >
              {t("devStudio.blocks.invalidJson", { error: jsonError })}
            </ToneAlert>
          ) : doc.blocks.length === 0 ? (
            <ToneCallout tone="info" title={null} locale={toneLocale}>
              {t("devStudio.blocks.emptyBlocks")}
            </ToneCallout>
          ) : (
            <ToneArtifactCanvas
              title={doc.title || t("devStudio.blocks.previewLabel")}
              typeLabel={`Tone IR v${doc.schemaVersion || "1.0"}`}
              viewMode={mode === "json" ? "code" : "preview"}
              onViewModeChange={(nextMode) => {
                if (nextMode === "code") setMode("json");
                else if (nextMode === "preview") setMode("visual");
              }}
              code={jsonText}
              language="json"
              filename="l1-app.tone.json"
              locale={toneLocale}
              preview={
                <div className="min-w-0 max-w-full space-y-4">
                  {doc.blocks.map((block, blockIdx) => {
                    if (block.type === "MetricStrip" && Array.isArray(block.items)) {
                      return (
                        <div
                          key={`metric-${blockIdx}`}
                          className="grid min-w-0 grid-cols-2 gap-2.5 sm:gap-3"
                        >
                          {block.items.map((metric, mIdx) => (
                            <ToneKpiCard
                              key={`${metric.label}-${mIdx}`}
                              label={metric.label}
                              value={metric.value}
                              delta={metric.delta}
                              deltaTone={resolveKpiDeltaTone(metric.tone)}
                              sparkline={Array.isArray(metric.spark) ? metric.spark : undefined}
                              animateNumber={false}
                              locale={toneLocale}
                              className="min-w-0 p-3 sm:p-4 [&_.tone-tabular>div>span:first-child]:text-[length:var(--tone-text-lg)] sm:[&_.tone-tabular>div>span:first-child]:text-[length:var(--tone-text-xl)]"
                            />
                          ))}
                        </div>
                      );
                    }

                    if (
                      block.type === "DataGridBlock" &&
                      Array.isArray(block.columns) &&
                      Array.isArray(block.rows)
                    ) {
                      return (
                        <div
                          key={`grid-${blockIdx}`}
                          className="min-w-0 max-w-full overflow-hidden rounded-[var(--tone-radius-md)] bg-[var(--tone-bg-surface)]"
                        >
                          {block.title && (
                            <div className="border-b border-[var(--tone-border)] px-3.5 py-2.5 text-[length:var(--tone-text-sm)] font-semibold text-[var(--tone-ink)]">
                              {block.title}
                            </div>
                          )}
                          <div className="min-w-0 max-w-full overflow-x-auto">
                            <ToneTable bordered={false} density="compact">
                              <ToneTableHeader>
                                <ToneTableRow>
                                  {block.columns.map((col, cIdx) => (
                                    <ToneTableHead key={`${col}-${cIdx}`}>{col}</ToneTableHead>
                                  ))}
                                </ToneTableRow>
                              </ToneTableHeader>
                              <ToneTableBody>
                                {block.rows.map((row, rIdx) => (
                                  <ToneTableRow key={rIdx}>
                                    {block.columns.map((_, cIdx) => {
                                      const cell = row[cIdx];
                                      const str =
                                        cell === null || cell === undefined ? "" : String(cell);
                                      return (
                                        <ToneTableCell
                                          key={cIdx}
                                          className="tone-tabular whitespace-nowrap"
                                        >
                                          {str === "ready" ||
                                          str === "approved" ||
                                          str === "就绪" ||
                                          str === "已批准" ? (
                                            <ToneBadge tone="neutral">{str}</ToneBadge>
                                          ) : str === "warning" ||
                                            str === "pending" ||
                                            str === "预警" ||
                                            str === "待处理" ? (
                                            <ToneBadge tone="warning">{str}</ToneBadge>
                                          ) : (
                                            str
                                          )}
                                        </ToneTableCell>
                                      );
                                    })}
                                  </ToneTableRow>
                                ))}
                              </ToneTableBody>
                            </ToneTable>
                          </div>
                        </div>
                      );
                    }

                    if (block.type === "ApprovalActionCard") {
                      const status = previewApprovals[blockIdx] ?? "pending";
                      return (
                        <ToneApprovalCard
                          key={`approval-${blockIdx}`}
                          title={block.title || "Approval Required"}
                          riskLevel={block.riskLevel || "medium"}
                          scope={block.scope ?? []}
                          parameters={block.parameters ?? []}
                          status={status}
                          locale={toneLocale}
                          onApprove={() => {
                            setPreviewApprovals((prev) => ({
                              ...prev,
                              [blockIdx]: "approved",
                            }));
                            toneToast.success(t("devStudio.blocks.previewApproved"));
                          }}
                          onReject={() => {
                            setPreviewApprovals((prev) => ({
                              ...prev,
                              [blockIdx]: "rejected",
                            }));
                            toneToast.info(t("devStudio.blocks.previewRejected"));
                          }}
                        />
                      );
                    }

                    return null;
                  })}
                </div>
              }
            />
          )}
        </div>
      </div>
    </section>
  );
}

export default L1BlockComposer;

/**
 * AssetPreviewPane — Right-hand split preview pane for workspace assets referenced in chat
 * (`page` Markdown via `TextView`, compact monochrome `table` with `tabular-nums`, and
 * monospace `file`/`code` with `tabular-nums` line numbers, `focusLine`/`focusEndLine`/
 * `focusRequestId` scroll-to-center + 1.8s highlight flash, and one-click "View Uncommitted Diff"
 * jump to `DiffInspectorPane` when dirty — ZC-19).
 */
import {
  cleanup,
  Clipboard,
  effect,
  type JSX,
  reduceMotion,
  Scroll,
  type ScrollRef,
  signal,
  Text,
  View,
} from "nsh";
import { Button, TextView } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import { typographyPrefs } from "../../lib/store";
import { resolveMonoFontFamily } from "../../lib/typography";
import { FileTypeIcon, ToneButton, ToneEmpty, ToneIcon } from "../../ui";
import { AGENT_MOTION, G2 } from "./motionPresets";

export type PreviewAssetKind = "page" | "table" | "file" | "code";
export type PreviewTableCellValue = string | number | boolean | null | undefined;
export type PreviewTableRow = Record<string, PreviewTableCellValue>;
export interface PreviewTableColumn {
  key: string;
  label: string;
  align?: "left" | "right";
}

export interface PreviewAssetItem {
  uri: string;
  kind: PreviewAssetKind;
  id: string;
  title: string;
  subtitle?: string | null;
  content?: string | null;
  language?: string | null;
  columns?: PreviewTableColumn[];
  rows?: PreviewTableRow[];
  totalRows?: number;
  sizeBytes?: number | null;
  updatedAt?: string | null;
  /** Optional repo-relative path for local file previews. */
  relPath?: string | null;
  /** Optional dirty flag indicating uncommitted Git edits on this file. */
  dirty?: boolean;
}

export interface AssetPreviewPaneProps {
  asset: PreviewAssetItem | null;
  loading?: boolean;
  error?: string | null;
  /** 1-based start line to focus, scroll to center, and flash highlight (ZC-19). */
  focusLine?: number | null;
  /** Optional 1-based inclusive end line for range highlight (e.g. `#L30-L35`). */
  focusEndLine?: number | null;
  /** Monotonic trigger ID so repeated clicks on the same line re-scroll & re-flash 1.8s highlight. */
  focusRequestId?: number;
  /** Marks the previewed file as having uncommitted Git changes. */
  isDirty?: boolean;
  /** One-click jump to `DiffInspectorPane` (passes the asset and active focus line). */
  onViewUncommittedDiff?: (asset: PreviewAssetItem, revealLine?: number | null) => void;
  onRetry?: () => void;
  onRefresh?: () => void;
  onOpenInWorkspace?: (asset: PreviewAssetItem) => void;
  onCopy?: (text: string, asset: PreviewAssetItem) => void;
  testIDPrefix?: string;
}

export const FOCUS_HIGHLIGHT_DURATION_MS = 1800;

interface CodeLineEntry {
  lineNum: number;
  text: string;
}

function formatCellValue(value: PreviewTableCellValue): string {
  if (value === null || value === undefined) return "—";
  return typeof value === "boolean" ? (value ? "✓" : "—") : String(value);
}

function buildAssetCopyText(asset: PreviewAssetItem): string {
  if (asset.kind === "table" && asset.columns && asset.columns.length > 0) {
    const cols = asset.columns;
    const header = cols.map((c) => c.label).join("\t");
    const lines = (asset.rows ?? []).map((r) =>
      cols.map((c) => formatCellValue(r[c.key])).join("\t"),
    );
    return [header, ...lines].join("\n");
  }
  return asset.content ?? asset.uri;
}

async function copyTextSafe(text: string): Promise<void> {
  try {
    if (typeof Clipboard.writeText === "function") await Clipboard.writeText(text);
    else if (typeof Clipboard.write === "function") await Clipboard.write({ text });
  } catch {
    // keep UI feedback intact in headless test runners without OS clipboard
  }
}

function AssetTableBody(props: {
  asset: PreviewAssetItem;
  prefix: string;
  isEn: boolean;
}): JSX.Element {
  const rowCount = () => props.asset.totalRows ?? (props.asset.rows ?? []).length;
  return (
    <View testID={`${props.prefix}-table`} class="flex-1 min-h-0 flex-col">
      <Scroll class="flex-1">
        <View class="min-w-full">
          <View class="h-9 px-3 bg-surface border-b border-border flex-row items-center gap-3">
            <Each of={props.asset.columns ?? []} key={(col) => col.key}>
              {(col) => (
                <Text
                  class={`flex-1 min-w-[80px] text-xs font-medium text-ink-secondary truncate ${col().align === "right" ? "text-right" : ""}`}
                >
                  {col().label}
                </Text>
              )}
            </Each>
          </View>
          <If
            when={(props.asset.rows ?? []).length > 0}
            else={
              <View class="px-3 py-6 items-center">
                <Text class="text-xs text-ink-tertiary">
                  {props.isEn ? "No rows yet" : "暂无数据行"}
                </Text>
              </View>
            }
          >
            <Each of={props.asset.rows ?? []} key={(_, idx) => String(idx)}>
              {(row) => (
                <View class="min-h-[38px] px-3 py-1.5 border-b border-border flex-row items-center gap-3">
                  <Each of={props.asset.columns ?? []} key={(col) => col.key}>
                    {(col) => (
                      <Text
                        class={`flex-1 min-w-[80px] text-xs text-foreground truncate tabular-nums ${col().align === "right" ? "text-right" : ""}`}
                      >
                        {formatCellValue(row()[col().key])}
                      </Text>
                    )}
                  </Each>
                </View>
              )}
            </Each>
          </If>
        </View>
      </Scroll>
      <View class="px-3 py-1.5 border-t border-border bg-surface flex-row items-center justify-between">
        <Text class="text-xs text-ink-tertiary tabular-nums">
          {props.isEn
            ? `${rowCount()} ${rowCount() === 1 ? "row" : "rows"}`
            : `共 ${rowCount()} 行`}
        </Text>
      </View>
    </View>
  );
}

function AssetCodeBody(props: {
  asset: PreviewAssetItem;
  prefix: string;
  isEn: boolean;
  copied: boolean;
  copyLabel: string;
  focusLine?: number | null;
  focusEndLine?: number | null;
  focusRequestId?: number;
  onCopy: () => void;
}): JSX.Element {
  const highlightedRange = signal<{ start: number; end: number; seq: number } | null>(null);
  let scrollRef: ScrollRef | null = null;
  let highlightTimer: ReturnType<typeof setTimeout> | null = null;
  let flashSeq = 0;

  cleanup(() => {
    if (highlightTimer !== null) {
      clearTimeout(highlightTimer);
      highlightTimer = null;
    }
  });

  const codeLines = (): CodeLineEntry[] => {
    const raw = props.asset.content;
    if (!raw) return [];
    return raw.split(/\r?\n/).map((text, idx) => ({ lineNum: idx + 1, text }));
  };

  const lineCount = () => codeLines().length;

  // Scroll target line into center & flash 1.8s highlight even on repeated clicks of the same line
  effect(() => {
    const targetStart = props.focusLine;
    const targetEnd = props.focusEndLine;
    void props.focusRequestId;
    void props.asset.uri;
    const total = lineCount();
    if (
      typeof targetStart !== "number" ||
      !Number.isFinite(targetStart) ||
      targetStart < 1 ||
      total === 0
    ) {
      return;
    }
    const clampedStart = Math.max(1, Math.min(total, Math.floor(targetStart)));
    const clampedEnd =
      typeof targetEnd === "number" && Number.isFinite(targetEnd) && targetEnd >= clampedStart
        ? Math.min(total, Math.floor(targetEnd))
        : clampedStart;

    flashSeq += 1;
    highlightedRange.set({ start: clampedStart, end: clampedEnd, seq: flashSeq });
    if (highlightTimer !== null) clearTimeout(highlightTimer);
    highlightTimer = setTimeout(() => {
      highlightedRange.set(null);
      highlightTimer = null;
    }, FOCUS_HIGHLIGHT_DURATION_MS);

    const estimatedRowHeight = Math.max(20, Math.round(typographyPrefs().codeFontSize * 1.62));
    const headerAndPadOffset = 48;
    const targetMidLine = (clampedStart + clampedEnd) / 2;
    const targetOffsetY = headerAndPadOffset + (targetMidLine - 1) * estimatedRowHeight;

    queueMicrotask(() => {
      const node = scrollRef;
      if (!node) return;
      const animated = !reduceMotion();
      if (typeof node.measure === "function") {
        void Promise.resolve(node.measure())
          .then((rect) => {
            const measuredH = rect?.bounds?.size?.height;
            const viewportHeight =
              typeof measuredH === "number" && measuredH > 0 ? measuredH : 360;
            const centeredY = Math.max(0, Math.round(targetOffsetY - viewportHeight / 2));
            node.scrollTo({ y: centeredY, animated });
          })
          .catch(() => {
            const centeredY = Math.max(0, Math.round(targetOffsetY - 180));
            node.scrollTo({ y: centeredY, animated });
          });
      } else {
        const centeredY = Math.max(0, Math.round(targetOffsetY - 180));
        node.scrollTo({ y: centeredY, animated });
      }
    });
  });

  const isLineHighlighted = (lineNum: number): boolean => {
    const range = highlightedRange();
    return Boolean(range && lineNum >= range.start && lineNum <= range.end);
  };

  const monoStyle = () => ({
    fontSize: typographyPrefs().codeFontSize,
    fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
  });

  return (
    <Scroll
      ref={(node) => {
        scrollRef = node;
      }}
      class="flex-1"
      contentClass="p-3 gap-2"
    >
      <View
        testID={`${props.prefix}-code-card`}
        style={G2}
        class="w-full rounded-[10px] bg-code-bg overflow-hidden"
      >
        <View class="px-3 py-1.5 border-b border-border flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-2">
            <Text class="text-xs font-mono text-ink-tertiary">
              {props.asset.language || (props.isEn ? "plain" : "文本")}
            </Text>
            <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
              {props.isEn ? `${lineCount()} lines` : `${lineCount()} 行`}
            </Text>
            <If when={Boolean(highlightedRange())}>
              <Text
                testID={`${props.prefix}-focus-badge`}
                class="text-xs font-mono text-cobalt tabular-nums"
              >
                {highlightedRange()!.start === highlightedRange()!.end
                  ? `L${highlightedRange()!.start}`
                  : `L${highlightedRange()!.start}-L${highlightedRange()!.end}`}
              </Text>
            </If>
          </View>
          <Button
            testID={`${props.prefix}-code-copy`}
            accessibilityLabel={props.copyLabel}
            style={AGENT_MOTION.press}
            onPress={props.onCopy}
            class="px-2 py-0.5 rounded-[6px] bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1"
          >
            <If when={props.copied}>
              <ToneIcon name="check" size={12} class="tint-added" />
            </If>
            <Text
              class={`text-xs font-medium ${props.copied ? "text-added" : "text-ink-secondary"}`}
            >
              {props.copyLabel}
            </Text>
          </Button>
        </View>

        <View testID={`${props.prefix}-code-body`} class="py-2">
          <If
            when={codeLines().length > 0}
            else={
              <View class="px-3 py-1">
                <Text
                  style={monoStyle()}
                  class="text-xs font-mono text-ink-tertiary leading-relaxed"
                >
                  {props.isEn ? "(Empty file)" : "（空文件）"}
                </Text>
              </View>
            }
          >
            <Each of={codeLines()} key={(line) => String(line.lineNum)}>
              {(line) => {
                const active = () => isLineHighlighted(line().lineNum);
                return (
                  <View
                    testID={
                      active()
                        ? `${props.prefix}-line-active-${line().lineNum}`
                        : `${props.prefix}-line-${line().lineNum}`
                    }
                    class={`flex-row items-start px-3 py-0.5 ${active() ? "bg-tint-strong border-l-2 border-cobalt" : ""}`}
                  >
                    <Text
                      testID={`${props.prefix}-line-num-${line().lineNum}`}
                      style={monoStyle()}
                      class={`w-10 pr-3 text-right text-xs font-mono tabular-nums shrink-0 leading-relaxed ${active() ? "text-cobalt font-medium" : "text-ink-tertiary"}`}
                    >
                      {String(line().lineNum)}
                    </Text>
                    <Text
                      style={monoStyle()}
                      class="flex-1 text-xs font-mono text-foreground leading-relaxed"
                    >
                      {line().text || " "}
                    </Text>
                  </View>
                );
              }}
            </Each>
          </If>
        </View>
      </View>
    </Scroll>
  );
}

export function AssetPreviewPane(props: AssetPreviewPaneProps): JSX.Element {
  const copied = signal(false);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;
  cleanup(() => {
    if (copyTimer !== null) clearTimeout(copyTimer);
  });

  const isEn = () => resolvedLocale() === "en";
  const prefix = () => props.testIDPrefix ?? "asset-preview";
  const copyLabel = () => (copied() ? (isEn() ? "Copied" : "已复制") : isEn() ? "Copy" : "复制");
  const openLabel = () => (isEn() ? "Open in workspace" : "在工作区打开");
  const refreshLabel = () => (isEn() ? "Refresh" : "刷新");
  const viewDiffLabel = () => (isEn() ? "View Uncommitted Diff" : "查看未提交 Diff");
  const isFileDirty = () => Boolean(props.isDirty ?? props.asset?.dirty);
  const kindLabel = (k: PreviewAssetKind): string =>
    k === "page"
      ? isEn()
        ? "Page"
        : "文档"
      : k === "table"
        ? isEn()
          ? "Table"
          : "数据表"
        : k === "code"
          ? isEn()
            ? "Code"
            : "代码"
          : isEn()
            ? "File"
            : "文件";

  const handleCopy = async () => {
    if (!props.asset) return;
    const text = buildAssetCopyText(props.asset);
    await copyTextSafe(text);
    props.onCopy?.(text, props.asset);
    copied.set(true);
    if (copyTimer !== null) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      copied.set(false);
      copyTimer = null;
    }, FOCUS_HIGHLIGHT_DURATION_MS);
  };

  return (
    <View testID={prefix()} class="flex-1 bg-background flex-col min-h-0">
      <View class="px-3 py-2 border-b border-border flex-row items-center justify-between gap-2 shrink-0 flex-wrap">
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <If when={props.asset}>
            {(item) => (
              <If
                when={item().kind === "file" || item().kind === "code"}
                else={
                  <ToneIcon
                    name={item().kind === "table" ? "table-2" : "file-text"}
                    size={14}
                    class="tint-ink-secondary shrink-0"
                  />
                }
              >
                <FileTypeIcon name={item().title} size={14} />
              </If>
            )}
          </If>
          <Text testID={`${prefix()}-title`} class="text-xs font-medium text-foreground truncate">
            {props.asset?.title ?? (isEn() ? "Asset preview" : "资产预览")}
          </Text>
          <If when={props.asset}>
            {(item) => (
              <Text class="text-xs text-ink-tertiary shrink-0">{kindLabel(item().kind)}</Text>
            )}
          </If>
        </View>
        <View class="flex-row items-center gap-1 shrink-0">
          <If when={Boolean(props.asset && isFileDirty() && props.onViewUncommittedDiff)}>
            <Button
              testID={`${prefix()}-view-diff`}
              accessibilityLabel={viewDiffLabel()}
              style={AGENT_MOTION.press}
              onPress={() => {
                if (props.asset) {
                  props.onViewUncommittedDiff?.(props.asset, props.focusLine ?? null);
                }
              }}
              class="h-7 px-2 rounded-[6px] bg-tint-field hover:bg-tint-strong active:scale-[0.98] flex-row items-center gap-1"
            >
              <ToneIcon name="git-branch" size={12} class="tint-cobalt shrink-0" />
              <Text class="text-xs font-medium text-cobalt">{viewDiffLabel()}</Text>
            </Button>
          </If>
          <If when={Boolean(props.asset)}>
            <Button
              testID={`${prefix()}-copy`}
              accessibilityLabel={copyLabel()}
              style={AGENT_MOTION.press}
              onPress={() => void handleCopy()}
              class="h-7 px-2 rounded-[6px] bg-transparent hover:bg-tint-field active:scale-[0.98] flex-row items-center gap-1"
            >
              <ToneIcon
                name={copied() ? "check" : "copy"}
                size={12}
                class={copied() ? "tint-added shrink-0" : "tint-ink-secondary shrink-0"}
              />
              <Text class={`text-xs ${copied() ? "text-added font-medium" : "text-ink-secondary"}`}>
                {copyLabel()}
              </Text>
            </Button>
          </If>
          <If when={Boolean(props.asset && props.onOpenInWorkspace)}>
            <Button
              testID={`${prefix()}-open-workspace`}
              accessibilityLabel={openLabel()}
              style={AGENT_MOTION.press}
              onPress={() => {
                if (props.asset) props.onOpenInWorkspace?.(props.asset);
              }}
              class="h-7 px-2 rounded-[6px] bg-transparent hover:bg-tint-field active:scale-[0.98] flex-row items-center gap-1"
            >
              <ToneIcon name="external-link" size={12} class="tint-ink-secondary shrink-0" />
              <Text class="text-xs text-ink-secondary">{openLabel()}</Text>
            </Button>
          </If>
          <If when={Boolean(props.onRefresh)}>
            <Button
              testID={`${prefix()}-refresh`}
              disabled={Boolean(props.loading)}
              accessibilityLabel={refreshLabel()}
              style={AGENT_MOTION.press}
              onPress={() => props.onRefresh?.()}
              class="h-7 px-2 rounded-[6px] bg-tint-field hover:bg-tint-strong active:scale-[0.98] flex-row items-center gap-1"
            >
              <ToneIcon name="refresh-cw" size={12} class="tint-ink-secondary shrink-0" />
              <Text class="text-xs text-foreground">{refreshLabel()}</Text>
            </Button>
          </If>
        </View>
      </View>

      <View class="flex-1 min-h-0">
        <If
          when={Boolean(props.loading)}
          else={
            <If
              when={Boolean(props.error)}
              else={
                <If
                  when={props.asset}
                  else={
                    <View testID={`${prefix()}-empty`} class="flex-1">
                      <ToneEmpty
                        title={isEn() ? "Select an asset to preview" : "选择资产以预览"}
                        description={
                          isEn()
                            ? "Click any fdb:// link in chat to inspect pages, tables, or files here."
                            : "点击消息中的 fdb:// 链接即可在此预览文档、数据表或文件。"
                        }
                      />
                    </View>
                  }
                >
                  {(item) => (
                    <If
                      when={item().kind === "page"}
                      else={
                        <If
                          when={item().kind === "table"}
                          else={
                            <AssetCodeBody
                              asset={item()}
                              prefix={prefix()}
                              isEn={isEn()}
                              copied={copied()}
                              copyLabel={copyLabel()}
                              focusLine={props.focusLine}
                              focusEndLine={props.focusEndLine}
                              focusRequestId={props.focusRequestId}
                              onCopy={() => void handleCopy()}
                            />
                          }
                        >
                          <AssetTableBody asset={item()} prefix={prefix()} isEn={isEn()} />
                        </If>
                      }
                    >
                      <Scroll testID={`${prefix()}-page`} class="flex-1" contentClass="p-4">
                        <TextView
                          markdown={item().content || (isEn() ? "_Empty page_" : "_空白文档_")}
                          selectable={true}
                          codeBlockLanguageLabel={true}
                          styles={{
                            root: { fontWeight: typographyPrefs().uiFontWeight },
                            heading: { fontWeight: typographyPrefs().headingFontWeight },
                            code: {
                              fontSize: typographyPrefs().codeFontSize,
                              fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
                            },
                          }}
                          class="text-sm text-foreground"
                        />
                      </Scroll>
                    </If>
                  )}
                </If>
              }
            >
              <View
                testID={`${prefix()}-error`}
                class="flex-1 items-center justify-center p-8 gap-2"
              >
                <ToneIcon name="alert-circle" size={18} class="tint-destructive" />
                <Text class="text-sm font-medium text-foreground">
                  {isEn() ? "Failed to load preview" : "加载预览失败"}
                </Text>
                <Text class="text-xs text-ink-secondary text-center max-w-[320px]">
                  {props.error ?? ""}
                </Text>
                <If when={Boolean(props.onRetry || props.onRefresh)}>
                  <View class="pt-2">
                    <ToneButton
                      variant="primary"
                      size="sm"
                      testID={`${prefix()}-retry`}
                      label={isEn() ? "Retry" : "重试"}
                      onPress={() => (props.onRetry ?? props.onRefresh)?.()}
                    />
                  </View>
                </If>
              </View>
            </If>
          }
        >
          <View testID={`${prefix()}-loading`} class="flex-1 items-center justify-center p-8">
            <Text class="text-xs text-ink-secondary">
              {isEn() ? "Loading preview…" : "正在加载预览…"}
            </Text>
          </View>
        </If>
      </View>
    </View>
  );
}

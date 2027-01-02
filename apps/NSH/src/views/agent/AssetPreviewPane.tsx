/**
 * AssetPreviewPane — Unified right-hand split preview pane supporting BOTH:
 * 1. Workspace assets referenced in chat (`fdb://` `page` Markdown via `TextView`,
 *    compact monochrome `table` with `tabular-nums`, and monospace `file`/`code`
 *    with one-click copy, loading, error + retry, and empty states).
 * 2. Local repo file viewer with line numbers, `path:line` jump & 1.8s highlight
 *    (`focusRequestId` re-triggers even on repeat clicks), and one-click jump to
 *    `DiffInspectorPane` when the file has uncommitted Git changes (ZC-19).
 */
import { cleanup, Clipboard, computed, effect, type JSX, Scroll, type ScrollRef, signal, Text, View } from "nsh";
import { Button, TextView } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { typographyPrefs } from "../../lib/store";
import { resolveMonoFontFamily } from "../../lib/typography";
import {
  buildToneMarkdownStyles,
  FileTypeIcon,
  getToneMarkdownOptions,
  TONE_MARKDOWN_CLASSES,
  ToneButton,
  ToneCopyButton,
  ToneEmpty,
  ToneIcon,
} from "../../ui";
import { isSafeWorkspaceRelPath } from "./chatFileLinks";
import { AGENT_MOTION, G2 } from "./motionPresets";

export type PreviewAssetKind = "page" | "table" | "file" | "code";
export type PreviewTableCellValue = string | number | boolean | null | undefined;
export type PreviewTableRow = Record<string, PreviewTableCellValue>;
export interface PreviewTableColumn { key: string; label: string; align?: "left" | "right"; }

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
}

export interface AssetPreviewTarget {
  relPath: string;
  line?: number | null;
  endLine?: number | null;
  /** Monotonic request counter so clicking the same `path:line` twice still re-highlights. */
  focusRequestId: number;
}

export interface AssetPreviewPaneProps {
  /** Workspace asset (`fdb://` page/table/file/code) preview props. */
  asset?: PreviewAssetItem | null;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  onRefresh?: () => void;
  onOpenInWorkspace?: (asset: PreviewAssetItem) => void;
  onCopy?: (text: string, asset: PreviewAssetItem) => void;
  testIDPrefix?: string;
  /** Local repo file (`path:line`) preview props (ZC-19). */
  repoRoot?: string;
  target?: AssetPreviewTarget | null;
  hasUncommittedDiff?: boolean;
  onOpenInDiff?: (relPath: string) => void;
  testID?: string;
}

function formatCellValue(value: PreviewTableCellValue): string {
  if (value === null || value === undefined) return "—";
  return typeof value === "boolean" ? (value ? "✓" : "—") : String(value);
}

function buildAssetCopyText(asset: PreviewAssetItem): string {
  if (asset.kind === "table" && asset.columns && asset.columns.length > 0) {
    const cols = asset.columns;
    const header = cols.map((c) => c.label).join("\t");
    const lines = (asset.rows ?? []).map((r) => cols.map((c) => formatCellValue(r[c.key])).join("\t"));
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

function AssetTableBody(props: { asset: PreviewAssetItem; prefix: string; isEn: boolean }): JSX.Element {
  const rowCount = () => props.asset.totalRows ?? (props.asset.rows ?? []).length;
  return (
    <View testID={`${props.prefix}-table`} class="flex-1 min-h-0 flex-col">
      <Scroll class="flex-1">
        <View class="min-w-full">
          <View class="min-h-9 px-3 py-1.5 bg-surface border-b border-border flex-row items-center gap-3">
            <Each of={props.asset.columns ?? []} key={(col) => col.key}>
              {(col) => (
                <Text class={`flex-1 min-w-[80px] text-sm font-medium text-ink-secondary truncate ${col().align === "right" ? "text-right" : ""}`}>
                  {col().label}
                </Text>
              )}
            </Each>
          </View>
          <If when={(props.asset.rows ?? []).length > 0} else={
            <View class="px-3 py-6 items-center">
              <Text class="text-sm text-ink-tertiary">{props.isEn ? "No rows yet" : "暂无数据行"}</Text>
            </View>
          }>
            <Each of={props.asset.rows ?? []} key={(_, idx) => String(idx)}>
              {(row) => (
                <View class="min-h-[38px] px-3 py-1.5 border-b border-border flex-row items-center gap-3">
                  <Each of={props.asset.columns ?? []} key={(col) => col.key}>
                    {(col) => (
                      <Text class={`flex-1 min-w-[80px] text-base text-foreground truncate tabular-nums ${col().align === "right" ? "text-right" : ""}`}>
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
          {props.isEn ? `${rowCount()} ${rowCount() === 1 ? "row" : "rows"}` : `共 ${rowCount()} 行`}
        </Text>
      </View>
    </View>
  );
}

function AssetCodeBody(props: {
  asset: PreviewAssetItem; prefix: string; isEn: boolean;
  copied: boolean; copyLabel: string; onCopy: () => void;
}): JSX.Element {
  const lineCount = () => (props.asset.content ? props.asset.content.split(/\r?\n/).length : 0);
  return (
    <Scroll class="flex-1" contentClass="p-3 gap-2">
      <View testID={`${props.prefix}-code-card`} style={G2} class="w-full rounded-[10px] bg-code-bg overflow-hidden">
        <View class="px-3 py-1.5 border-b border-border flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-2">
            <Text class="text-xs font-mono text-ink-tertiary">{props.asset.language || (props.isEn ? "plain" : "文本")}</Text>
            <Text class="text-xs font-mono text-ink-tertiary tabular-nums">
              {props.isEn ? `${lineCount()} lines` : `${lineCount()} 行`}
            </Text>
          </View>
          <Button testID={`${props.prefix}-code-copy`} accessibilityLabel={props.copyLabel} style={AGENT_MOTION.press} onPress={props.onCopy} class="px-2 py-1 rounded-[6px] bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1">
            <If when={props.copied}><ToneIcon name="check" size={12} class="tint-added" /></If>
            <Text class={`text-sm font-medium ${props.copied ? "text-added" : "text-ink-secondary"}`}>{props.copyLabel}</Text>
          </Button>
        </View>
        <View class="px-3 py-2.5">
          <Text testID={`${props.prefix}-code-body`} style={{ fontSize: typographyPrefs().codeFontSize, fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily) }} class="text-xs font-mono text-foreground leading-relaxed">
            {props.asset.content || (props.isEn ? "(Empty file)" : "（空文件）")}
          </Text>
        </View>
      </View>
    </Scroll>
  );
}

/**
 * Computes the vertical scroll offset (in points) for revealing `targetLine` inside the
 * windowed `LocalFilePreviewPane` line list, keeping ~4 lines of leading context above it.
 */
export function computePreviewTargetScrollY(
  lines: ReadonlyArray<{ num: number }>,
  targetLine: number | null | undefined,
  codeFontSize = 13,
): number | null {
  if (!targetLine || targetLine <= 0 || lines.length === 0) return null;
  const idx = lines.findIndex((row) => row.num === targetLine);
  if (idx < 0) return null;
  const rowHeight = Math.max(20, Math.round(codeFontSize * 1.65));
  return Math.max(0, (idx - 4) * rowHeight);
}

function LocalFilePreviewPane(props: {
  repoRoot: string;
  target: AssetPreviewTarget | null;
  hasUncommittedDiff?: boolean;
  onOpenInDiff?: (relPath: string) => void;
  testID?: string;
}): JSX.Element {
  const content = signal<string>("");
  const truncated = signal<boolean>(false);
  const loading = signal<boolean>(false);
  const error = signal<string | null>(null);
  const highlightActive = signal<boolean>(false);
  const manualRefreshNonce = signal<number>(0);

  let scrollRef: ScrollRef | null = null;
  let highlightTimer: ReturnType<typeof setTimeout> | null = null;
  let loadReqSeq = 0;

  const clearHighlightTimer = () => {
    if (highlightTimer !== null) {
      clearTimeout(highlightTimer);
      highlightTimer = null;
    }
  };

  effect(() => {
    const tgt = props.target;
    const root = props.repoRoot.trim();
    void manualRefreshNonce();
    if (!tgt || !root) {
      content.set("");
      error.set(null);
      return;
    }
    if (!isSafeWorkspaceRelPath(tgt.relPath)) {
      content.set("");
      error.set("Invalid workspace path");
      return;
    }

    // Trigger 1.8s target line highlight on every `focusRequestId` increment
    void tgt.focusRequestId;
    if (tgt.line && tgt.line > 0) {
      highlightActive.set(true);
      clearHighlightTimer();
      highlightTimer = setTimeout(() => {
        highlightActive.set(false);
        highlightTimer = null;
      }, 1800);
    } else {
      highlightActive.set(false);
    }

    // Always re-read from disk (no stale lastLoadedKey short-circuit) so Agent edits appear immediately
    const reqId = ++loadReqSeq;
    loading.set(true);
    error.set(null);
    void nativeBridge
      .workspaceReadFile(root, tgt.relPath, 262_144)
      .then((res) => {
        if (reqId !== loadReqSeq) return;
        content.set(res.content ?? "");
        truncated.set(Boolean(res.truncated));
      })
      .catch((err) => {
        if (reqId !== loadReqSeq) return;
        content.set("");
        error.set(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (reqId === loadReqSeq) loading.set(false);
      });
  });

  cleanup(() => {
    clearHighlightTimer();
  });

  const lines = computed(() => {
    const raw = content();
    if (!raw) return [] as { num: number; text: string }[];
    const all = raw.split(/\r?\n/);
    const tgt = props.target;
    // Window around target line for very large files so GPUI stays crisp
    const startIdx =
      tgt?.line && all.length > 400 ? Math.max(0, tgt.line - 80) : 0;
    const endIdx =
      tgt?.line && all.length > 400 ? Math.min(all.length, startIdx + 300) : Math.min(all.length, 500);
    const slice: { num: number; text: string }[] = [];
    for (let i = startIdx; i < endIdx; i += 1) {
      slice.push({ num: i + 1, text: all[i] ?? "" });
    }
    return slice;
  });

  // Scroll to target line whenever target/focusRequestId changes and content is ready
  effect(() => {
    const tgt = props.target;
    void tgt?.focusRequestId;
    if (loading() || error()) return;
    const y = computePreviewTargetScrollY(lines(), tgt?.line, typographyPrefs().codeFontSize);
    if (y !== null && scrollRef) {
      queueMicrotask(() => {
        scrollRef?.scrollTo({ y, animated: true });
      });
    }
  });

  const isTargetLine = (lineNum: number): boolean => {
    const tgt = props.target;
    if (!tgt?.line) return false;
    const end = tgt.endLine && tgt.endLine >= tgt.line ? tgt.endLine : tgt.line;
    return lineNum >= tgt.line && lineNum <= end;
  };

  return (
    <View
      testID={props.testID ?? "agent-asset-preview-pane"}
      class="flex-1 bg-background flex-col min-h-0"
    >
      <If
        when={Boolean(props.target)}
        else={<ToneEmpty title={t("agent.diff.contextTab")} />}
      >
        <View class="px-3 py-2 border-b border-border flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
            <FileTypeIcon name={props.target?.relPath ?? ""} size={14} />
            <Text class="text-base font-mono text-foreground truncate">
              {props.target?.line
                ? t("agent.diff.openFileAtLine", {
                    path: props.target.relPath,
                    line: props.target.line,
                  })
                : (props.target?.relPath ?? "")}
            </Text>
          </View>
          <View class="flex-row items-center gap-1.5 shrink-0">
            <Button
              testID="asset-preview-refresh-btn"
              disabled={loading()}
              accessibilityLabel={t("common.refresh")}
              style={AGENT_MOTION.press}
              onPress={() => manualRefreshNonce.update((n) => n + 1)}
              class="min-h-8 px-2.5 py-1 rounded-[6px] bg-tint-field hover:bg-tint-strong active:scale-[0.98] flex-row items-center gap-1"
            >
              <ToneIcon name="refresh-cw" size={12} class="tint-ink-secondary shrink-0" />
              <Text class="text-base text-foreground">{t("common.refresh")}</Text>
            </Button>
            <If when={Boolean(props.hasUncommittedDiff && props.onOpenInDiff && props.target)}>
              <ToneButton
                variant="secondary"
                size="sm"
                label={t("agent.inspector.diff")}
                testID="asset-preview-open-diff"
                onPress={() => {
                  if (props.target) props.onOpenInDiff?.(props.target.relPath);
                }}
              />
            </If>
            <ToneCopyButton
              text={() => content()}
              tooltip={t("agent.code.copy")}
              size="icon"
              testID="asset-preview-copy-btn"
            />
          </View>
        </View>

        <If when={Boolean(error())}>
          <View class="p-3">
            <Text class="text-sm text-destructive">{error()}</Text>
          </View>
        </If>

        <If when={!error() && !loading() && lines().length > 0}>
          <Scroll
            ref={(node) => {
              scrollRef = node;
            }}
            class="flex-1 bg-code-bg"
            contentClass="py-2"
          >
            <Each of={lines()} key={(row) => String(row.num)}>
              {(row) => {
                const targeted = () => isTargetLine(row().num);
                return (
                  <View
                    testID={targeted() ? `asset-line-highlight-${row().num}` : undefined}
                    class={`px-3 py-0.5 flex-row items-start gap-3 ${
                      targeted() && highlightActive()
                        ? "bg-warning/20"
                        : targeted()
                          ? "bg-tint-strong"
                          : ""
                    }`}
                  >
                    <Text class="w-10 text-right text-xs font-mono text-ink-tertiary tabular-nums select-none shrink-0">
                      {String(row().num)}
                    </Text>
                    <Text
                      style={{
                        fontSize: typographyPrefs().codeFontSize,
                        fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
                      }}
                      class="text-xs font-mono text-foreground flex-1"
                    >
                      {row().text || " "}
                    </Text>
                  </View>
                );
              }}
            </Each>
            <If when={truncated()}>
              <View class="px-3 py-2">
                <Text class="text-sm text-ink-tertiary">{t("agent.tools.truncatedLog")}</Text>
              </View>
            </If>
          </Scroll>
        </If>
      </If>
    </View>
  );
}

function RichAssetPreviewPane(props: AssetPreviewPaneProps): JSX.Element {
  const copied = signal(false);
  let copyTimer: ReturnType<typeof setTimeout> | null = null;
  cleanup(() => { if (copyTimer !== null) clearTimeout(copyTimer); });

  const isEn = () => resolvedLocale() === "en";
  const prefix = () => props.testIDPrefix ?? "asset-preview";
  const copyLabel = () => (copied() ? (isEn() ? "Copied" : "已复制") : isEn() ? "Copy" : "复制");
  const openLabel = () => (isEn() ? "Open in workspace" : "在工作区打开");
  const refreshLabel = () => (isEn() ? "Refresh" : "刷新");
  const kindLabel = (k: PreviewAssetKind): string =>
    k === "page" ? (isEn() ? "Page" : "文档") : k === "table" ? (isEn() ? "Table" : "数据表") : k === "code" ? (isEn() ? "Code" : "代码") : isEn() ? "File" : "文件";

  const handleCopy = async () => {
    if (!props.asset) return;
    const text = buildAssetCopyText(props.asset);
    await copyTextSafe(text);
    props.onCopy?.(text, props.asset);
    copied.set(true);
    if (copyTimer !== null) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => { copied.set(false); copyTimer = null; }, 1800);
  };

  return (
    <View testID={props.testID ?? prefix()} class="flex-1 bg-background flex-col min-h-0">
      <View class="px-3 py-2 border-b border-border flex-row items-center justify-between gap-2 shrink-0">
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <If when={props.asset}>
            {(item) => (
              <If when={item().kind === "file" || item().kind === "code"} else={<ToneIcon name={item().kind === "table" ? "table-2" : "file-text"} size={14} class="tint-ink-secondary shrink-0" />}>
                <FileTypeIcon name={item().title} size={14} />
              </If>
            )}
          </If>
          <Text testID={`${prefix()}-title`} class="text-base font-medium text-foreground truncate">
            {props.asset?.title ?? (isEn() ? "Asset preview" : "资产预览")}
          </Text>
          <If when={props.asset}>{(item) => <Text class="text-xs text-ink-tertiary shrink-0">{kindLabel(item().kind)}</Text>}</If>
        </View>
        <View class="flex-row items-center gap-1 shrink-0">
          <If when={Boolean(props.asset)}>
            <Button testID={`${prefix()}-copy`} accessibilityLabel={copyLabel()} style={AGENT_MOTION.press} onPress={() => void handleCopy()} class="min-h-8 px-2.5 py-1 rounded-[6px] bg-transparent hover:bg-tint-field active:scale-[0.98] flex-row items-center gap-1">
              <ToneIcon name={copied() ? "check" : "copy"} size={12} class={copied() ? "tint-added shrink-0" : "tint-ink-secondary shrink-0"} />
              <Text class={`text-base ${copied() ? "text-added font-medium" : "text-ink-secondary"}`}>{copyLabel()}</Text>
            </Button>
          </If>
          <If when={Boolean(props.asset && props.onOpenInWorkspace)}>
            <Button testID={`${prefix()}-open-workspace`} accessibilityLabel={openLabel()} style={AGENT_MOTION.press} onPress={() => { if (props.asset) props.onOpenInWorkspace?.(props.asset); }} class="min-h-8 px-2.5 py-1 rounded-[6px] bg-transparent hover:bg-tint-field active:scale-[0.98] flex-row items-center gap-1">
              <ToneIcon name="external-link" size={12} class="tint-ink-secondary shrink-0" />
              <Text class="text-base text-ink-secondary">{openLabel()}</Text>
            </Button>
          </If>
          <If when={Boolean(props.onRefresh)}>
            <Button testID={`${prefix()}-refresh`} disabled={Boolean(props.loading)} accessibilityLabel={refreshLabel()} style={AGENT_MOTION.press} onPress={() => props.onRefresh?.()} class="min-h-8 px-2.5 py-1 rounded-[6px] bg-tint-field hover:bg-tint-strong active:scale-[0.98] flex-row items-center gap-1">
              <ToneIcon name="refresh-cw" size={12} class="tint-ink-secondary shrink-0" />
              <Text class="text-base text-foreground">{refreshLabel()}</Text>
            </Button>
          </If>
        </View>
      </View>

      <View class="flex-1 min-h-0">
        <If when={Boolean(props.loading)} else={
          <If when={Boolean(props.error)} else={
            <If when={props.asset} else={
              <View testID={`${prefix()}-empty`} class="flex-1">
                <ToneEmpty
                  title={isEn() ? "Select an asset to preview" : "选择资产以预览"}
                  description={isEn() ? "Click an fdb:// link in chat." : "点击消息中的 fdb:// 链接。"}
                />
              </View>
            }>
              {(item) => (
                <If when={item().kind === "page"} else={
                  <If when={item().kind === "table"} else={
                    <AssetCodeBody asset={item()} prefix={prefix()} isEn={isEn()} copied={copied()} copyLabel={copyLabel()} onCopy={() => void handleCopy()} />
                  }>
                    <AssetTableBody asset={item()} prefix={prefix()} isEn={isEn()} />
                  </If>
                }>
                  <Scroll testID={`${prefix()}-page`} class="flex-1" contentClass="p-4">
                    <TextView
                      markdown={item().content || (isEn() ? "_Empty page_" : "_空白文档_")}
                      options={getToneMarkdownOptions(false)}
                      classes={TONE_MARKDOWN_CLASSES}
                      styles={buildToneMarkdownStyles(typographyPrefs())}
                      selectable={true}
                      codeBlockLanguageLabel={true}
                      class="text-base text-foreground"
                    />
                  </Scroll>
                </If>
              )}
            </If>
          }>
            <View testID={`${prefix()}-error`} class="flex-1 items-center justify-center p-8 gap-2">
              <ToneIcon name="alert-circle" size={18} class="tint-destructive" />
              <Text class="text-base font-medium text-foreground">{isEn() ? "Failed to load preview" : "加载预览失败"}</Text>
              <Text class="text-sm text-ink-secondary text-center max-w-[320px]">{props.error ?? ""}</Text>
              <If when={Boolean(props.onRetry || props.onRefresh)}>
                <View class="pt-2">
                  <ToneButton variant="primary" size="sm" testID={`${prefix()}-retry`} label={isEn() ? "Retry" : "重试"} onPress={() => (props.onRetry ?? props.onRefresh)?.()} />
                </View>
              </If>
            </View>
          </If>
        }>
          <View testID={`${prefix()}-loading`} class="flex-1 items-center justify-center p-8">
            <Text class="text-sm text-ink-secondary">{isEn() ? "Loading preview…" : "正在加载预览…"}</Text>
          </View>
        </If>
      </View>
    </View>
  );
}

export function AssetPreviewPane(props: AssetPreviewPaneProps): JSX.Element {
  const showLocalFileMode = () =>
    Boolean(props.target && props.repoRoot?.trim()) &&
    !props.asset &&
    !props.loading &&
    !props.error;

  const isLocalOnlyCaller = () =>
    props.repoRoot !== undefined &&
    props.asset === undefined &&
    props.loading === undefined &&
    props.error === undefined &&
    props.testIDPrefix === undefined;

  return (
    <If
      when={showLocalFileMode() || isLocalOnlyCaller()}
      else={<RichAssetPreviewPane {...props} />}
    >
      <LocalFilePreviewPane
        repoRoot={props.repoRoot ?? ""}
        target={props.target ?? null}
        hasUncommittedDiff={props.hasUncommittedDiff}
        onOpenInDiff={props.onOpenInDiff}
        testID={props.testID}
      />
    </If>
  );
}

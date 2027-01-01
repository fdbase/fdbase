/**
 * AssetPreviewPane — Right-hand split preview pane for workspace assets referenced in chat
 * (`page` Markdown via `TextView`, compact monochrome `table` with `tabular-nums`, and
 * monospace `file`/`code` with one-click copy). Handles loading, error + retry, and empty states.
 */
import { cleanup, Clipboard, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, TextView } from "nsh/base";
import { resolvedLocale } from "../../lib/i18n";
import { typographyPrefs } from "../../lib/store";
import { resolveMonoFontFamily } from "../../lib/typography";
import { FileTypeIcon, ToneButton, ToneEmpty, ToneIcon } from "../../ui";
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

export interface AssetPreviewPaneProps {
  asset: PreviewAssetItem | null;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  onRefresh?: () => void;
  onOpenInWorkspace?: (asset: PreviewAssetItem) => void;
  onCopy?: (text: string, asset: PreviewAssetItem) => void;
  testIDPrefix?: string;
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
          <View class="h-9 px-3 bg-surface border-b border-border flex-row items-center gap-3">
            <Each of={props.asset.columns ?? []} key={(col) => col.key}>
              {(col) => (
                <Text class={`flex-1 min-w-[80px] text-xs font-medium text-ink-secondary truncate ${col().align === "right" ? "text-right" : ""}`}>
                  {col().label}
                </Text>
              )}
            </Each>
          </View>
          <If when={(props.asset.rows ?? []).length > 0} else={
            <View class="px-3 py-6 items-center">
              <Text class="text-xs text-ink-tertiary">{props.isEn ? "No rows yet" : "暂无数据行"}</Text>
            </View>
          }>
            <Each of={props.asset.rows ?? []} key={(_, idx) => String(idx)}>
              {(row) => (
                <View class="min-h-[38px] px-3 py-1.5 border-b border-border flex-row items-center gap-3">
                  <Each of={props.asset.columns ?? []} key={(col) => col.key}>
                    {(col) => (
                      <Text class={`flex-1 min-w-[80px] text-xs text-foreground truncate tabular-nums ${col().align === "right" ? "text-right" : ""}`}>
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
          <Button testID={`${props.prefix}-code-copy`} accessibilityLabel={props.copyLabel} style={AGENT_MOTION.press} onPress={props.onCopy} class="px-2 py-0.5 rounded-[6px] bg-transparent hover:bg-tint-field active:scale-[0.97] flex-row items-center gap-1">
            <If when={props.copied}><ToneIcon name="check" size={12} class="tint-added" /></If>
            <Text class={`text-xs font-medium ${props.copied ? "text-added" : "text-ink-secondary"}`}>{props.copyLabel}</Text>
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

export function AssetPreviewPane(props: AssetPreviewPaneProps): JSX.Element {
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
    <View testID={prefix()} class="flex-1 bg-background flex-col min-h-0">
      <View class="px-3 py-2 border-b border-border flex-row items-center justify-between gap-2 shrink-0">
        <View class="flex-row items-center gap-2 flex-1 min-w-0">
          <If when={props.asset}>
            {(item) => (
              <If when={item().kind === "file" || item().kind === "code"} else={<ToneIcon name={item().kind === "table" ? "table-2" : "file-text"} size={14} class="tint-ink-secondary shrink-0" />}>
                <FileTypeIcon name={item().title} size={14} />
              </If>
            )}
          </If>
          <Text testID={`${prefix()}-title`} class="text-xs font-medium text-foreground truncate">
            {props.asset?.title ?? (isEn() ? "Asset preview" : "资产预览")}
          </Text>
          <If when={props.asset}>{(item) => <Text class="text-xs text-ink-tertiary shrink-0">{kindLabel(item().kind)}</Text>}</If>
        </View>
        <View class="flex-row items-center gap-1 shrink-0">
          <If when={Boolean(props.asset)}>
            <Button testID={`${prefix()}-copy`} accessibilityLabel={copyLabel()} style={AGENT_MOTION.press} onPress={() => void handleCopy()} class="h-7 px-2 rounded-[6px] bg-transparent hover:bg-tint-field active:scale-[0.98] flex-row items-center gap-1">
              <ToneIcon name={copied() ? "check" : "copy"} size={12} class={copied() ? "tint-added shrink-0" : "tint-ink-secondary shrink-0"} />
              <Text class={`text-xs ${copied() ? "text-added font-medium" : "text-ink-secondary"}`}>{copyLabel()}</Text>
            </Button>
          </If>
          <If when={Boolean(props.asset && props.onOpenInWorkspace)}>
            <Button testID={`${prefix()}-open-workspace`} accessibilityLabel={openLabel()} style={AGENT_MOTION.press} onPress={() => { if (props.asset) props.onOpenInWorkspace?.(props.asset); }} class="h-7 px-2 rounded-[6px] bg-transparent hover:bg-tint-field active:scale-[0.98] flex-row items-center gap-1">
              <ToneIcon name="external-link" size={12} class="tint-ink-secondary shrink-0" />
              <Text class="text-xs text-ink-secondary">{openLabel()}</Text>
            </Button>
          </If>
          <If when={Boolean(props.onRefresh)}>
            <Button testID={`${prefix()}-refresh`} disabled={Boolean(props.loading)} accessibilityLabel={refreshLabel()} style={AGENT_MOTION.press} onPress={() => props.onRefresh?.()} class="h-7 px-2 rounded-[6px] bg-tint-field hover:bg-tint-strong active:scale-[0.98] flex-row items-center gap-1">
              <ToneIcon name="refresh-cw" size={12} class="tint-ink-secondary shrink-0" />
              <Text class="text-xs text-foreground">{refreshLabel()}</Text>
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
                  description={isEn() ? "Click any fdb:// link in chat to inspect pages, tables, or files here." : "点击消息中的 fdb:// 链接即可在此预览文档、数据表或文件。"}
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
                    <TextView markdown={item().content || (isEn() ? "_Empty page_" : "_空白文档_")} selectable={true} codeBlockLanguageLabel={true} styles={{ root: { fontWeight: typographyPrefs().uiFontWeight }, heading: { fontWeight: typographyPrefs().headingFontWeight }, code: { fontSize: typographyPrefs().codeFontSize, fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily) } }} class="text-sm text-foreground" />
                  </Scroll>
                </If>
              )}
            </If>
          }>
            <View testID={`${prefix()}-error`} class="flex-1 items-center justify-center p-8 gap-2">
              <ToneIcon name="alert-circle" size={18} class="tint-destructive" />
              <Text class="text-sm font-medium text-foreground">{isEn() ? "Failed to load preview" : "加载预览失败"}</Text>
              <Text class="text-xs text-ink-secondary text-center max-w-[320px]">{props.error ?? ""}</Text>
              <If when={Boolean(props.onRetry || props.onRefresh)}>
                <View class="pt-2">
                  <ToneButton variant="primary" size="sm" testID={`${prefix()}-retry`} label={isEn() ? "Retry" : "重试"} onPress={() => (props.onRetry ?? props.onRefresh)?.()} />
                </View>
              </If>
            </View>
          </If>
        }>
          <View testID={`${prefix()}-loading`} class="flex-1 items-center justify-center p-8">
            <Text class="text-xs text-ink-secondary">{isEn() ? "Loading preview…" : "正在加载预览…"}</Text>
          </View>
        </If>
      </View>
    </View>
  );
}

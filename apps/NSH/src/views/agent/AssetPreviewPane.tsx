/**
 * AssetPreviewPane — Right-hand split preview pane for `fdb://` links,
 * newly written Page / Table / File assets, and workspace code snippets.
 * Solid Tone UI surfaces, zero modal jumps, keeping chat stream intact.
 */
import { Clipboard, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, TextView } from "nsh/base";
import { typographyPrefs } from "../../lib/store";
import { resolveMonoFontFamily } from "../../lib/typography";
import { ToneBadge, ToneEmpty, ToneIcon } from "../../ui";
import type { AgentWorkbenchStore } from "./agentState";
import { AGENT_MOTION, G2 } from "./motionPresets";

export interface AssetPreviewPaneProps {
  store: AgentWorkbenchStore;
}

function kindLabel(kind: string): string {
  switch (kind) {
    case "page":
      return "页面";
    case "table":
      return "数据表";
    case "record":
      return "记录";
    case "code":
      return "代码";
    case "file":
      return "文件";
    default:
      return "资产";
  }
}

async function copySafe(text: string): Promise<void> {
  try {
    if (typeof Clipboard.writeText === "function") {
      await Clipboard.writeText(text);
    } else if (typeof Clipboard.write === "function") {
      await Clipboard.write({ text });
    }
  } catch {
    // headless test runner fallback
  }
}

export function AssetPreviewPane(props: AssetPreviewPaneProps): JSX.Element {
  const copiedUri = signal(false);
  const copiedBody = signal(false);

  const handleCopyUri = async () => {
    const uri = props.store.previewAsset()?.uri;
    if (!uri) return;
    await copySafe(uri);
    copiedUri.set(true);
    setTimeout(() => copiedUri.set(false), 1600);
  };

  const handleCopyBody = async () => {
    const asset = props.store.previewAsset();
    if (!asset) return;
    const text = asset.markdown ?? asset.code ?? "";
    if (!text) return;
    await copySafe(text);
    copiedBody.set(true);
    setTimeout(() => copiedBody.set(false), 1600);
  };

  return (
    <View testID="agent-asset-preview-pane" class="flex-1 bg-background flex-col min-h-0">
      <If
        when={Boolean(props.store.previewAsset())}
        else={
          <View class="flex-1 items-center justify-center px-6">
            <ToneEmpty
              title="点击对话中的 fdb:// 链接或写入资产即可实时预览"
            />
          </View>
        }
      >
        {/* Preview Sub-Header */}
        <View class="px-3 py-2 border-b border-border bg-surface flex-row items-center justify-between gap-2">
          <View class="flex-row items-center gap-2 flex-1 min-w-0">
            <ToneBadge
              label={kindLabel(props.store.previewAsset()?.kind ?? "file")}
              tone="neutral"
            />
            <Text
              testID="preview-asset-title"
              class="text-xs font-medium text-foreground truncate flex-1"
            >
              {props.store.previewAsset()?.title ?? ""}
            </Text>
          </View>

          <View class="flex-row items-center gap-1 shrink-0">
            <Button
              testID="preview-copy-uri-btn"
              style={AGENT_MOTION.press}
              onPress={() => void handleCopyUri()}
              class="px-2 py-1 rounded-md bg-tint-field hover:bg-tint-strong active:scale-[0.97] flex-row items-center gap-1"
            >
              <ToneIcon
                name={copiedUri() ? "check" : "link"}
                size={11}
                class={copiedUri() ? "tint-added" : "tint-ink-secondary"}
              />
              <Text class="text-[11px] text-foreground">
                {copiedUri() ? "已复制" : "复制链接"}
              </Text>
            </Button>
            <Button
              testID="preview-refresh-btn"
              disabled={props.store.loadingPreview()}
              style={AGENT_MOTION.press}
              onPress={() => {
                const cur = props.store.previewAsset();
                if (cur) void props.store.openAssetPreview(cur.uri);
              }}
              class="px-2 py-1 rounded-md bg-tint-field hover:bg-tint-strong active:scale-[0.97]"
            >
              <Text class="text-[11px] text-foreground">刷新</Text>
            </Button>
          </View>
        </View>

        {/* URI Breadcrumb Strip */}
        <View class="px-3 py-1.5 border-b border-border bg-background flex-row items-center justify-between gap-2">
          <Text testID="preview-asset-uri" class="text-[11px] font-mono text-ink-tertiary truncate flex-1">
            {props.store.previewAsset()?.uri ?? ""}
          </Text>
          <If when={Boolean(props.store.previewAsset()?.markdown || props.store.previewAsset()?.code)}>
            <Button
              testID="preview-copy-body-btn"
              style={AGENT_MOTION.press}
              onPress={() => void handleCopyBody()}
              class="px-1.5 py-0.5 rounded bg-transparent hover:bg-tint-field"
            >
              <Text class="text-[11px] text-ink-secondary">
                {copiedBody() ? "已复制内容" : "复制内容"}
              </Text>
            </Button>
          </If>
        </View>

        {/* Content Area */}
        <Scroll class="flex-1 min-h-0" contentClass="p-3.5 gap-3">
          <If when={props.store.loadingPreview()}>
            <View testID="preview-loading" class="py-6 items-center">
              <Text class="text-xs text-ink-tertiary">正在加载资产预览…</Text>
            </View>
          </If>

          <If when={!props.store.loadingPreview() && Boolean(props.store.previewError())}>
            <View
              testID="preview-error"
              style={G2}
              class="rounded-[10px] bg-panel border border-border p-3 gap-1.5"
            >
              <Text class="text-xs font-medium text-destructive">预览加载失败</Text>
              <Text class="text-xs text-ink-secondary">{props.store.previewError() ?? ""}</Text>
            </View>
          </If>

          {/* Page Markdown Preview */}
          <If
            when={
              !props.store.loadingPreview() &&
              !props.store.previewError() &&
              props.store.previewAsset()?.kind === "page"
            }
          >
            <View testID="preview-markdown-body" class="gap-2">
              <TextView
                markdown={props.store.previewAsset()?.markdown || "_（空页面）_"}
                selectable={true}
                links="report"
                onLinkPress={(ev) => {
                  if (ev.url.toLowerCase().startsWith("fdb://")) {
                    void props.store.openAssetPreview(ev.url);
                  }
                }}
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
            </View>
          </If>

          {/* Table / Record Preview */}
          <If
            when={
              !props.store.loadingPreview() &&
              !props.store.previewError() &&
              (props.store.previewAsset()?.kind === "table" ||
                props.store.previewAsset()?.kind === "record")
            }
          >
            <View testID="preview-table-body" class="gap-2">
              <View class="flex-row items-center justify-between">
                <Text class="text-xs text-ink-secondary">
                  {`共 ${props.store.previewAsset()?.tableRows?.length ?? 0} 条记录`}
                </Text>
                <Text class="text-[11px] font-mono text-ink-tertiary tabular-nums">
                  {`${props.store.previewAsset()?.tableColumns?.length ?? 0} 列`}
                </Text>
              </View>

              <View
                style={G2}
                class="rounded-[10px] border border-border bg-panel overflow-hidden"
              >
                {/* Header Row */}
                <View class="flex-row bg-surface border-b border-border px-2.5 py-1.5 gap-2">
                  <Each of={props.store.previewAsset()?.tableColumns ?? []} key={(c) => c.key}>
                    {(col) => (
                      <Text class="flex-1 text-[11px] font-semibold text-ink-secondary truncate">
                        {col().title}
                      </Text>
                    )}
                  </Each>
                </View>

                {/* Data Rows */}
                <If
                  when={(props.store.previewAsset()?.tableRows?.length ?? 0) > 0}
                  else={
                    <View class="px-3 py-4 items-center">
                      <Text class="text-xs text-ink-tertiary">暂无数据记录</Text>
                    </View>
                  }
                >
                  <Each of={props.store.previewAsset()?.tableRows ?? []} key={(r) => r.id}>
                    {(row) => (
                      <View class="flex-row border-b border-border px-2.5 py-1.5 gap-2">
                        <Each
                          of={props.store.previewAsset()?.tableColumns ?? []}
                          key={(c) => c.key}
                        >
                          {(col) => (
                            <Text class="flex-1 text-xs text-foreground truncate">
                              {row().cells[col().key] ?? "—"}
                            </Text>
                          )}
                        </Each>
                      </View>
                    )}
                  </Each>
                </If>
              </View>
            </View>
          </If>

          {/* Code / File Preview */}
          <If
            when={
              !props.store.loadingPreview() &&
              !props.store.previewError() &&
              (props.store.previewAsset()?.kind === "code" ||
                props.store.previewAsset()?.kind === "file")
            }
          >
            <View
              testID="preview-code-body"
              style={G2}
              class="rounded-[10px] bg-code-bg border border-border p-3"
            >
              <Text
                style={{
                  fontSize: typographyPrefs().codeFontSize,
                  fontFamily: resolveMonoFontFamily(typographyPrefs().monoFamily),
                }}
                class="text-xs font-mono text-foreground leading-relaxed"
              >
                {props.store.previewAsset()?.code || "（暂无可预览文本内容）"}
              </Text>
            </View>
          </If>
        </Scroll>
      </If>
    </View>
  );
}

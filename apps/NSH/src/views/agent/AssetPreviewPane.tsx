/**
 * AssetPreviewPane — Dynamic right-dock file viewer with line numbers, `path:line`
 * jump & 1.8s highlight (`focusRequestId` re-triggers even on repeat clicks), and
 * one-click jump to `DiffInspectorPane` when the file has uncommitted Git changes (ZC-19).
 */
import { cleanup, computed, effect, type JSX, Scroll, signal, Text, View } from "nsh";
import { t } from "../../lib/i18n";
import { nativeBridge } from "../../lib/native";
import { typographyPrefs } from "../../lib/store";
import { resolveMonoFontFamily } from "../../lib/typography";
import { FileTypeIcon, ToneButton, ToneCopyButton, ToneEmpty } from "../../ui";
import { isSafeWorkspaceRelPath } from "./chatFileLinks";

export interface AssetPreviewTarget {
  relPath: string;
  line?: number | null;
  endLine?: number | null;
  /** Monotonic request counter so clicking the same `path:line` twice still re-highlights. */
  focusRequestId: number;
}

export interface AssetPreviewPaneProps {
  repoRoot: string;
  target: AssetPreviewTarget | null;
  hasUncommittedDiff?: boolean;
  onOpenInDiff?: (relPath: string) => void;
  testID?: string;
}

export function AssetPreviewPane(props: AssetPreviewPaneProps): JSX.Element {
  const content = signal<string>("");
  const truncated = signal<boolean>(false);
  const loading = signal<boolean>(false);
  const error = signal<string | null>(null);
  const highlightActive = signal<boolean>(false);

  let highlightTimer: ReturnType<typeof setTimeout> | null = null;
  let lastLoadedKey = "";

  const clearHighlightTimer = () => {
    if (highlightTimer !== null) {
      clearTimeout(highlightTimer);
      highlightTimer = null;
    }
  };

  effect(() => {
    const tgt = props.target;
    const root = props.repoRoot.trim();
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

    const loadKey = `${root}::${tgt.relPath}`;
    if (loadKey === lastLoadedKey && content()) {
      return;
    }
    lastLoadedKey = loadKey;
    loading.set(true);
    error.set(null);
    void nativeBridge
      .workspaceReadFile(root, tgt.relPath, 262_144)
      .then((res) => {
        if (lastLoadedKey !== loadKey) return;
        content.set(res.content ?? "");
        truncated.set(Boolean(res.truncated));
      })
      .catch((err) => {
        if (lastLoadedKey !== loadKey) return;
        content.set("");
        error.set(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (lastLoadedKey === loadKey) loading.set(false);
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
            <Text class="text-xs font-mono text-foreground truncate">
              {props.target?.line
                ? t("agent.diff.openFileAtLine", {
                    path: props.target.relPath,
                    line: props.target.line,
                  })
                : (props.target?.relPath ?? "")}
            </Text>
          </View>
          <View class="flex-row items-center gap-1.5 shrink-0">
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
            <Text class="text-xs text-destructive">{error()}</Text>
          </View>
        </If>

        <If when={!error() && !loading() && lines().length > 0}>
          <Scroll class="flex-1 bg-code-bg" contentClass="py-2">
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
                <Text class="text-xs text-ink-tertiary">{t("agent.tools.truncatedLog")}</Text>
              </View>
            </If>
          </Scroll>
        </If>
      </If>
    </View>
  );
}

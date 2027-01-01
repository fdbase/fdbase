/**
 * PageVersionHistoryModal (W18) — Document snapshot browser with native NSH `<DiffView>`
 * comparison (split / unified) and one-click reversible "Restore this version".
 */
import { createMotion, effect, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, Dialog, DiffView } from "nsh/base";
import { getApiOrigin } from "../../../lib/api";
import { authToken } from "../../../lib/store";
import { typographyPrefs } from "../../../lib/store";
import { resolveDiffLineHeight, resolveMonoFontFamily } from "../../../lib/typography";
import { G2, MOTION, ToneButton, ToneEmpty, ToneIcon } from "../../../ui";
import { formatChromeTimestamp } from "../chrome/chromeI18n";
import { editorCopy, formatEditorText } from "./editorI18n";

export interface PageVersionSummary {
  id: string;
  version_num: number;
  title: string;
  char_count: number;
  created_at: string;
  created_by?: string | null;
}

export interface PageVersionDetail extends PageVersionSummary {
  content_md: string;
}

export interface PageVersionHistoryModalProps {
  open: boolean;
  spaceId: string;
  pageId: string;
  pageTitle: string;
  currentContent: string;
  /** Optional preloaded version list (bypasses initial network fetch when supplied). */
  versions?: readonly PageVersionSummary[];
  onLoadVersions?: (spaceId: string, pageId: string) => Promise<PageVersionSummary[]>;
  onLoadVersionDetail?: (
    spaceId: string,
    pageId: string,
    versionId: string,
  ) => Promise<PageVersionDetail>;
  onRestoreVersion?: (version: PageVersionDetail) => Promise<void> | void;
  onClose: () => void;
}

function buildAuthHeaders(): Record<string, string> {
  const token = authToken();
  return {
    Accept: "application/json",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

async function defaultFetchVersions(
  spaceId: string,
  pageId: string,
): Promise<PageVersionSummary[]> {
  const origin = getApiOrigin();
  const url = `${origin}/api/v1/spaces/${encodeURIComponent(spaceId)}/kb/pages/${encodeURIComponent(pageId)}/versions`;
  const res = await fetch(url, { method: "GET", headers: buildAuthHeaders() });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const raw = (await res.json()) as PageVersionSummary[] | { versions?: PageVersionSummary[] };
  return Array.isArray(raw) ? raw : (raw.versions ?? []);
}

async function defaultFetchVersionDetail(
  spaceId: string,
  pageId: string,
  versionId: string,
): Promise<PageVersionDetail> {
  const origin = getApiOrigin();
  const url = `${origin}/api/v1/spaces/${encodeURIComponent(spaceId)}/kb/pages/${encodeURIComponent(pageId)}/versions/${encodeURIComponent(versionId)}`;
  const res = await fetch(url, { method: "GET", headers: buildAuthHeaders() });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as PageVersionDetail;
}

async function defaultRestoreVersion(
  spaceId: string,
  pageId: string,
  versionId: string,
): Promise<void> {
  const origin = getApiOrigin();
  const url = `${origin}/api/v1/spaces/${encodeURIComponent(spaceId)}/kb/pages/${encodeURIComponent(pageId)}/versions/${encodeURIComponent(versionId)}/restore`;
  const res = await fetch(url, {
    method: "POST",
    headers: { ...buildAuthHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

export function PageVersionHistoryModal(props: PageVersionHistoryModalProps): JSX.Element {
  const items = signal<PageVersionSummary[]>([]);
  const loadingList = signal<boolean>(false);
  const listError = signal<string | null>(null);

  const selectedId = signal<string | null>(null);
  const selectedDetail = signal<PageVersionDetail | null>(null);
  const loadingDetail = signal<boolean>(false);
  const detailError = signal<string | null>(null);
  const restoring = signal<boolean>(false);
  const diffLayout = signal<"unified" | "split">("unified");

  const panelMotion = createMotion();
  let detailSeq = 0;
  let listSeq = 0;

  const loadDetailFor = async (summary: PageVersionSummary) => {
    const seq = ++detailSeq;
    selectedId.set(summary.id);
    loadingDetail.set(true);
    detailError.set(null);
    try {
      const loader = props.onLoadVersionDetail ?? defaultFetchVersionDetail;
      const detail = await loader(props.spaceId, props.pageId, summary.id);
      if (seq !== detailSeq) return;
      selectedDetail.set(detail);
    } catch (err) {
      if (seq !== detailSeq) return;
      selectedDetail.set(null);
      detailError.set(err instanceof Error ? err.message : editorCopy().versionHistoryError);
    } finally {
      if (seq === detailSeq) loadingDetail.set(false);
    }
  };

  const loadList = async (expectedSeq?: number) => {
    const seq = expectedSeq ?? ++listSeq;
    if (props.versions) {
      const list = [...props.versions];
      if (seq !== listSeq) return;
      items.set(list);
      listError.set(null);
      if (list.length > 0) {
        void loadDetailFor(list[0]);
      } else {
        selectedId.set(null);
        selectedDetail.set(null);
      }
      return;
    }

    loadingList.set(true);
    listError.set(null);
    try {
      const loader = props.onLoadVersions ?? defaultFetchVersions;
      const list = await loader(props.spaceId, props.pageId);
      if (seq !== listSeq) return;
      items.set(list);
      if (list.length > 0) {
        void loadDetailFor(list[0]);
      } else {
        selectedId.set(null);
        selectedDetail.set(null);
      }
    } catch (err) {
      if (seq !== listSeq) return;
      listError.set(err instanceof Error ? err.message : editorCopy().versionHistoryError);
    } finally {
      if (seq === listSeq) loadingList.set(false);
    }
  };

  effect(() => {
    const isOpen = props.open;
    const _spaceId = props.spaceId;
    const _pageId = props.pageId;
    void _spaceId;
    void _pageId;
    const seq = ++listSeq;
    if (isOpen) {
      void panelMotion.play({
        keyframes: { opacity: [0, 1], scale: [0.98, 1] },
        spring: { stiffness: 420, damping: 34 },
      });
      queueMicrotask(() => {
        if (seq !== listSeq) return;
        void loadList(seq);
      });
    }
  });

  const diffStats = () => {
    const detail = selectedDetail();
    if (!detail) return { added: 0, deleted: 0 };
    try {
      const stats = DiffView.stats(props.currentContent, detail.content_md);
      return { added: stats.added, deleted: stats.deleted };
    } catch {
      return { added: 0, deleted: 0 };
    }
  };

  const handleRestore = async () => {
    const detail = selectedDetail();
    if (!detail || restoring()) return;
    restoring.set(true);
    try {
      if (props.onRestoreVersion) {
        await props.onRestoreVersion(detail);
      } else {
        await defaultRestoreVersion(props.spaceId, props.pageId, detail.id);
      }
      props.onClose();
    } catch (err) {
      detailError.set(err instanceof Error ? err.message : editorCopy().versionHistoryError);
    } finally {
      restoring.set(false);
    }
  };

  return (
    <Dialog
      open={props.open}
      role="dialog"
      animation="fade"
      accessibilityLabel={editorCopy().versionHistoryTitle}
      testID="page-version-history-modal"
      backdropClass="bg-scrim"
      class="items-center justify-center p-6"
      onOpenChange={({ open }) => {
        if (!open) props.onClose();
      }}
      onCancel={props.onClose}
    >
      <View
        style={{ ...G2, ...panelMotion.style }}
        class="w-[920px] max-w-full h-[620px] max-h-[86%] rounded-[16px] bg-sheet border border-outline shadow-tone-l overflow-hidden flex-col"
      >
        {/* Header */}
        <View class="h-[52px] px-4 border-b border-border flex-row items-center justify-between gap-3">
          <View class="flex-row items-center gap-2 min-w-0 flex-1">
            <ToneIcon name="clock" size={16} class="tint-ink-secondary" />
            <Text class="text-base font-semibold text-foreground">
              {editorCopy().versionHistoryTitle}
            </Text>
            <Text class="text-xs text-ink-tertiary truncate">{props.pageTitle}</Text>
          </View>

          <View class="flex-row items-center gap-2 shrink-0">
            <View class="flex-row items-center bg-tint-group p-0.5 rounded-[8px] gap-0.5">
              <Button
                testID="version-history-layout-unified"
                accessibilityLabel={editorCopy().versionHistoryUnified}
                selected={diffLayout() === "unified"}
                style={MOTION.press}
                class={`h-7 px-2.5 rounded-[6px] items-center justify-center ${
                  diffLayout() === "unified"
                    ? "bg-background border border-border"
                    : "bg-transparent hover:bg-tint-field"
                }`}
                onPress={() => diffLayout.set("unified")}
              >
                <Text class="text-xs text-foreground">{editorCopy().versionHistoryUnified}</Text>
              </Button>
              <Button
                testID="version-history-layout-split"
                accessibilityLabel={editorCopy().versionHistorySplit}
                selected={diffLayout() === "split"}
                style={MOTION.press}
                class={`h-7 px-2.5 rounded-[6px] items-center justify-center ${
                  diffLayout() === "split"
                    ? "bg-background border border-border"
                    : "bg-transparent hover:bg-tint-field"
                }`}
                onPress={() => diffLayout.set("split")}
              >
                <Text class="text-xs text-foreground">{editorCopy().versionHistorySplit}</Text>
              </Button>
            </View>

            <Button
              testID="version-history-close"
              accessibilityLabel={editorCopy().imageCancel}
              style={MOTION.press}
              class="h-7 w-7 rounded-[6px] items-center justify-center hover:bg-tint-field active:scale-[0.95]"
              onPress={props.onClose}
            >
              <ToneIcon name="x" size={15} class="tint-ink-secondary" />
            </Button>
          </View>
        </View>

        {/* Body */}
        <View class="flex-1 flex-row min-h-0">
          {/* Left: Version List */}
          <View class="w-[248px] border-r border-border bg-surface flex-col min-h-0">
            <If
              when={!loadingList()}
              else={
                <View class="p-4 items-center justify-center">
                  <Text class="text-xs text-ink-tertiary">
                    {editorCopy().versionHistoryLoading}
                  </Text>
                </View>
              }
            >
              <If
                when={!listError()}
                else={
                  <View class="p-4 flex-col gap-2">
                    <Text class="text-xs text-destructive" testID="version-history-error">
                      {listError() ?? editorCopy().versionHistoryError}
                    </Text>
                    <ToneButton
                      label={editorCopy().versionHistoryRetry}
                      size="sm"
                      variant="secondary"
                      onPress={() => void loadList()}
                    />
                  </View>
                }
              >
                <If
                  when={items().length > 0}
                  else={
                    <View class="p-4" testID="version-history-empty">
                      <ToneEmpty title={editorCopy().versionHistoryEmpty} />
                    </View>
                  }
                >
                  <Scroll class="flex-1" contentClass="p-2 gap-1">
                    <Each of={items()} key={(v) => v.id}>
                      {(v) => {
                        const isSelected = () => selectedId() === v().id;
                        return (
                          <Button
                            testID={`version-history-item-${v().id}`}
                            accessibilityLabel={`v${v().version_num} ${v().title}`}
                            selected={isSelected()}
                            style={MOTION.hover}
                            class={`w-full px-2.5 py-2 rounded-[8px] flex-col items-start gap-0.5 focus-visible:outline-2 focus-visible:outline-ring ${
                              isSelected()
                                ? "bg-tint-strong border border-outline"
                                : "bg-transparent hover:bg-tint-field"
                            }`}
                            onPress={() => void loadDetailFor(v())}
                          >
                            <View class="w-full flex-row items-center justify-between gap-2">
                              <Text class="text-xs font-mono font-semibold text-foreground tabular-nums">
                                {`v${v().version_num}`}
                              </Text>
                              <Text class="text-xs text-ink-tertiary tabular-nums">
                                {formatChromeTimestamp(v().created_at)}
                              </Text>
                            </View>
                            <Text class="text-xs text-foreground truncate w-full">
                              {v().title || props.pageTitle}
                            </Text>
                            <View class="w-full flex-row items-center justify-between gap-2">
                              <Text class="text-xs text-ink-tertiary tabular-nums">
                                {formatEditorText(editorCopy().versionHistoryChars, {
                                  count: String(v().char_count),
                                })}
                              </Text>
                              <If when={Boolean(v().created_by)}>
                                <Text class="text-xs text-ink-tertiary truncate">
                                  {v().created_by ?? ""}
                                </Text>
                              </If>
                            </View>
                          </Button>
                        );
                      }}
                    </Each>
                  </Scroll>
                </If>
              </If>
            </If>
          </View>

          {/* Right: Native DiffView & Restore CTA */}
          <View class="flex-1 flex-col min-w-0 min-h-0 bg-background">
            <If
              when={Boolean(selectedDetail())}
              else={
                <View class="flex-1 items-center justify-center p-6">
                  <Text class="text-xs text-ink-tertiary">
                    {loadingDetail()
                      ? editorCopy().versionHistoryLoading
                      : detailError() ?? editorCopy().versionHistorySelectHint}
                  </Text>
                </View>
              }
            >
              <View class="px-4 py-2.5 border-b border-border flex-row items-center justify-between gap-3 bg-surface">
                <View class="flex-col gap-0.5 min-w-0 flex-1">
                  <View class="flex-row items-center gap-2">
                    <Text class="text-sm font-medium text-foreground truncate">
                      {`v${selectedDetail()?.version_num ?? ""} · ${selectedDetail()?.title || props.pageTitle}`}
                    </Text>
                    <Text
                      class="text-xs font-mono text-ink-tertiary tabular-nums"
                      testID="version-history-diff-stats"
                    >
                      {`+${diffStats().added} -${diffStats().deleted}`}
                    </Text>
                  </View>
                  <Text class="text-xs text-ink-tertiary">
                    {editorCopy().versionHistoryDiffSubtitle}
                  </Text>
                </View>

                <ToneButton
                  label={
                    restoring()
                      ? editorCopy().versionHistoryRestoring
                      : editorCopy().versionHistoryRestore
                  }
                  variant="primary"
                  size="sm"
                  disabled={restoring()}
                  testID="version-history-restore-btn"
                  onPress={() => void handleRestore()}
                />
              </View>

              <View class="flex-1 min-h-0" testID="version-history-diff-view">
                <DiffView
                  oldValue={props.currentContent}
                  newValue={selectedDetail()?.content_md ?? ""}
                  language="markdown"
                  layout={diffLayout()}
                  inline="wordAlt"
                  lineNumbers={true}
                  background={true}
                  softWrap={true}
                  fontSize={typographyPrefs().codeFontSize}
                  lineHeight={resolveDiffLineHeight(typographyPrefs())}
                  fontFamily={resolveMonoFontFamily(typographyPrefs().monoFamily)}
                  class="flex-1"
                />
              </View>
            </If>
          </View>
        </View>
      </View>
    </Dialog>
  );
}

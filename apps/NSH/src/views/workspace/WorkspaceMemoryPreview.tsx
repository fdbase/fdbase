/**
 * WorkspaceMemoryPreview — Read-only canvas for virtual `memory_projection_file` nodes
 * (`memory/MEMORY.md` hot index and `memory/topics/<topic>.md` cold topic notes).
 */
import { computed, effect, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button, TextView } from "nsh/base";
import { apiClient } from "../../lib/api";
import { resolvedLocale, t } from "../../lib/i18n";
import { tWorkspaceMemory } from "../../lib/i18n/locales/workspaceMemory";
import { dataRefreshTick, typographyPrefs } from "../../lib/store";
import type { MemoryEntry, MemoryProviderConfig, WorkspaceNode } from "../../lib/types";
import { buildToneMarkdownStyles, G2, MOTION, TONE_MARKDOWN_CLASSES, TONE_MARKDOWN_STATIC_OPTIONS, ToneBadge, ToneButton, ToneCopyButton, ToneEmpty, ToneIcon, ToneTooltip } from "../../ui";
import { computeHotBudget, DEFAULT_HOT_TOKEN_CAP, estimateEntryTokens, renderEntriesMarkdown, renderHotMemoryMarkdown } from "../memory/memoryModel";
import { formatShortDateTime, matchMemoryProjectionEntries, parseMemoryProjectionUri, type WorkspaceBreadcrumbItem } from "./workspaceData";

export interface WorkspaceMemoryPreviewProps {
  spaceId: string;
  node: WorkspaceNode;
  breadcrumbs?: WorkspaceBreadcrumbItem[];
  canNavigateBack?: boolean;
  canNavigateForward?: boolean;
  onNavigateBack?: () => void;
  onNavigateForward?: () => void;
  onSelectBreadcrumb?: (nodeId: string) => void;
  onOpenInMemory: () => void;
}

export function WorkspaceMemoryPreview(props: WorkspaceMemoryPreviewProps): JSX.Element {
  const entries = signal<MemoryEntry[]>([]);
  const config = signal<MemoryProviderConfig | null>(null);
  const loading = signal<boolean>(true);
  let loadSeq = 0;

  const isEn = () => resolvedLocale() === "en";
  const loadProjectionData = async (spaceId: string) => {
    const seq = ++loadSeq;
    loading.set(true);
    try {
      const [memRes, cfgRes] = await Promise.all([
        apiClient.listMemory(spaceId).catch(() => ({ entries: [] })),
        apiClient.getMemoryConfig(spaceId).catch(() => null),
      ]);
      if (seq !== loadSeq) return;
      entries.set(memRes.entries ?? []);
      config.set(cfgRes);
    } finally {
      if (seq === loadSeq) loading.set(false);
    }
  };

  effect(() => {
    const spaceId = props.spaceId;
    const _nodeId = props.node.id;
    const _tick = dataRefreshTick();
    void Promise.resolve().then(() => loadProjectionData(spaceId));
  });

  const parsedTarget = computed(() => parseMemoryProjectionUri(props.node.target_uri));
  const matchedEntries = computed<MemoryEntry[]>(() => matchMemoryProjectionEntries(entries(), parsedTarget()));
  const hotCap = computed<number>(() => config()?.hot_token_cap ?? DEFAULT_HOT_TOKEN_CAP);
  const strategySlug = computed<string>(() => config()?.strategy_skill_slug || "memory-default");
  const hotBudget = computed(() => computeHotBudget(entries(), hotCap()));
  const totalMatchedTokens = computed<number>(() => matchedEntries().reduce((sum, item) => sum + estimateEntryTokens(item), 0));

  const projectedMarkdown = computed<string>(() => {
    const target = parsedTarget();
    const matched = matchedEntries();
    if (target?.kind === "hot_doc") {
      return renderHotMemoryMarkdown(entries(), { hotCap: hotCap(), strategySlug: strategySlug() });
    }
    if (matched.length === 0) return "";
    return `# ${props.node.title_cache || target?.relPath || "Memory Projection"}\n\n${renderEntriesMarkdown(matched)}`;
  });

  const subtitleText = computed<string>(() => {
    const target = parsedTarget();
    if (target?.kind === "hot_doc") {
      const b = hotBudget();
      return tWorkspaceMemory("workspace.memoryPreview.hotSubtitle", { count: String(b.hotCount), used: String(b.hotUsed), cap: String(b.hotCap) });
    }
    return tWorkspaceMemory("workspace.memoryPreview.topicSubtitle", { path: target?.topicKey || props.node.title_cache, count: String(matchedEntries().length) });
  });

  const markdownStyles = computed(() => buildToneMarkdownStyles(typographyPrefs()));
  const breadcrumbs = computed<WorkspaceBreadcrumbItem[]>(() => props.breadcrumbs ?? []);
  const editedTime = computed<string>(() => formatShortDateTime(props.node.updated_at));
  const navBtnClass = (enabled?: boolean) =>
    `h-6 w-6 rounded-[6px] items-center justify-center focus-visible:outline-2 focus-visible:outline-ring ${enabled ? "hover:bg-tint-field active:scale-[0.95]" : ""}`;

  return (
    <View class="flex-1 flex-col bg-background overflow-hidden" testID="workspace-memory-preview">
      <View class="h-[46px] shrink-0 px-4 flex-row items-center justify-between gap-3 border-b border-border bg-background" testID="memory-projection-topbar">
        <View class="flex-1 flex-row items-center gap-1 min-w-0">
          <If when={Boolean(props.onNavigateBack || props.onNavigateForward)}>
            <View class="flex-row items-center gap-0.5 shrink-0 mr-1" testID="chrome-nav-history">
              <Button testID="chrome-nav-back-btn" accessibilityLabel={isEn() ? "Back" : "后退"} tooltip={<ToneTooltip label={isEn() ? "Back" : "后退"} shortcut="⌘[" />} disabled={!props.canNavigateBack} style={MOTION.press} class={navBtnClass(props.canNavigateBack)} onPress={() => { if (props.canNavigateBack) props.onNavigateBack?.(); }}>
                <ToneIcon name="chevron-left" size={14} class={props.canNavigateBack ? "tint-ink-secondary" : "tint-ink-tertiary"} />
              </Button>
              <Button testID="chrome-nav-forward-btn" accessibilityLabel={isEn() ? "Forward" : "前进"} tooltip={<ToneTooltip label={isEn() ? "Forward" : "前进"} shortcut="⌘]" />} disabled={!props.canNavigateForward} style={MOTION.press} class={navBtnClass(props.canNavigateForward)} onPress={() => { if (props.canNavigateForward) props.onNavigateForward?.(); }}>
                <ToneIcon name="chevron-right" size={14} class={props.canNavigateForward ? "tint-ink-secondary" : "tint-ink-tertiary"} />
              </Button>
            </View>
          </If>

          <View class="flex-1 flex-row items-center gap-1 min-w-0" testID="memory-projection-breadcrumbs">
            <If when={breadcrumbs().length > 0} else={
              <View class="flex-row items-center gap-1.5 min-w-0">
                <ToneIcon name="brain" size={14} class="tint-ink-secondary shrink-0" />
                <Text class="text-base font-medium text-foreground truncate">{props.node.title_cache}</Text>
              </View>
            }>
              <Each of={breadcrumbs()} key={(crumb) => crumb.id}>
                {(crumb, idx) => {
                  const isLast = () => idx() === breadcrumbs().length - 1;
                  return (
                    <View class="flex-row items-center gap-1 min-w-0">
                      <If when={idx() > 0}><Text class="text-xs text-ink-tertiary shrink-0">/</Text></If>
                      <If when={!isLast() && Boolean(props.onSelectBreadcrumb)} else={
                        <View class="flex-row items-center gap-1 min-w-0">
                          <ToneIcon name={isLast() ? "file-text" : "brain"} size={13} class="tint-ink-secondary shrink-0" />
                          <Text class="text-base font-medium text-foreground truncate" testID={isLast() ? "memory-projection-title" : undefined}>{crumb().title}</Text>
                        </View>
                      }>
                        <Button style={MOTION.hover} class="px-1.5 py-0.5 rounded-[5px] hover:bg-tint-field focus-visible:outline-2 focus-visible:outline-ring min-w-0" onPress={() => props.onSelectBreadcrumb?.(crumb().id)}>
                          <Text class="text-base text-ink-secondary truncate">{crumb().title}</Text>
                        </Button>
                      </If>
                    </View>
                  );
                }}
              </Each>
            </If>
          </View>
        </View>

        <View class="flex-row items-center gap-2 shrink-0">
          <View class="flex-row items-center gap-1" testID="memory-projection-readonly-badge">
            <ToneIcon name="lock" size={12} class="tint-ink-tertiary shrink-0" />
            <ToneBadge label={tWorkspaceMemory("workspace.memoryPreview.badge")} tone="neutral" />
          </View>
          <If when={Boolean(projectedMarkdown())}>
            <ToneCopyButton text={() => projectedMarkdown()} label={tWorkspaceMemory("workspace.memoryPreview.copyMarkdown")} copiedLabel={tWorkspaceMemory("workspace.memoryPreview.copiedMarkdown")} size="sm" testID="memory-projection-copy-btn" />
          </If>
          <ToneButton label={tWorkspaceMemory("workspace.memoryPreview.openInMemory")} variant="secondary" size="sm" testID="memory-projection-open-btn" onPress={() => props.onOpenInMemory()}>
            <ToneIcon name="external-link" size={12} />
          </ToneButton>
        </View>
      </View>

      <If when={!loading() || entries().length > 0} else={
        <View class="p-6" testID="memory-projection-loading">
          <Text class="text-sm text-ink-secondary">{tWorkspaceMemory("workspace.memoryPreview.loading")}</Text>
        </View>
      }>
        <If when={matchedEntries().length > 0} else={
          <View class="flex-1 items-center justify-center p-8" testID="memory-projection-empty">
            <ToneEmpty title={tWorkspaceMemory("workspace.memoryPreview.empty")} description={tWorkspaceMemory("workspace.memoryPreview.readOnlyHint")} actionLabel={tWorkspaceMemory("workspace.memoryPreview.openInMemory")} onAction={() => props.onOpenInMemory()} />
          </View>
        }>
          <Scroll class="flex-1" contentClass="px-6 py-6 items-center">
            <View style={G2} class="max-w-[780px] w-full self-center rounded-[16px] bg-surface border border-border px-6 py-5 gap-4">
              <View class="pb-3 border-b border-border gap-1.5">
                <View class="flex-row items-center justify-between gap-2 flex-wrap">
                  <View class="flex-row items-center gap-2 min-w-0">
                    <ToneIcon name="brain" size={15} class="tint-ink-secondary shrink-0" />
                    <Text class="text-lg font-semibold font-mono text-foreground truncate">{props.node.title_cache}</Text>
                    <If when={parsedTarget()?.kind === "hot_doc"}><ToneBadge label={strategySlug()} tone="neutral" /></If>
                  </View>
                  <Text class="text-xs font-mono text-ink-tertiary tabular-nums shrink-0">
                    {parsedTarget()?.kind === "hot_doc" ? `${hotBudget().hotUsed} / ${hotCap()} tok` : `~${totalMatchedTokens()} tok`}
                  </Text>
                </View>
                <Text class="text-sm text-ink-secondary tabular-nums">{subtitleText()}</Text>
                <View class="flex-row items-center justify-between gap-2 flex-wrap pt-0.5">
                  <Text class="text-sm text-ink-tertiary">{tWorkspaceMemory("workspace.memoryPreview.readOnlyHint")}</Text>
                  <If when={Boolean(editedTime())}>
                    <Text class="text-xs text-ink-tertiary tabular-nums">{t("workspace.ctx.lastEdited", { time: editedTime() })}</Text>
                  </If>
                </View>
              </View>
              <View testID="memory-projection-markdown">
                <TextView markdown={projectedMarkdown()} options={TONE_MARKDOWN_STATIC_OPTIONS} selectable={true} classes={TONE_MARKDOWN_CLASSES} styles={markdownStyles()} codeBlockActions={[{ id: "copy" }]} />
              </View>
            </View>
          </Scroll>
        </If>
      </If>
    </View>
  );
}

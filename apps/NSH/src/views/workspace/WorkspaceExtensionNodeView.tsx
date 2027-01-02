/**
 * WorkspaceExtensionNodeView — Restrained Tone UI fallback canvas for extension `workspace_node`
 * items that do not yet register a dedicated desktop canvas.
 */
import { computed, type JSX, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { resolvedLocale, t } from "../../lib/i18n";
import type { WorkspaceNode } from "../../lib/types";
import { G2, MOTION, ToneBadge, ToneButton, ToneIcon, ToneTooltip } from "../../ui";
import { WorkspaceNodeIcon } from "./WorkspaceMenuPrimitives";
import { formatShortDateTime, type WorkspaceBreadcrumbItem } from "./workspaceData";

export interface WorkspaceExtensionNodeViewProps {
  node: WorkspaceNode;
  breadcrumbs?: WorkspaceBreadcrumbItem[];
  canNavigateBack?: boolean;
  canNavigateForward?: boolean;
  onNavigateBack?: () => void;
  onNavigateForward?: () => void;
  onSelectBreadcrumb?: (nodeId: string) => void;
  onCopyLink: (node: WorkspaceNode) => void;
  onDelete: (node: WorkspaceNode) => void;
}

export function WorkspaceExtensionNodeView(props: WorkspaceExtensionNodeViewProps): JSX.Element {
  const isEn = () => resolvedLocale() === "en";
  const breadcrumbs = computed<WorkspaceBreadcrumbItem[]>(() => props.breadcrumbs ?? []);
  const editedTime = computed<string>(() => formatShortDateTime(props.node.updated_at));
  const navBtnClass = (enabled?: boolean) =>
    `h-6 w-6 rounded-[6px] items-center justify-center focus-visible:outline-2 focus-visible:outline-ring ${
      enabled ? "hover:bg-tint-field active:scale-[0.95]" : ""
    }`;

  return (
    <View class="flex-1 flex-col bg-background overflow-hidden" testID="workspace-extension-node-view">
      <View class="h-[46px] shrink-0 px-4 flex-row items-center justify-between gap-3 border-b border-border bg-background" testID="extension-node-topbar">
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
          <View class="flex-1 flex-row items-center gap-1 min-w-0" testID="extension-node-breadcrumbs">
            <If when={breadcrumbs().length > 0} else={
              <View class="flex-row items-center gap-1.5 min-w-0">
                <WorkspaceNodeIcon node={props.node} selected={true} size={14} />
                <Text class="text-base font-medium text-foreground truncate">{props.node.title_cache || t("pages.untitled")}</Text>
              </View>
            }>
              <Each of={breadcrumbs()} key={(crumb) => crumb.id}>
                {(crumb, idx) => {
                  const isLast = () => idx() === breadcrumbs().length - 1;
                  return (
                    <View class="flex-row items-center gap-1 min-w-0">
                      <If when={idx() > 0}><Text class="text-xs text-ink-tertiary shrink-0">/</Text></If>
                      <If when={!isLast() && Boolean(props.onSelectBreadcrumb)} else={
                        <View class="flex-row items-center gap-1.5 min-w-0">
                          <WorkspaceNodeIcon node={props.node} selected={true} size={13} />
                          <Text class="text-base font-medium text-foreground truncate" testID={isLast() ? "extension-node-breadcrumb-title" : undefined}>{crumb().title}</Text>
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
        <View class="flex-row items-center gap-1.5 shrink-0">
          <ToneButton label={t("workspace.ctx.copyLink")} variant="secondary" size="sm" testID="extension-node-copy-link-btn" onPress={() => props.onCopyLink(props.node)}>
            <ToneIcon name="link" size={12} />
          </ToneButton>
          <ToneButton label={t("workspace.ctx.moveToTrash")} variant="ghost" size="sm" testID="extension-node-delete-btn" onPress={() => props.onDelete(props.node)}>
            <ToneIcon name="trash-2" size={12} class="tint-destructive" />
          </ToneButton>
        </View>
      </View>

      <Scroll class="flex-1" contentClass="px-8 py-10 items-center">
        <View style={G2} class="max-w-[640px] w-full self-center rounded-[16px] bg-surface border border-border px-6 py-6 gap-5">
          <View class="flex-row items-start gap-3.5">
            <View style={G2} class="w-10 h-10 rounded-[10px] bg-tint-field border border-border items-center justify-center shrink-0" testID="extension-node-icon">
              <WorkspaceNodeIcon node={props.node} selected={true} size={20} />
            </View>
            <View class="flex-1 min-w-0 gap-1.5">
              <Text class="text-xl font-semibold text-foreground" testID="extension-node-title">{props.node.title_cache || t("pages.untitled")}</Text>
              <View class="flex-row flex-wrap items-center gap-2">
                <ToneBadge label={props.node.provider_plugin} tone="neutral" />
                <ToneBadge label={props.node.node_kind} tone="neutral" />
              </View>
            </View>
          </View>

          <Text class="text-base text-ink-secondary leading-relaxed">
            {isEn()
              ? "This workspace node is provided by an extension plugin that does not register a dedicated desktop canvas yet."
              : "此工作区节点由扩展插件提供，当前尚未注册专属桌面画布视图。"}
          </Text>

          <View class="rounded-[10px] bg-background border border-border px-4 py-3 gap-2.5">
            <View class="flex-row items-center justify-between gap-3">
              <Text class="text-sm text-ink-tertiary shrink-0">{isEn() ? "Provider Plugin" : "提供插件"}</Text>
              <Text class="text-sm font-mono text-foreground truncate" testID="extension-node-provider">{props.node.provider_plugin}</Text>
            </View>
            <View class="h-[1px] bg-border" />
            <View class="flex-row items-center justify-between gap-3">
              <Text class="text-sm text-ink-tertiary shrink-0">{isEn() ? "Node Kind" : "节点类型"}</Text>
              <Text class="text-sm font-mono text-foreground truncate" testID="extension-node-kind">{props.node.node_kind}</Text>
            </View>
            <View class="h-[1px] bg-border" />
            <View class="flex-row items-center justify-between gap-3">
              <Text class="text-sm text-ink-tertiary shrink-0">{isEn() ? "Target URI" : "资源地址"}</Text>
              <Text class="text-sm font-mono text-foreground truncate" testID="extension-node-target-uri">{props.node.target_uri}</Text>
            </View>
            <If when={Boolean(editedTime())}>
              <View class="h-[1px] bg-border" />
              <View class="flex-row items-center justify-between gap-3">
                <Text class="text-sm text-ink-tertiary shrink-0">{isEn() ? "Last Updated" : "最近更新"}</Text>
                <Text class="text-xs text-ink-secondary tabular-nums">{editedTime()}</Text>
              </View>
            </If>
          </View>

          <View class="flex-row items-center justify-end gap-2 pt-1">
            <ToneButton label={t("workspace.ctx.copyLink")} variant="secondary" size="sm" testID="extension-node-action-copy-link" onPress={() => props.onCopyLink(props.node)}>
              <ToneIcon name="link" size={13} />
            </ToneButton>
            <ToneButton label={t("workspace.ctx.moveToTrash")} variant="danger" size="sm" testID="extension-node-action-delete" onPress={() => props.onDelete(props.node)}>
              <ToneIcon name="trash-2" size={13} />
            </ToneButton>
          </View>
        </View>
      </Scroll>
    </View>
  );
}

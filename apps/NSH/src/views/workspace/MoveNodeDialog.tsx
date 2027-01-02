/**
 * MoveNodeDialog — Hierarchical destination picker for moving a workspace node (`⌘⇧P`).
 *
 * Allows moving to workspace root (`parent_id = null`) or any valid non-self, non-descendant
 * `page` / `table` / `folder` node with instant search filtering (CJK IME-safe).
 */
import { computed, effect, type JSX, Scroll, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../lib/i18n";
import type { WorkspaceNode } from "../../lib/types";
import { MOTION, ToneButton, ToneDialog, ToneIcon, ToneInput } from "../../ui";
import { WorkspaceNodeIcon } from "./WorkspaceContextMenu";
import { buildFlatMoveDestinations } from "./workspaceData";

export interface MoveNodeDialogProps {
  open: boolean;
  node: WorkspaceNode | null;
  nodes: WorkspaceNode[];
  disabledPlugins: ReadonlySet<string>;
  busy?: boolean;
  onClose: () => void;
  onConfirm: (targetParentId: string | null) => void;
}

export function MoveNodeDialog(props: MoveNodeDialogProps): JSX.Element {
  const searchRaw = signal<string>("");
  const searchCommitted = signal<string>("");
  const selectedParentId = signal<string | null>(null);

  effect(() => {
    const isOpen = props.open;
    const current = props.node;
    if (isOpen && current) {
      const nextParentId = current.parent_id ?? null;
      void Promise.resolve().then(() => {
        searchRaw.set("");
        searchCommitted.set("");
        selectedParentId.set(nextParentId);
      });
    }
  });

  const destinations = computed<{ node: WorkspaceNode; depth: number }[]>(() => {
    const moving = props.node;
    if (!moving) return [];
    const all = buildFlatMoveDestinations(props.nodes, moving.id, props.disabledPlugins);
    const q = searchCommitted().trim().toLowerCase();
    if (!q) return all;
    return all.filter((item) => item.node.title_cache.toLowerCase().includes(q));
  });

  const showRootOption = computed<boolean>(() => {
    const q = searchCommitted().trim().toLowerCase();
    if (!q) return true;
    return t("workspace.moveDialog.root").toLowerCase().includes(q);
  });

  const currentParentId = () => props.node?.parent_id ?? null;

  return (
    <ToneDialog
      open={props.open}
      title={t("workspace.moveDialog.title")}
      description={
        props.node
          ? t("workspace.moveDialog.description", {
              title: props.node.title_cache || t("pages.untitled"),
            })
          : undefined
      }
      testID="workspace-move-dialog"
      onClose={props.onClose}
      footer={
        <View class="flex-row items-center gap-2">
          <ToneButton label={t("common.cancel")} variant="ghost" onPress={props.onClose} />
          <ToneButton
            label={t("workspace.moveDialog.confirm")}
            variant="primary"
            busy={Boolean(props.busy)}
            testID="workspace-confirm-move"
            onPress={() => props.onConfirm(selectedParentId())}
          />
        </View>
      }
    >
      <ToneInput
        value={searchRaw()}
        placeholder={t("workspace.moveDialog.searchPlaceholder")}
        autoFocus={true}
        testID="workspace-move-search-input"
        onChange={(v) => searchRaw.set(v)}
        onCommittedChange={(v) => searchCommitted.set(v)}
      />

      <Scroll
        class="h-[260px] rounded-[10px] border border-border bg-background"
        contentClass="p-1.5 gap-0.5"
        testID="workspace-move-list"
      >
        <If when={showRootOption()}>
          <Button
            testID="move-target-root"
            selected={selectedParentId() === null}
            style={MOTION.hover}
            class={`w-full flex-row items-center justify-between gap-2 rounded-[8px] px-2.5 py-2 focus-visible:outline-2 focus-visible:outline-ring ${
              selectedParentId() === null ? "bg-tint-strong" : "hover:bg-tint-field"
            }`}
            onPress={() => selectedParentId.set(null)}
          >
            <View class="flex-row items-center gap-2 min-w-0 flex-1">
              <ToneIcon
                name="home"
                size={14}
                class={selectedParentId() === null ? "tint-foreground" : "tint-ink-tertiary"}
              />
              <Text
                class={`text-base truncate flex-1 ${
                  selectedParentId() === null ? "font-medium text-foreground" : "text-foreground"
                }`}
              >
                {t("workspace.moveDialog.root")}
              </Text>
            </View>
            <If when={currentParentId() === null}>
              <Text class="text-xs text-ink-tertiary shrink-0">
                {t("workspace.moveDialog.currentBadge")}
              </Text>
            </If>
          </Button>
        </If>

        <Each of={destinations()} key={(item) => item.node.id}>
          {(item) => {
            const targetNode = () => item().node;
            const isSelected = () => selectedParentId() === targetNode().id;
            const isCurrent = () => currentParentId() === targetNode().id;
            return (
              <Button
                testID={`move-target-${targetNode().id}`}
                selected={isSelected()}
                style={{
                  ...MOTION.hover,
                  paddingLeft: 10 + item().depth * 14,
                }}
                class={`w-full flex-row items-center justify-between gap-2 rounded-[8px] pr-2.5 py-2 focus-visible:outline-2 focus-visible:outline-ring ${
                  isSelected() ? "bg-tint-strong" : "hover:bg-tint-field"
                }`}
                onPress={() => selectedParentId.set(targetNode().id)}
              >
                <View class="flex-row items-center gap-2 min-w-0 flex-1">
                  <WorkspaceNodeIcon node={targetNode()} selected={isSelected()} size={14} />
                  <Text
                    class={`text-base truncate flex-1 ${
                      isSelected() ? "font-medium text-foreground" : "text-foreground"
                    }`}
                  >
                    {targetNode().title_cache || t("pages.untitled")}
                  </Text>
                </View>
                <If when={isCurrent()}>
                  <Text class="text-xs text-ink-tertiary shrink-0">
                    {t("workspace.moveDialog.currentBadge")}
                  </Text>
                </If>
              </Button>
            );
          }}
        </Each>

        <If when={!showRootOption() && destinations().length === 0}>
          <View class="py-8 items-center">
            <Text class="text-xs text-ink-tertiary">{t("workspace.moveDialog.empty")}</Text>
          </View>
        </If>
      </Scroll>
    </ToneDialog>
  );
}
